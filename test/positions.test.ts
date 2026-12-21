import { fakeArtifactStore } from "./fake-d1.js";
import { describe, expect, it, mock, setSystemTime } from "bun:test";
import { deriveEvmPoolId } from "@ekubo/sdk";
import { keccak256 } from "viem";
import type { Env } from "../src/core.js";
import {
  buildPositionStateReadPlan,
} from "../src/position-state.js";
import { getOwnedIndexedPosition, getPosition } from "../src/positions.js";

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "unused",
  ACROSS_API_KEY: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
} satisfies Env;

const owner = "0xcd87828f4f279d3c5fd7af531370298964b5eaab";
const ve33Positions = "0xda38ac72ce7220c4dd7719d114ef94edadb8f068";
const positionsAddress = "0x02D9876A21AF7545f8632C3af76eC90b5ad4b66D";
const token0 = "0x570c5aa79c798e7a418412cc8399ae5bcce570c5";
const token1 = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const ve33 = "0xd18685a514e59b06d59824e16db07e73345d9953";
const tokenId =
  "0x1de0793ad1efad6cbc527c2da7a6a316c7e51eaa28ef0742";

const indexedPosition = {
  id: tokenId,
  chain_id: "0x1237",
  positions_address: positionsAddress,
  owner,
  pool_key: {
    token0,
    token1,
    fee: "0x0",
    tick_spacing: "0x400",
    extension: "0x0",
    stableswap_params: null,
  },
  bounds: { lower: -88_722_432, upper: 88_722_432 },
  liquidity: "333332844760819817",
  pool_state: {
    sqrt_ratio: "446905360728097368307543528439808",
    tick: -27_085_893,
    liquidity: "365635487532243263",
  },
  rewards: {},
};

describe("position interface parity", () => {
  it("does not build pending state reads for STONX Ve33 positions", () => {
    for (const position of [
      { ...indexedPosition, positions_address: ve33Positions },
      { ...indexedPosition, pool_key: { ...indexedPosition.pool_key, extension: BigInt(ve33).toString() } },
    ]) {
      expect(buildPositionStateReadPlan(position)).toMatchObject({
        available: false,
        reason: "unsupported_stonx_lp",
      });
    }
  });

  it("builds a principal-only withdraw-only read for a canonical STONX Ve33 position", () => {
    const plan = buildPositionStateReadPlan({
      ...indexedPosition,
      positions_address: ve33Positions,
      pool_key: { ...indexedPosition.pool_key, extension: BigInt(ve33).toString() },
    });
    expect(plan).toMatchObject({
      available: true,
      manager_version: "ve33_positions_v3",
      retired_stonx_lp: { withdraw_only: true },
    });
    if (plan.available) {
      expect(plan.inner_calls.map((call) => call.function)).toEqual(["getPositionLiquidity", "ownerOf"]);
    }
  });

  it("looks up a leftover STONX Ve33 position for reads but not for other position actions", async () => {
    const fetcher = mock(() => { throw new Error("unexpected upstream request"); });
    await expect(getOwnedIndexedPosition(env, {
      owner, chainId: "46630", positionsAddress: ve33Positions, tokenId,
    }, fetcher as unknown as typeof fetch)).rejects.toMatchObject({ code: "unsupported_stonx_lp" });
    expect(fetcher).not.toHaveBeenCalled();

    const ve33Position = {
      ...indexedPosition,
      positions_address: ve33Positions,
      pool_key: { ...indexedPosition.pool_key, extension: ve33 },
    };
    const lookup = (async () => Response.json({ data: [ve33Position], pagination: { totalPages: 1 } })) as unknown as typeof fetch;
    const owned = await getOwnedIndexedPosition(env, {
      owner, chainId: "4663", positionsAddress: ve33Positions, tokenId,
    }, lookup, { allowRetiredStonxLp: true });
    expect(owned.indexedPosition.positions_address).toBe(ve33Positions);
    await expect(getOwnedIndexedPosition(env, {
      owner, chainId: "4663", positionsAddress: positionsAddress, tokenId,
    }, (async () => Response.json({
      data: [{ ...ve33Position, positions_address: positionsAddress }],
      pagination: { totalPages: 1 },
    })) as unknown as typeof fetch)).rejects.toMatchObject({ code: "unsupported_stonx_lp" });
  });

  it("selects the canonical standard v2 and v3 result ABIs", () => {
    const managers = [
      {
        address: "0xA37cc341634AFD9E0919D334606E676dbAb63E17",
        version: "positions_v2",
      },
      {
        address: "0x02D9876A21AF7545f8632C3af76eC90b5ad4b66D",
        version: "positions_v3",
      },
    ] as const;

    for (const manager of managers) {
      const plan = buildPositionStateReadPlan({
        ...indexedPosition,
        positions_address: manager.address,
        pool_key: { ...indexedPosition.pool_key, extension: token0 },
      });
      expect(plan).toMatchObject({
        available: true,
        manager_version: manager.version,
        state_call: {
          decode: {
            kind: "multicall3",
            expected_result_count: 2,
            results: [
              {
                index: 0,
                decode: {
                  kind: "function_result",
                  function_name: "getPositionFeesAndLiquidity",
                },
              },
              {
                index: 1,
                decode: { function_name: "ownerOf" },
              },
            ],
          },
        },
      });
    }
  });

  it("hydrates indexed, API, USD-token, and onchain-query inputs", async () => {
    const plan = buildPositionStateReadPlan(indexedPosition);
    if (!plan.available) throw new Error("expected an available plan");
    const scope = {
      pool_id: deriveEvmPoolId(plan.pool_key, keccak256),
      bounds: indexedPosition.bounds,
    };
    // Newest first, as the API lists them.
    const history = [
      {
        type: "collect_fees",
        block_number: "150",
        timestamp: "2026-09-01T00:00:00.000Z",
        ...scope,
        delta0: "-3000000000000",
        delta1: "-2000",
      },
      {
        type: "update",
        block_number: "100",
        timestamp: "2026-08-01T00:00:00.000Z",
        ...scope,
        liquidity_delta: indexedPosition.liquidity,
        delta0: "1",
        delta1: "1",
        sqrt_ratio: indexedPosition.pool_state.sqrt_ratio,
      },
    ];
    const requested: string[] = [];
    setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
    const result = await getPosition(
      env,
      {
        owner,
        chainId: "0x1237",
        positionsAddress,
        tokenId,
      },
      (async (input: RequestInfo | URL) => {
        const url = input.toString();
        requested.push(url);
        if (url.includes("/positions/") && url.includes("?chainId=4663")) {
          return Response.json({
            data: [indexedPosition],
            pagination: {
              page: 1,
              pageSize: 200,
              totalPages: 1,
              totalItems: 1,
            },
          });
        }
        if (url.endsWith("/history")) {
          return Response.json({ chain_id: "0x1237", events: history });
        }
        if (url.includes("/campaigns?")) {
          return Response.json({ campaigns: [{ chain_id: "4663", rewardToken: token1 }] });
        }
        if (url.includes("/rewards/")) {
          return Response.json({ rewards: [{ amount: "222" }] });
        }
        if (url.includes("/tokens/batch?")) {
          return Response.json([
            {
              chain_id: "0x1237",
              address: token0,
              symbol: "STONX",
              decimals: 18,
              usd_price: 2,
            },
            {
              chain_id: "0x1237",
              address: token1,
              symbol: "USDG",
              decimals: 6,
              usd_price: 1,
            },
          ]);
        }
        if (url.includes("/positions/4663/")) {
          return Response.json({
            attributes: [
              { trait_type: "salt", value: tokenId },
              { trait_type: "chain_id", value: "4663" },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    ).finally(() => setSystemTime());

    expect(result.chain_id).toBe("4663");
    expect(result.indexed_position.chain_id).toBe("4663");
    expect(result.position_history.events).toEqual(history);
    // The pool id the events are matched on comes from the position's pool
    // key, and the open position is measured up to now at the indexed price.
    expect(result.fee_apr).toMatchObject({
      available: true,
      open: true,
      fees_collected: { amount0: "3000000000000", amount1: "2000" },
      liquidity: indexedPosition.liquidity,
      measured_from: "2026-08-01T00:00:00.000Z",
      measured_to: "2026-12-01T00:00:00.000Z",
    });
    if (!result.fee_apr.available) throw new Error("expected a fee APR");
    expect(result.fee_apr.apr_from_collected_fees).toBeGreaterThan(0);
    expect(result.fee_apr.principal_seconds).toBeGreaterThan(0);
    expect(result.earned_rewards.rewards).toEqual([{ amount: "222" }]);
    expect(result.tokens.map((token) => token.symbol)).toEqual([
      "STONX",
      "USDG",
    ]);
    expect(result.current_state_query.available).toBe(true);
    if (result.current_state_query.available !== true) {
      throw new Error("expected an available current-state query");
    }
    expect(result.current_state_query.aggregate_call?.to).toBeDefined();
    expect(result.current_state_query.read_calls.calls).toHaveLength(1);
    expect(
      result.current_state_query.semantics.historical_replay,
    ).toContain("aggregate_call");
    expect(result.interface_parity.apr_history).toContain("collect_fees");
    expect(result.interface_parity.apr_history).toContain("fee_apr");
    expect(requested.some((url) => url.includes("/rewards/4663/"))).toBe(true);
  });
});

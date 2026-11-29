import { describe, expect, it, spyOn } from "bun:test";
import type { Env } from "../src/core.js";
import worker from "../src/index.js";
import { getLiquidityOpportunities } from "../src/opportunities.js";
import { derivePoolId } from "../src/pools.js";
import { fakeArtifactStore } from "./fake-r2.js";

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "unused",
  ACROSS_API_KEY: "unused",
  ACROSS_INTEGRATOR_ID: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
} satisfies Env;

const chainId = "4663";
const token0 = "0x0000000000000000000000000000000000000000";
const token1 = "0x1111111111111111111111111111111111111111";
const reward = "0x2222222222222222222222222222222222222222";
const core = "0x00000000000014aA86C5d3c41765bb24e11bd701";
const boostedExtension = "0xd4b54d0ca6979da05f25895e6e269e678ba00f9e";
const nowMs = Date.parse("2026-08-02T12:00:00.000Z");
const tool = "get_liquidity_opportunities";

const boostedPoolId = derivePoolId({
  token0,
  token1,
  fee: "1844674407370955",
  tickSpacing: 1024,
  extension: boostedExtension,
}).pool_id;

const stats = {
  chain_id: "0x1237",
  token0,
  token1,
  volume0_24h: "1000000000000000000",
  volume1_24h: "2000000000",
  fees0_24h: "1000000000000000",
  fees1_24h: "2000000",
  ve33_fees0_24h: "1000000000000000000000",
  ve33_fees1_24h: "1000000000000000000000",
  ve33_fees0_7d: "123",
  stonx_fees1_30d: "456",
  tvl0_delta_24h: "0",
  tvl1_delta_24h: "0",
  tvl0_total: "1000000000000000000",
  tvl1_total: "2000000000",
  depth0: "500000000000000000",
  depth1: "1000000000",
};
const boost = {
  ...stats,
  pool_id: BigInt(boostedPoolId).toString(),
  fee: "1844674407370955",
  tick_spacing: 1024,
  core_address: core,
  extension: boostedExtension,
  depth_percent: 0.05,
  stableswap_params: null,
  boosts: {
    donate_rate0: "1",
    donate_rate1: "0",
    last_donated_time: 1,
    future_donation_deltas: [],
  },
};
const campaign = {
  slug: "active",
  name: "Active rewards",
  chain_id: stats.chain_id,
  coreAddress: core,
  allowedExtensions: ["0x0"],
  startTime: "2026-08-01T00:00:00.000Z",
  endTime: null,
  rewardToken: reward,
  pairs: [
    {
      token0,
      token1,
      daily_rewards_token0: "500000000000000000",
      daily_rewards_token1: "500000000000000000",
      depth0: stats.depth0,
      depth1: stats.depth1,
    },
  ],
};

function fixtureFetch(requests: URL[]) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(input.toString());
    requests.push(url);
    switch (url.pathname) {
      case "/overview/pairs":
        return Response.json({ topPairs: [stats, { chain_id: "0x1236" }] });
      case "/overview/boosted-fees-pools":
        return Response.json({
          pools: [
            boost,
            { ...boost, boosts: null },
            {
              ...boost,
              token1: "0x3333333333333333333333333333333333333333",
              extension: "0xd18685a514e59b06d59824e16db07e73345d9953",
            },
          ],
        });
      case "/campaigns":
        return Response.json({
          campaigns: [
            campaign,
            { ...campaign, chain_id: "0x1", slug: "wrong-chain" },
            { ...campaign, endTime: "2026-08-01T12:00:00Z", slug: "expired" },
          ],
        });
      case "/tokens/batch":
        return Response.json([
          { address: token0, symbol: "ETH", decimals: 18, usd_price: 2000 },
          { address: token1, symbol: "USD", decimals: 6, usd_price: 1 },
          { address: reward, symbol: "BONUS", decimals: 18, usd_price: 2 },
        ].map((token) => ({ ...token, chain_id: stats.chain_id })));
      default:
        throw new Error(`Unexpected upstream request: ${url}`);
    }
  }) as typeof fetch;
}

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const response = await worker.fetch(
    new Request("https://mcp.ekubo.org/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    {} as ExecutionContext,
  );
  const text = await response.text();
  return JSON.parse(text.startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
}

function call(args: Record<string, unknown>) {
  return rpc("tools/call", { name: tool, arguments: args });
}

function expectNoProjection(result: unknown) {
  const text = JSON.stringify(result);
  expect(text).not.toMatch(/ve33|stonx|local_read_requirement|projected_emissions/i);
}

describe("liquidity opportunities", () => {
  it("ranks generic boosts and campaigns on Robinhood without voter fees or projection reads", async () => {
    const requests: URL[] = [];
    const result = await getLiquidityOpportunities(
      env,
      { chainId, types: ["boosted_fees", "incentive"], limit: 25 },
      fixtureFetch(requests),
      nowMs,
    );
    expect(result).toMatchObject({
      status: "complete",
      ranking_complete: true,
      opportunity_count_before_limit: 2,
      opportunities: [
        {
          type: "incentive",
          apr_denominator_usd: 4000,
          apr_components: { pair_fees_apr: 0.365, active_incentives_apr: 0.1825 },
          active_campaigns: [{ slug: "active", apr: 0.1825, daily_reward: "1000000000000000000" }],
          next_step: { tool: "get_position_pool_candidates" },
        },
        {
          type: "boosted_fees",
          apr: 0.365,
          apr_percent: 36.5,
          pool: { pool_id: boostedPoolId },
          next_step: {
            inspect: { tool: "get_pool" },
            prepare_deposit: { tool: "prepare_lp_position_deposit" },
          },
        },
      ],
    });
    expect(result.opportunities[0].apr as number).toBeCloseTo(0.5475);
    expectNoProjection(result);
    expect(requests.map((url) => url.pathname)).toEqual([
      "/overview/pairs", "/overview/boosted-fees-pools", "/campaigns", "/tokens/batch",
    ]);
    expect(requests[3].searchParams.getAll("id").sort()).toEqual([
      `${chainId}:${token0}`, `${chainId}:${token1}`, `${chainId}:${reward}`,
    ]);
  });

  it("applies token and APR filters before counting and limits only the returned rows", async () => {
    const input = { chainId, types: ["boosted_fees", "incentive"], limit: 1 } as const;
    const ranked = await getLiquidityOpportunities(
      env, { ...input, types: [...input.types], token: "0x0" }, fixtureFetch([]), nowMs,
    );
    expect(ranked.opportunity_count_before_limit).toBe(2);
    expect(ranked.opportunities).toHaveLength(1);
    expect(ranked.opportunities[0].type).toBe("incentive");
    const empty = await getLiquidityOpportunities(
      env, { ...input, types: [...input.types], minApr: 1 }, fixtureFetch([]), nowMs,
    );
    expect(empty.opportunity_count_before_limit).toBe(0);
    expect(empty.opportunities).toEqual([]);
  });

  it("discovers only generic opportunity inputs and invokes the default feed through MCP", async () => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(fixtureFetch([]));
    try {
      const list = await rpc("tools/list");
      const entry = list.result.tools.find(({ name }: { name: string }) => name === tool);
      expect(entry.inputSchema.properties.types.items.enum).toEqual(["boosted_fees", "incentive"]);
      expect(entry.inputSchema.properties.types.default).toEqual(["boosted_fees", "incentive"]);
      expectNoProjection(entry);
      const { result } = await call({ chain_id: chainId });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ranking_complete: true,
        opportunities: [{ type: "incentive" }, { type: "boosted_fees" }],
      });
      expectNoProjection(result.structuredContent);
    } finally {
      fetch.mockRestore();
    }
  });

  it("rejects retired or invalid inputs without fetching upstream", async () => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(fixtureFetch([]));
    try {
      for (const args of [
        { types: ["ve33_emissions"] }, { types: [] }, { token: "USD" }, { limit: 101 },
        { ve33_emission_state: {} }, { chain_id: "46630" },
      ]) {
        const response = await call(args);
        expect(Boolean(response.error || response.result?.isError)).toBe(true);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("reports malformed responses, HTTP failures and timeouts with retry guidance", async () => {
    const fetch = spyOn(globalThis, "fetch");
    try {
      for (const [upstream, code] of [
        [() => Promise.resolve(Response.json(null)), "invalid_upstream_response"],
        [() => Promise.resolve(new Response("unavailable", { status: 503 })), "upstream_error"],
        [() => Promise.reject(new DOMException("timed out", "TimeoutError")), "upstream_timeout"],
      ] as const) {
        fetch.mockImplementation(Object.assign(upstream, { preconnect: () => {} }));
        const { result } = await call({ types: ["boosted_fees"] });
        expect(result.isError).toBe(true);
        expect(result.structuredContent.error).toMatchObject({ code, message: expect.stringContaining("retry") });
      }
    } finally {
      fetch.mockRestore();
    }
  });
});

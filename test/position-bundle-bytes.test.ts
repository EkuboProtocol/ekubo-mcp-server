import { describe, expect, it } from "bun:test";
import type { Env } from "../src/core.js";
import { getPositionsByOwner } from "../src/pools.js";
import { walletBatchEthCallInputSchema } from "../src/wallet-compatibility.js";

const owner = "0x1111111111111111111111111111111111111111";
const native = "0x0000000000000000000000000000000000000000";
const twamm = "0xd47f1b1edcfeabb08f6ebd8fc337c27e636c75ba";

function positions(count: number, chain: "1" | "4663", firstId = 42n) {
  return Array.from({ length: count }, (_, i) => ({
    id: "0x" + (firstId + BigInt(i)).toString(16),
    chain_id: chain,
    positions_address: "0x02D9876A21AF7545f8632C3af76eC90b5ad4b66D",
    owner,
    pool_key: {
      token0: native,
      token1: owner,
      fee: "0x0",
      tick_spacing: "0x400",
      extension: chain === "1" ? twamm : native,
      stableswap_params: null,
    },
    bounds: { lower: -1024, upper: 1024 },
  }));
}

async function ownerPage(data: ReturnType<typeof positions>) {
  const pageSize = data.length;
  const result = await getPositionsByOwner(
    { EKUBO_API_URL: "https://api.test" } as Env,
    { owner, page: 1, pageSize },
    (async (input: RequestInfo | URL) => {
      if (input.toString().includes("/tokens/batch?")) return Response.json([]);
      return Response.json({
        data,
        pagination: { page: 1, pageSize, totalPages: 1, totalItems: pageSize },
      });
    }) as typeof fetch,
  );
  for (const { chain_id, read_calls } of result.current_state_reads) {
    expect(read_calls.chain_id).toBe(chain_id);
    expect(read_calls.block_parameter).toBe("pending");
    expect(Buffer.byteLength(JSON.stringify(read_calls))).toBeLessThanOrEqual(
      524_288,
    );
    walletBatchEthCallInputSchema.parse(read_calls);
  }
  return result.current_state_reads;
}

describe("owner position read bundle limits", () => {
  it("splits at the wallet byte limit without breaking atomic TWAMM reads", async () => {
    const data = positions(125, "1");
    const groups = await ownerPage(data);
    expect(groups.map((g) => g.read_calls.calls.length)).toEqual([124, 1]);
    const calls = groups.flatMap((g) => g.read_calls.calls);
    expect(calls.map((call) => call.id)).toEqual(
      data.map((p) => `ekubo-position-state-${BigInt(p.id)}`),
    );
    for (const call of calls) {
      expect(call.decode).toMatchObject({
        kind: "multicall3",
        function_name: "aggregate3",
        expected_result_count: 3,
      });
    }
  });

  it("keeps a full 512 KiB group and splits one byte earlier for a longer ID", async () => {
    // The decimal token IDs in the call names determine the last few bytes.
    const page = (id: bigint) => [
      ...positions(10, "1"),
      ...positions(1, "1", id),
      ...positions(189, "1", 1n << 191n),
    ];
    const exact = await ownerPage(page(10n ** 10n));
    expect(Buffer.byteLength(JSON.stringify(exact[0].read_calls))).toBe(524_288);
    expect(exact.map((g) => g.read_calls.calls.length)).toEqual([123, 77]);
    const over = await ownerPage(page(10n ** 11n));
    expect(over.map((g) => g.read_calls.calls.length)).toEqual([122, 78]);
  });

  it("retains chain order, deduplication and the 128-call cap for smaller reads", async () => {
    const plain = positions(129, "4663");
    const groups = await ownerPage([plain[0], ...positions(1, "1"), ...plain]);
    expect(groups.map((g) => [g.chain_id, g.read_calls.calls.length])).toEqual([
      ["4663", 128],
      ["4663", 1],
      ["1", 1],
    ]);
    const calls = groups.slice(0, 2).flatMap((g) => g.read_calls.calls);
    expect(calls.map((call) => call.id)).toEqual(
      plain.map((p) => `ekubo-position-state-${BigInt(p.id)}`),
    );
  });
});

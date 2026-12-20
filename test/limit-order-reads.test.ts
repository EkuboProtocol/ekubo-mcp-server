import { describe, expect, it } from "bun:test";
import {
  type Abi, decodeFunctionData, decodeFunctionResult, encodeAbiParameters,
  getAddress, type Hex, maxUint256, parseAbi, parseAbiParameters, zeroAddress,
} from "viem";
import type { Env } from "../src/core.js";
import {
  LIMIT_ORDER_BOOK,
  LIMIT_ORDER_LENS,
  LIMIT_ORDER_MANAGER,
  limitOrderPair,
} from "../src/limit-order-common.js";
import {
  getLimitOrder,
  getLimitOrderBook,
  limitOrderStateReads,
  listLimitOrders,
} from "../src/limit-order-reads.js";
import { MIN_LIMIT_ORDER_LEVEL, MAX_LIMIT_ORDER_LEVEL } from "../src/yul-router.js";
import { fakeArtifactStore } from "./fake-r2.js";

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "unused",
  ACROSS_API_KEY: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
} satisfies Env;

const chainId = "8453";
const owner = getAddress("0xa123456789012345678901234567890123456789");
const token0 = zeroAddress;
const token1 = getAddress("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
const pair = { chainId, sellToken: token1, buyToken: token0 };
const key = {
  id: maxUint256.toString(),
  manager: LIMIT_ORDER_MANAGER.toLowerCase(),
  book: LIMIT_ORDER_BOOK.toLowerCase(),
  token0,
  token1: token1.toLowerCase(),
  is_token1: true,
};

const lens = parseAbi(["function getDepthInRange(address,address,bool,int24,int24,uint256)"]);
const manager = parseAbi(["function ownerOf(uint256)", "function getOrderInfo(uint256,address,address,bool)"]);

function api(body: unknown) {
  return (async (_input: RequestInfo | URL) => Response.json(body)) as typeof fetch;
}

describe("get_limit_order_book", () => {
  it("scans the entire book best first in contiguous, inclusive windows on both sides", () => {
    const book = getLimitOrderBook(pair);
    expect(book).toMatchObject({
      chain_id: chainId, book: LIMIT_ORDER_BOOK, lens: LIMIT_ORDER_LENS,
      token0, token1, is_token1: true, whole_range: true, depth: 8,
    });
    expect(book.read_calls.calls).toHaveLength(30);
    for (const bids of [false, true]) {
      const ids = bids ? book.bid_call_ids : book.ask_call_ids;
      expect(ids).toHaveLength(15);
      let next = bids ? MAX_LIMIT_ORDER_LEVEL : MIN_LIMIT_ORDER_LEVEL;
      for (const id of ids) {
        const call = book.read_calls.calls.find((item) => item.id === id)!;
        expect(call.to).toBe(LIMIT_ORDER_LENS);
        expect(call.decode).toMatchObject({ kind: "function_result", function_name: "getDepthInRange", required: true });
        const { args } = decodeFunctionData({ abi: lens, data: call.data as Hex });
        const [lowToken, highToken, side, start, end, depth] = args;
        expect([lowToken, highToken, side, start, depth]).toEqual([token0, token1, bids, next, 8n]);
        const count = (bids ? start - end : end - start) + 1;
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(120_000);
        next = end + (bids ? -1 : 1);
      }
      expect(next).toBe(bids ? MIN_LIMIT_ORDER_LEVEL - 1 : MAX_LIMIT_ORDER_LEVEL + 1);
    }
    expect(book.checks.join(" ")).toContain("best ask");
    expect(book.checks.join(" ")).toContain("start_level");
    expect(book.checks.join(" ")).toContain("best_opposing_level");
  });

  it("supplies a wallet decode plan for the signed level and full-width remaining and queued amounts", () => {
    const { decode } = getLimitOrderBook({ ...pair, minLevel: -7, maxLevel: -7 }).read_calls.calls[0];
    const remaining = (1n << 112n) - 1n;
    const data = encodeAbiParameters(parseAbiParameters("(int24,uint112,uint112)[]"), [[[-7, remaining, 12n]]]);
    const levels = decodeFunctionResult({
      abi: decode!.abi as Abi,
      functionName: decode!.function_name as string,
      data,
    });
    expect(levels).toEqual([{ level: -7, remaining, queued: 12n }]);
  });

  it("handles a one-level book, small depth and an exact window boundary", () => {
    const request = { chainId, sellToken: token0, buyToken: token1, minLevel: -10, depth: 1 };
    const single = getLimitOrderBook({ ...request, maxLevel: -10 });
    expect(single.whole_range).toBe(false);
    expect(single.read_calls.calls.map(({ data }) => decodeFunctionData({ abi: lens, data: data as Hex }).args))
      .toEqual([[token0, token1, false, -10, -10, 1n], [token0, token1, true, -10, -10, 1n]]);
    expect(single.checks.join(" ")).toContain("best bid");
    expect(single.checks.join(" ")).toContain("get_limit_order_book");
    expect(getLimitOrderBook({ ...request, maxLevel: 119_989 }).read_calls.calls).toHaveLength(2);
    expect(getLimitOrderBook({ ...request, maxLevel: 119_990 }).read_calls.calls).toHaveLength(4);
  });

  it("rejects invalid bounds, chains, pairs and depth before constructing reads", () => {
    for (const override of [
      { depth: 0 }, { depth: 9 }, { depth: 1.1 },
      { minLevel: MIN_LIMIT_ORDER_LEVEL - 1 }, { maxLevel: MAX_LIMIT_ORDER_LEVEL + 1 },
      { minLevel: 0.5 }, { minLevel: 1, maxLevel: 0 }, { chainId: "0" }, { buyToken: token1 },
    ]) {
      expect(() => getLimitOrderBook({ ...pair, ...override })).toThrow();
    }
  });
});

describe("get_limit_order", () => {
  it("reads a known key directly before indexing and preserves the full uint256 NFT ID", () => {
    const result = getLimitOrder({ ...pair, tokenId: `0x${maxUint256.toString(16)}` });
    expect(result).toMatchObject({
      token_id: key.id, book: LIMIT_ORDER_BOOK, manager: LIMIT_ORDER_MANAGER, token0, token1, is_token1: true,
      owner_call_id: "owner", info_call_id: "info",
    });
    expect(result.read_calls).toEqual(limitOrderStateReads(chainId, maxUint256, limitOrderPair(token1, token0)));
    const [ownership, info] = result.read_calls.calls;
    expect(ownership).toMatchObject({ id: "owner", to: LIMIT_ORDER_MANAGER, decode: { function_name: "ownerOf", required: true } });
    expect(info).toMatchObject({ id: "info", to: LIMIT_ORDER_MANAGER, decode: { function_name: "getOrderInfo", required: true } });
    expect(decodeFunctionData({ abi: manager, data: ownership.data as Hex }).args).toEqual([maxUint256]);
    expect(decodeFunctionData({ abi: manager, data: info.data as Hex }).args).toEqual([maxUint256, token0, token1, true]);
    const data = encodeAbiParameters(parseAbiParameters("int24,uint112,uint256"), [-123, 1n, maxUint256]);
    expect(decodeFunctionResult({ abi: info.decode!.abi as Abi, functionName: info.decode!.function_name as string, data }))
      .toEqual([-123, 1n, maxUint256]);
    expect(() => getLimitOrder({ ...pair, tokenId: (maxUint256 + 1n).toString() })).toThrow();
  });
});

describe("list_limit_orders", () => {
  it("passes a pinned manager and checksummed owner, deduplicates exact keys and preserves the direction", async () => {
    let request: URL | undefined;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      request = new URL(String(input));
      return Response.json({ orders: [key, key, { ...key, is_token1: false }] });
    }) as typeof fetch;
    const page = await listLimitOrders(env, { chainId, owner: owner.toLowerCase() }, fetcher);
    expect(request?.href).toBe(`https://api.test/limit-orders/evm/${chainId}/owners/${owner}?manager=${LIMIT_ORDER_MANAGER}`);
    expect(page).toMatchObject({ owner, total: 2, offset: 0, limit: 10, next_offset: null });
    expect(page.orders[0]).toMatchObject({ sell_token: token1, buy_token: token0, is_token1: true });
    expect(page.orders[1]).toMatchObject({ sell_token: token0, buy_token: token1, is_token1: false });
    const calls = page.read_calls!.calls;
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((call) => call.id)).size).toBe(4);
    for (const order of page.orders) {
      const ownership = calls.find(({ id }) => id === order.owner_call_id)!;
      const info = calls.find(({ id }) => id === order.info_call_id)!;
      expect(decodeFunctionData({ abi: manager, data: ownership.data as Hex }).args).toEqual([maxUint256]);
      expect(decodeFunctionData({ abi: manager, data: info.data as Hex }).args).toEqual([maxUint256, token0, token1, order.is_token1]);
    }
  });

  it("limits reads to each page and omits empty wallet batches even when the index is behind", async () => {
    const orders = Array.from({ length: 11 }, (_, index) => ({ ...key, id: String(index) }));
    const first = await listLimitOrders(env, { chainId, owner }, api({ orders }));
    expect(first.next_offset).toBe(10);
    expect(first.read_calls!.calls).toHaveLength(20);
    const last = await listLimitOrders(env, { chainId, owner, offset: 10, limit: 1 }, api({ orders }));
    expect(last.orders[0].token_id).toBe("10");
    expect(last.next_offset).toBeNull();
    expect(last.read_calls!.calls).toHaveLength(2);
    for (const source of [orders, []]) {
      const empty = await listLimitOrders(env, { chainId, owner, offset: source.length }, api({ orders: source }));
      expect(empty.orders).toEqual([]);
      expect(empty.next_offset).toBeNull();
      expect(empty).not.toHaveProperty("read_calls");
      expect(empty.checks.join(" ")).toContain("get_limit_order");
    }
  });

  it("rejects invalid owners, chains and pagination before any API request", async () => {
    let requested = false;
    const fetcher = (async (_input: RequestInfo | URL) => { requested = true; return Response.json({ orders: [] }); }) as typeof fetch;
    for (const override of [{ owner: "0x1" }, { owner: zeroAddress }, { chainId: "0" }, { limit: 0 }, { limit: 11 }, { offset: -1 }, { offset: 1.5 }]) {
      await expect(listLimitOrders(env, { chainId, owner, ...override }, fetcher)).rejects.toThrow();
    }
    expect(requested).toBe(false);
  });

  it("fails closed on malformed keys, mismatched deployments and unsafe NFT IDs", async () => {
    for (const override of [
      { manager: owner }, { book: owner }, { id: "garbage" }, { id: 123 }, { id: (maxUint256 + 1n).toString() },
      { token0: "0x" }, { token0: token1 }, { token0: token1, token1: token0 }, { is_token1: "false" },
    ]) {
      await expect(listLimitOrders(env, { chainId, owner }, api({ orders: [key, { ...key, ...override }] })))
        .rejects.toMatchObject({ code: "invalid_upstream_response", message: expect.stringContaining("orders.1.") });
    }
    await expect(listLimitOrders(env, { chainId, owner }, api({ orders: null })))
      .rejects.toMatchObject({ code: "invalid_upstream_response" });
  });

  it("distinguishes HTTP, JSON, network and timeout failures without echoing payloads", async () => {
    const cases = [
      ["upstream_error", () => Response.redirect("https://unexpected.test/private", 302)],
      ["upstream_error", () => new Response("private details", { status: 503 })],
      ["invalid_upstream_response", () => new Response("private details")],
      ["upstream_error", () => { throw new Error("private details"); }],
      ["upstream_timeout", () => { throw new DOMException("private details", "TimeoutError"); }],
      ["upstream_timeout", () => { throw new DOMException("private details", "AbortError"); }],
    ] as const;
    for (const [code, response] of cases) {
      const fetcher = (async (_input: RequestInfo | URL) => response()) as typeof fetch;
      await expect(listLimitOrders(env, { chainId, owner }, fetcher))
        .rejects.toMatchObject({ code, message: expect.not.stringContaining("private details") });
    }
  });
});

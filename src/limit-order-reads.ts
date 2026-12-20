import { encodeFunctionData, getAddress } from "viem";
import { z } from "zod";
import { functionReadCall, readCallsBundle } from "./abi-decode.js";
import { type Env, ServiceError } from "./core.js";
import {
  assertLimitOrderChain,
  LIMIT_ORDER_BOOK,
  LIMIT_ORDER_LENS,
  LIMIT_ORDER_LENS_ABI,
  LIMIT_ORDER_MANAGER,
  LIMIT_ORDER_MANAGER_ABI,
  limitOrderAccount,
  limitOrderPair,
  limitTokenId,
  requireLimitLevel,
} from "./limit-order-common.js";
import { MAX_LIMIT_ORDER_LEVEL, MIN_LIMIT_ORDER_LEVEL } from "./yul-router.js";

type Pair = ReturnType<typeof limitOrderPair>;
type PairInput = { chainId: string; sellToken: string; buyToken: string };

const WALLET_READ = "Pass read_calls_reference unchanged as wallet_batch_eth_call's reference argument. Use only successful decoded results. Retry failed reads before relying on them.";
const WINDOW_LEVELS = 120_000;

function bounded(value: number, label: string, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ServiceError("invalid_input", `${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function describePair(pair: Pair) {
  return {
    sell_token: pair.sellToken,
    buy_token: pair.buyToken,
    token0: pair.token0,
    token1: pair.token1,
    is_token1: pair.isToken1,
  };
}

// Match the interface's inclusive, gas-bounded windows. A take visits asks
// upwards from the lowest level and bids downwards from the highest.
function depthCalls(pair: Pair, bids: boolean, low: number, high: number, depth: number) {
  const count = Math.ceil((high - low + 1) / WINDOW_LEVELS);
  return Array.from({ length: count }, (_, i) => {
    const start = bids ? high - i * WINDOW_LEVELS : low + i * WINDOW_LEVELS;
    const end = bids ? Math.max(low, start - WINDOW_LEVELS + 1) : Math.min(high, start + WINDOW_LEVELS - 1);
    return functionReadCall({
      id: `${bids ? "bid" : "ask"}_${i}`,
      to: LIMIT_ORDER_LENS,
      abi: LIMIT_ORDER_LENS_ABI,
      functionName: "getDepthInRange",
      data: encodeFunctionData({
        abi: LIMIT_ORDER_LENS_ABI,
        functionName: "getDepthInRange",
        args: [pair.token0, pair.token1, bids, start, end, BigInt(depth)],
      }),
    });
  });
}

export function getLimitOrderBook(input: PairInput & { depth?: number; minLevel?: number; maxLevel?: number }) {
  assertLimitOrderChain(input.chainId);
  const pair = limitOrderPair(input.sellToken, input.buyToken);
  const depth = bounded(input.depth ?? 8, "depth", 1, 8);
  const low = requireLimitLevel(input.minLevel ?? MIN_LIMIT_ORDER_LEVEL, "min_level");
  const high = requireLimitLevel(input.maxLevel ?? MAX_LIMIT_ORDER_LEVEL, "max_level");
  if (low > high) throw new ServiceError("invalid_level", "min_level must be at most max_level.");
  const wholeRange = low === MIN_LIMIT_ORDER_LEVEL && high === MAX_LIMIT_ORDER_LEVEL;
  const asks = depthCalls(pair, false, low, high, depth);
  const bids = depthCalls(pair, true, low, high, depth);
  return {
    chain_id: input.chainId,
    book: LIMIT_ORDER_BOOK,
    lens: LIMIT_ORDER_LENS,
    ...describePair(pair),
    depth,
    min_level: low,
    max_level: high,
    whole_range: wholeRange,
    ask_call_ids: asks.map(({ id }) => id),
    bid_call_ids: bids.map(({ id }) => id),
    read_calls: readCallsBundle({ chainId: input.chainId, calls: [...asks, ...bids] }),
    checks: [
      WALLET_READ,
      "Require every window to succeed. Concatenate decoded levels in ask_call_ids and bid_call_ids order separately. Keep the first depth levels per side. Asks sell token0 in ascending level order. Bids sell token1 in descending order.",
      "The price before rounding is 1.000001^(100 * level) base units of token1 per base unit of token0. remaining is the current amount and queued waits behind it, both in the side's sell token base units.",
      ...(wholeRange ? [] : ["This range can omit better prices. Repeat get_limit_order_book without min_level or max_level before deciding whether a price crosses."]),
      pair.isToken1
        ? "Selling token1 crosses when the best ask (lowest ask level) is at or below your level."
        : "Selling token0 crosses when the best bid (highest bid level) is at or above your level.",
      "Pass that level as best_opposing_level to quote_limit_order or prepare_limit_order. Use null only when a successful full scan finds no opposing orders. To take liquidity, pass that level as start_level to quote_limit_order_fill, then use prepare_limit_order_fill.",
    ],
  };
}

const OWNER_ABI = LIMIT_ORDER_MANAGER_ABI.filter((item) => item.name === "ownerOf");
const INFO_ABI = LIMIT_ORDER_MANAGER_ABI.filter((item) => item.name === "getOrderInfo");

function stateCalls(tokenId: bigint, pair: Pair, suffix = "") {
  return [
    functionReadCall({
      id: `owner${suffix}`,
      to: LIMIT_ORDER_MANAGER,
      abi: OWNER_ABI,
      functionName: "ownerOf",
      data: encodeFunctionData({ abi: OWNER_ABI, functionName: "ownerOf", args: [tokenId] }),
    }),
    functionReadCall({
      id: `info${suffix}`,
      to: LIMIT_ORDER_MANAGER,
      abi: INFO_ABI,
      functionName: "getOrderInfo",
      data: encodeFunctionData({
        abi: INFO_ABI,
        functionName: "getOrderInfo",
        args: [tokenId, pair.token0, pair.token1, pair.isToken1],
      }),
    }),
  ] as const;
}

export function limitOrderStateReads(chainId: string, tokenId: bigint, pair: Pair) {
  assertLimitOrderChain(chainId);
  return readCallsBundle({ chainId, calls: stateCalls(tokenId, pair) });
}

const STATE_CHECKS = [
  WALLET_READ,
  "Check that the owner decoded for owner_call_id matches the intended owner and sender. Skip transferred or burned NFTs. Read level, unfilled (sell token base units) and proceeds (buy token base units) from info_call_id. Ignore keys with both amounts zero.",
  "Use the same chain_id, token_id, sell_token and buy_token with prepare_limit_order_collection to collect positive proceeds or prepare_limit_order_cancel to refund unfilled size and collect proceeds.",
];

export function getLimitOrder(input: PairInput & { tokenId: string }) {
  assertLimitOrderChain(input.chainId);
  const pair = limitOrderPair(input.sellToken, input.buyToken);
  const tokenId = limitTokenId(input.tokenId);
  const reads = limitOrderStateReads(input.chainId, tokenId, pair);
  return {
    chain_id: input.chainId,
    book: LIMIT_ORDER_BOOK,
    manager: LIMIT_ORDER_MANAGER,
    token_id: tokenId.toString(),
    ...describePair(pair),
    owner_call_id: reads.calls[0].id,
    info_call_id: reads.calls[1].id,
    read_calls: reads,
    checks: [
      ...STATE_CHECKS,
      "Only this pair and side are checked. Use list_limit_orders to discover other indexed keys owned by the wallet.",
    ],
  };
}

const apiAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((value) => getAddress(value));
// Fixed-width hex sorts numerically after normalizing the checksum case.
const indexedOrder = z.object({
  id: z.string().refine((id) => /^(0|[1-9][0-9]{0,77})$/.test(id) && BigInt(id) < 1n << 256n),
  manager: apiAddress.pipe(z.literal(LIMIT_ORDER_MANAGER)),
  book: apiAddress.pipe(z.literal(LIMIT_ORDER_BOOK)),
  token0: apiAddress,
  token1: apiAddress,
  is_token1: z.boolean(),
}).refine((key) => key.token0.toLowerCase() < key.token1.toLowerCase(), { path: ["token1"] });
const indexedOrders = z.object({ orders: z.array(indexedOrder) });

function parseOrders(body: unknown) {
  const parsed = indexedOrders.safeParse(body);
  if (!parsed.success) {
    const location = parsed.error.issues[0].path.join(".") || "response";
    throw new ServiceError("invalid_upstream_response", `Invalid limit order index at ${location}. Retry list_limit_orders or check a known key with get_limit_order.`);
  }
  // An NFT can have multiple keys, including both sides of the same pair.
  const keys = new Map<string, z.infer<typeof indexedOrder>>();
  for (const key of parsed.data.orders) {
    keys.set(`${key.id}:${key.token0}:${key.token1}:${key.is_token1}`, key);
  }
  return [...keys.values()];
}

async function ownerKeys(url: URL, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(20_000);
  try {
    const response = await fetcher(url, {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      // Workers supports manual and follow. Surface 3xx as an upstream
      // failure below without forwarding an owner query to another host.
      redirect: "manual",
      signal,
    });
    if (!response.ok) {
      throw new ServiceError("upstream_error", `Limit order index returned HTTP ${response.status}. Retry list_limit_orders.`);
    }
    return parseOrders(await response.json());
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
      throw new ServiceError("upstream_timeout", "Limit order index timed out. Retry list_limit_orders.", { retryable: true });
    }
    if (error instanceof SyntaxError) {
      throw new ServiceError("invalid_upstream_response", "Limit order index returned invalid JSON. Retry list_limit_orders.");
    }
    throw new ServiceError("upstream_error", "Limit order index request failed. Retry list_limit_orders.");
  }
}

function indexedState(key: z.infer<typeof indexedOrder>, index: number) {
  const pair = key.is_token1 ? limitOrderPair(key.token1, key.token0) : limitOrderPair(key.token0, key.token1);
  const calls = stateCalls(BigInt(key.id), pair, `_${index}`);
  return {
    order: {
      token_id: key.id,
      ...describePair(pair),
      owner_call_id: calls[0].id,
      info_call_id: calls[1].id,
    },
    calls,
  };
}

export async function listLimitOrders(
  env: Env,
  input: { chainId: string; owner: string; offset?: number; limit?: number },
  fetcher: typeof fetch = fetch,
) {
  assertLimitOrderChain(input.chainId);
  const owner = limitOrderAccount(input.owner, "owner");
  const offset = bounded(input.offset ?? 0, "offset", 0, Number.MAX_SAFE_INTEGER);
  const limit = bounded(input.limit ?? 10, "limit", 1, 10);
  const url = new URL(`/limit-orders/evm/${input.chainId}/owners/${owner}`, env.EKUBO_API_URL);
  url.searchParams.set("manager", LIMIT_ORDER_MANAGER);
  const keys = await ownerKeys(url, fetcher);
  const page = keys.slice(offset, offset + limit).map(indexedState);
  const nextOffset = offset + page.length < keys.length ? offset + page.length : null;
  return {
    chain_id: input.chainId,
    owner,
    book: LIMIT_ORDER_BOOK,
    manager: LIMIT_ORDER_MANAGER,
    offset,
    limit,
    total: keys.length,
    next_offset: nextOffset,
    orders: page.map(({ order }) => order),
    ...(page.length ? {
      read_calls: readCallsBundle({ chainId: input.chainId, calls: page.flatMap(({ calls }) => calls) }),
    } : {}),
    checks: [
      "The index returns historical keys for currently owned NFTs and can lag. Check a newly mined order with get_limit_order using the NFT token_id and the original sell_token and buy_token.",
      ...(page.length ? STATE_CHECKS : []),
      ...(nextOffset === null ? [] : ["Repeat list_limit_orders with offset set to next_offset for the next page."]),
    ],
  };
}

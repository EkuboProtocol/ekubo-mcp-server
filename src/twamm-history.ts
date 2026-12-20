import { encodeEvmTwammOrderConfig } from "@ekubo/sdk";
import {
  encodeFunctionData,
  getAddress,
  isAddress,
  numberToHex,
  parseAbi,
  zeroAddress,
} from "viem";
import { z } from "zod";
import { functionReadCall, readCallsBundle } from "./abi-decode.js";
import { EVM_HISTORY_CHAINS } from "./chain-support.js";
import { twammManagers } from "./orders.js";
import { type Env, ServiceError } from "./core.js";

// Bound the number of keys handed to the wallet, independently of the NFT
// page size. Protocol-owned orders can accumulate hundreds of splits.
const SPLITS_PER_PAGE = 100;
const OWNER_ABI = parseAbi(["function ownerOf(uint256 id) view returns (address owner)"]);
const STATE = "executeVirtualOrdersAndGetCurrentOrderInfo";
const V2_ABI = parseAbi([
  "function executeVirtualOrdersAndGetCurrentOrderInfo(uint256 id,(address sellToken,address buyToken,uint64 fee,uint256 startTime,uint256 endTime) orderKey) view returns (uint112 saleRate,uint256 amountSold,uint256 remainingSellAmount,uint128 purchasedAmount)",
]);
const V3_ABI = parseAbi([
  "function executeVirtualOrdersAndGetCurrentOrderInfo(uint256 id,(address token0,address token1,bytes32 config) orderKey) view returns (uint112 saleRate,uint256 amountSold,uint256 remainingSellAmount,uint128 purchasedAmount)",
]);

interface HistoryInput {
  chainId: string;
  owner: string;
  state?: "opened" | "closed";
  page?: number;
  pageSize?: number;
  splitOffset?: number;
}

function requestParameters({ owner, chainId, state, ...paging }: HistoryInput) {
  if (typeof owner !== "string" || !isAddress(owner) || owner === zeroAddress) {
    throw new ServiceError("invalid_input", "Use a nonzero 20-byte EVM owner address in lowercase or with its checksum.");
  }
  if (!EVM_HISTORY_CHAINS.has(chainId)) {
    throw new ServiceError("unsupported_chain", `Use a supported EVM chain_id (${[...EVM_HISTORY_CHAINS].join(", ")}).`);
  }
  if (state !== undefined && state !== "opened" && state !== "closed") {
    throw new ServiceError("invalid_input", "Use state opened or closed, or omit it for both.");
  }
  return { owner: getAddress(owner), chainId, state, ...pageParameters(paging) };
}

function pageNumber(value: number, name: string, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ServiceError("invalid_input", `Use an integer ${name} from ${min} to ${max}.`);
  }
  return value;
}

function pageParameters({ page = 1, pageSize = 10, splitOffset = 0 }: Pick<HistoryInput, "page" | "pageSize" | "splitOffset">) {
  return {
    page: pageNumber(page, "page", 1, 2_147_483_647),
    pageSize: pageNumber(pageSize, "page_size", 1, 50),
    splitOffset: pageNumber(splitOffset, "split_offset", 0, Number.MAX_SAFE_INTEGER),
  };
}
type Query = ReturnType<typeof requestParameters>;

function invalidHistory(): never {
  throw new ServiceError(
    "invalid_upstream_response",
    "Ekubo returned invalid TWAMM history. Retry this page before using any order.",
  );
}

async function fetchHistory(env: Pick<Env, "EKUBO_API_URL">, query: Query, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(20_000);
  try {
    const url = new URL(`/twap/orders/${query.owner}`, env.EKUBO_API_URL);
    url.searchParams.set("chainId", query.chainId);
    if (query.state) url.searchParams.set("state", query.state);
    url.searchParams.set("page", String(query.page));
    url.searchParams.set("pageSize", String(query.pageSize));
    const response = await fetcher(url.toString(), {
      signal,
      headers: { accept: "application/json" },
      redirect: "manual",
    });
    if (response.ok) return await response.json();
  } catch (error) {
    if (signal.aborted || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) {
      throw new ServiceError("upstream_timeout", "TWAMM history timed out. Retry with a smaller page_size.", { retryable: true });
    }
    if (error instanceof SyntaxError) invalidHistory();
  }
  throw new ServiceError("upstream_error", "Could not retrieve TWAMM history. Retry this page later.");
}

// The API uses unpadded hexadecimal addresses and ids, decimal strings for
// amounts, and JSON integers for Unix seconds. Never round-trip a uint via Number.
function uint(bits: number, hex = false) {
  return z.string().max(78)
    .regex(hex ? /^(?:0x[0-9a-fA-F]{1,64}|[0-9]+)$/ : /^[0-9]+$/)
    .transform((value) => BigInt(value))
    .refine((value) => value < 1n << BigInt(bits));
}
const address = uint(160, true).transform((value) => getAddress(numberToHex(value, { size: 20 })));
const timestamp = z.number().int().nonnegative();
const splitSchema = z.object({
  key: z.object({
    sell_token: address,
    buy_token: address,
    fee: uint(64, true),
    start_time: timestamp,
    end_time: timestamp,
  }),
  sale_rate: uint(112),
  last_collect_proceeds: timestamp.nullable(),
  total_proceeds_withdrawn: uint(256).nullable(),
  total_amount_sold: uint(256).nullable(),
  amount_sold_checkpoint: uint(256).optional(),
  amount_sold_checkpoint_time: timestamp.optional(),
});
const pageSchema = z.object({
  orders: z.array(z.object({
    chain_id: uint(64, true),
    nft_address: address,
    token_id: uint(256, true),
    orders: z.array(splitSchema).min(1),
  })).max(50),
  pagination: z.object({
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    totalPages: z.number().int().nonnegative(),
    totalItems: z.number().int().nonnegative(),
  }),
});
type Split = z.infer<typeof splitSchema>;
type Order = z.infer<typeof pageSchema>["orders"][number];

function historyPage(raw: unknown, query: Query) {
  const parsed = pageSchema.safeParse(raw);
  if (!parsed.success) invalidHistory();
  const { orders, pagination } = parsed.data;
  const { page, pageSize, totalPages, totalItems } = pagination;
  const remaining = Math.max(0, totalItems - (page - 1) * pageSize);
  if (
    page !== query.page || pageSize !== query.pageSize ||
    totalPages !== Math.ceil(totalItems / pageSize) ||
    orders.length !== Math.min(pageSize, remaining)
  ) invalidHistory();
  return { orders, pagination };
}

function isClosed(part: Split) {
  return part.last_collect_proceeds !== null &&
    (part.sale_rate === 0n || part.last_collect_proceeds >= part.key.end_time);
}

function splitKey(part: Split) {
  const { sell_token, buy_token, fee, start_time, end_time } = part.key;
  const checkpoint = part.amount_sold_checkpoint_time;
  if (
    sell_token === buy_token || start_time >= end_time ||
    (checkpoint === undefined) !== (part.amount_sold_checkpoint === undefined) ||
    (checkpoint !== undefined && (checkpoint < start_time || checkpoint > end_time))
  ) invalidHistory();
  return {
    sellToken: sell_token,
    buyToken: buy_token,
    fee,
    startTime: BigInt(start_time),
    endTime: BigInt(end_time),
  };
}

function packedOrderKey(key: ReturnType<typeof splitKey>) {
  const { sellToken, buyToken, fee, startTime, endTime } = key;
  const isSellingToken1 = BigInt(sellToken) > BigInt(buyToken);
  return {
    token0: isSellingToken1 ? buyToken : sellToken,
    token1: isSellingToken1 ? sellToken : buyToken,
    config: encodeEvmTwammOrderConfig({ fee, isSellingToken1, startTime, endTime }),
  };
}

function optionalAmount(value: bigint | number | null | undefined) {
  return value?.toString() ?? null;
}

function prepareSplit(order: Order, version: "v2" | "v3", part: Split, id: string) {
  const key = splitKey(part);
  const orderKey = packedOrderKey(key);
  const data = version === "v2"
    ? encodeFunctionData({ abi: V2_ABI, functionName: STATE, args: [order.token_id, key] })
    : encodeFunctionData({ abi: V3_ABI, functionName: STATE, args: [order.token_id, orderKey] });
  return {
    call: functionReadCall({
      id,
      to: order.nft_address,
      abi: version === "v2" ? V2_ABI : V3_ABI,
      functionName: STATE,
      data,
    }),
    summary: {
      order_key: orderKey,
      sell_token: key.sellToken,
      buy_token: key.buyToken,
      fee: key.fee.toString(),
      start_time: key.startTime.toString(),
      end_time: key.endTime.toString(),
      indexed_sale_rate: part.sale_rate.toString(),
      last_collect_proceeds: optionalAmount(part.last_collect_proceeds),
      total_amount_sold: optionalAmount(part.total_amount_sold),
      total_proceeds_withdrawn: optionalAmount(part.total_proceeds_withdrawn),
      amount_sold_checkpoint: optionalAmount(part.amount_sold_checkpoint),
      amount_sold_checkpoint_time: optionalAmount(part.amount_sold_checkpoint_time),
      state_call_id: id,
    },
  };
}

// The index sorts by end time only. Break ties with every remaining key
// field so identical pages never repeat or skip splits when the offset moves.
function compareSplits({ key: a }: Split, { key: b }: Split) {
  return b.end_time - a.end_time || b.start_time - a.start_time ||
    b.sell_token.localeCompare(a.sell_token) || b.buy_token.localeCompare(a.buy_token) ||
    (a.fee < b.fee ? 1 : a.fee > b.fee ? -1 : 0);
}

function prepareOrder(
  order: Order, index: number, query: Query, deployments: ReturnType<typeof twammManagers>, cursor: number,
) {
  if (order.chain_id.toString() !== query.chainId) invalidHistory();
  const manager = order.nft_address;
  const version = deployments.get(manager);
  if (!version) invalidHistory();
  const state = order.orders.every(isClosed) ? "closed" : "opened";
  if (query.state && query.state !== state) invalidHistory();
  const parts = order.orders.sort(compareSplits);
  if (parts.some((part, i) => i > 0 && compareSplits(parts[i - 1], part) === 0)) invalidHistory();
  const start = Math.max(0, query.splitOffset - cursor);
  const end = query.splitOffset + SPLITS_PER_PAGE - cursor;
  if (end <= 0 || start >= parts.length) return null;
  const owner = functionReadCall({
    id: `twamm-${index}-owner`,
    to: manager,
    abi: OWNER_ABI,
    functionName: "ownerOf",
    data: encodeFunctionData({ abi: OWNER_ABI, functionName: "ownerOf", args: [order.token_id] }),
  });
  const splits = parts.slice(start, end).map((part, i) =>
    prepareSplit(order, version, part, `twamm-${index}-state-${start + i}`));
  return {
    calls: [owner, ...splits.map(({ call }) => call)],
    summary: {
      orders_address: manager,
      manager_version: version,
      state,
      token_id: order.token_id.toString(),
      owner_call_id: owner.id,
      split_count: parts.length,
      split_offset: start,
      orders: splits.map(({ summary }) => summary),
    },
  };
}

function splitPage(page: ReturnType<typeof historyPage>, query: Query) {
  const deployments = twammManagers(query.chainId);
  const ids = page.orders.map((order) => `${order.nft_address}:${order.token_id}`);
  if (new Set(ids).size !== ids.length) invalidHistory();
  const groups = [];
  let count = 0;
  for (const [index, order] of page.orders.entries()) {
    const group = prepareOrder(order, index, query, deployments, count);
    if (group) groups.push(group);
    count += order.orders.length;
  }
  const next = query.splitOffset + SPLITS_PER_PAGE;
  const { page: number, totalPages } = page.pagination;
  const pagination = {
    ...page.pagination,
    splits_in_page: count,
    split_offset: query.splitOffset,
    next_split_offset: next < count ? next : null,
    next_page: next >= count && number < totalPages ? number + 1 : null,
  };
  return { groups, pagination };
}

export async function getTwammOrdersByOwner(
  env: Pick<Env, "EKUBO_API_URL">,
  input: HistoryInput,
  fetcher: typeof fetch = fetch,
) {
  const query = requestParameters(input);
  const page = historyPage(await fetchHistory(env, query, fetcher), query);
  const { groups, pagination } = splitPage(page, query);
  // At most 50 ownership and 100 state reads, all in one pending batch.
  const calls = groups.flatMap(({ calls }) => calls);
  const chainId = query.chainId;
  return {
    chain_id: query.chainId,
    owner: query.owner,
    state: query.state ?? "all",
    orders: groups.map(({ summary }) => summary),
    pagination,
    current_state_reads: calls.length ? [{ chain_id: chainId, read_calls: readCallsBundle({ chainId, calls }) }] : [],
    guidance: {
      history: "Indexed DCA history in base units and Unix seconds. State covers the whole NFT. Closed history can include burned NFTs. An empty later page can report zero totals.",
      paging: "Splits are newest end time first per NFT. Use next_split_offset as split_offset on this page while present. Then use next_page with split_offset 0. Refresh from page 1 before acting if the order set changed.",
      reads: "Pass each read_calls_reference unchanged to wallet_batch_eth_call on chain_id. Join by call id. Require ownerOf to match owner before acting. State returns saleRate (Q32), amountSold, remainingSellAmount and purchasedAmount in that order. Never broadcast these reads.",
      actions: "Pass orders_address, token_id and the selected order_key values as order_keys to prepare_twamm_order_collection. For prepare_twamm_order_stop use each order_key, end_time and fresh pending saleRate with the pending block timestamp. Never use indexed_sale_rate for a stop.",
    },
  };
}

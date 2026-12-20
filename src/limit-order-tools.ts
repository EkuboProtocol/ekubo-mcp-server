import { z } from "zod";
import { artifactReferenceSchema } from "./artifact-store.js";
import type { Env } from "./core.js";
import { address, chainId, swapDeadlineMinutes, tokenAddressSchema, uintLikeString, uintString } from "./evm-input.js";
import {
  prepareLimitOrder, prepareLimitOrderExit, prepareLimitOrderFill, quoteLimitOrder, quoteLimitOrderFill,
} from "./limit-order-actions.js";
import { getLimitOrder, getLimitOrderBook, listLimitOrders } from "./limit-order-reads.js";
import { canonicalChainId } from "./pools.js";
import { MAX_LIMIT_ORDER_LEVEL, MIN_LIMIT_ORDER_LEVEL } from "./yul-router.js";

const level = z.number().int().min(MIN_LIMIT_ORDER_LEVEL).max(MAX_LIMIT_ORDER_LEVEL);
const bestLevel = level.nullable().describe("Best opposing level from the whole book or null if empty");
const pair = { chain_id: chainId, sell_token: tokenAddressSchema, buy_token: tokenAddressSchema };
const key = { ...pair, token_id: uintLikeString.describe("Order NFT ID") };
const terms = {
  ...pair,
  sell_amount: uintString.optional(),
  min_buy_amount: uintString.optional(),
  level: level.optional(),
};
const fill = {
  ...terms,
  sell_amount: uintString,
  level,
  start_level: level.describe("Best opposite level"),
};
const quote = z.strictObject({
  specified_token: address,
  calculated_token: address,
  specified_amount: uintString,
  calculated_amount: uintString,
});
const exit = z.strictObject({ ...key, sender: address });

function pairInput(input: { chain_id: number | string; sell_token: string; buy_token: string }) {
  return { chainId: canonicalChainId(input.chain_id), sellToken: input.sell_token, buyToken: input.buy_token };
}

function termInput(input: z.infer<z.ZodObject<typeof terms>>) {
  return { ...pairInput(input), sellAmount: input.sell_amount, minBuyAmount: input.min_buy_amount, level: input.level };
}

function fillInput(input: z.infer<z.ZodObject<typeof fill>>) {
  return { ...termInput(input), sellAmount: input.sell_amount, level: input.level, startLevel: input.start_level };
}

function exitInput(input: z.infer<typeof exit>) {
  return { ...pairInput(input), sender: input.sender, tokenId: input.token_id };
}

function tool<S extends z.ZodObject>(
  name: string, title: string, description: string, schema: S, handler: (input: z.infer<S>, env: Env) => unknown,
) {
  return { name, title, description, schema, handler: (input: unknown, env: Env) => handler(input as z.infer<S>, env) };
}

const read = "Pass read_calls_reference to wallet_batch_eth_call.";
const amounts = "Supply two of sell_amount, min_buy_amount (base units) and level.";
export const limitOrderTools = [
  tool(
    "get_limit_order_book", "Read the Ekubo limit order book",
    `Bid and ask depth in base units, whole level range by default, depth 8 per side. ${read} Use the best opposing level with quote_limit_order.`,
    z.strictObject({ ...pair, depth: z.number().int().min(1).max(8).optional(), min_level: level.optional(), max_level: level.optional() }),
    (input) => getLimitOrderBook({
      ...pairInput(input), depth: input.depth, minLevel: input.min_level, maxLevel: input.max_level,
    }),
  ),
  tool(
    "list_limit_orders", "Find a wallet's Ekubo limit orders",
    `Indexed order keys including historical ones. Verify live ownership, unfilled size and proceeds in base units. ${read} Start at offset 0, limit 10. Page with next_offset.`,
    z.strictObject({
      chain_id: chainId, owner: address, offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(10).optional(),
    }),
    (input, env) => listLimitOrders(env, {
      chainId: canonicalChainId(input.chain_id), owner: input.owner, offset: input.offset, limit: input.limit,
    }),
  ),
  tool(
    "get_limit_order", "Check one Ekubo limit order",
    `Check owner, level, unfilled size and proceeds in base units for one NFT, pair and side, including before indexing. ${read} Then prepare_limit_order_cancel or prepare_limit_order_collection.`,
    z.strictObject(key),
    (input) => getLimitOrder({ ...pairInput(input), tokenId: input.token_id }),
  ),
  tool(
    "quote_limit_order", "Price a new Ekubo limit order",
    `${amounts} Level n prices lower-address token0 in token1 base units at 1.000001^(100n). Derive the missing term and check full-fill proceeds. Use get_limit_order_book to decide whether to fill first.`,
    z.strictObject({ ...terms, best_opposing_level: bestLevel.optional() }),
    (input) => quoteLimitOrder({ ...termInput(input), bestOpposingLevel: input.best_opposing_level }),
  ),
  tool(
    "quote_limit_order_fill", "Quote an immediate limit order fill",
    `Quote up to sell_amount in base units from start_level through level with the Yul router. ${read} Pass the decoded quote to prepare_limit_order_fill, or prepare_limit_order if both amounts are zero.`,
    z.strictObject(fill),
    (input) => quoteLimitOrderFill(fillInput(input)),
  ),
  tool(
    "prepare_limit_order", "Place a resting Ekubo limit order",
    `Prepare a new order NFT. ${amounts} Check get_limit_order_book first. If crossing, use quote_limit_order_fill and fill first unless quote_result is zero/zero. Verify the mined NFT with get_limit_order.`,
    z.strictObject({ ...terms, sender: address, best_opposing_level: bestLevel, quote_result: quote.optional() }),
    (input) => prepareLimitOrder({
      ...termInput(input), sender: input.sender, bestOpposingLevel: input.best_opposing_level, quoteResult: input.quote_result,
    }),
  ),
  tool(
    "prepare_limit_order_fill", "Fill against Ekubo limit orders now",
    "Use the same terms and decoded quote_result from quote_limit_order_fill, all amounts in base units. Trade only the quoted input to sender or revert. After confirmation re-quote any remainder separately.",
    z.strictObject({ ...fill, sender: address, quote_result: quote, swap_deadline_minutes: swapDeadlineMinutes }),
    (input) => prepareLimitOrderFill({
      ...fillInput(input), sender: input.sender, quoteResult: input.quote_result, deadlineMinutes: input.swap_deadline_minutes,
    }),
  ),
  tool(
    "prepare_limit_order_cancel", "Cancel or withdraw an Ekubo limit order",
    "After get_limit_order, refund all unfilled size and withdraw proceeds to the owner, including a fully filled order. Only the specified pair and side are closed.",
    exit,
    (input) => prepareLimitOrderExit({ ...exitInput(input), action: "cancel" }),
  ),
  tool(
    "prepare_limit_order_collection", "Collect Ekubo limit order proceeds",
    "After get_limit_order, collect proceeds to the owner. Any unfilled size stays open but loses queue priority. To withdraw everything use prepare_limit_order_cancel.",
    exit,
    (input) => prepareLimitOrderExit({ ...exitInput(input), action: "collect" }),
  ),
];

export const limitOrderCatalog = limitOrderTools.map(({ name, title, description, schema }) => ({
  name, title, description, inputSchema: z.toJSONSchema(schema, { io: "input" }),
}));

const walletRead = z.looseObject({ read_calls_reference: artifactReferenceSchema });
export const limitOrderOutputs = {
  get_limit_order_book: walletRead,
  list_limit_orders: z.looseObject({
    orders: z.array(z.looseObject({ token_id: z.string() })),
    next_offset: z.number().int().nullable(),
    read_calls_reference: artifactReferenceSchema.optional(),
  }),
  get_limit_order: walletRead,
  quote_limit_order: z.looseObject({
    sell_amount: z.string(), level, full_fill_buy_amount: z.string(), price_x128: z.string(), next_tool: z.string(),
  }),
  quote_limit_order_fill: walletRead,
};

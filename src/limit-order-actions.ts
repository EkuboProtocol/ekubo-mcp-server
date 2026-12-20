import { encodeFunctionData, maxInt128, numberToHex, zeroAddress, type Address, type Hex } from "viem";
import { functionReadCall, readCallsBundle } from "./abi-decode.js";
import { ServiceError } from "./core.js";
import {
  assertLimitOrderChain, LIMIT_ORDER_BOOK, LIMIT_ORDER_MANAGER, LIMIT_ORDER_MANAGER_ABI,
  limitOrderAccount, limitOrderAddress, limitOrderPair, limitTokenId, requireLimitLevel,
} from "./limit-order-common.js";
import { amountAtLimit, levelForMinimum, limitPriceX128, minimumBought, sellForMinimum } from "./limit-order-pricing.js";
import { limitOrderStateReads } from "./limit-order-reads.js";
import { swapDeadline } from "./swap-deadline.js";
import { withJurisdiction } from "./token-restrictions.js";
import { erc20ApprovalTransaction, preparedTransaction, preparedUiAction } from "./ui-actions.js";
import { encodeQuoteCalldata, encodeRoute, YUL_ROUTER_ABI, YUL_ROUTER_ADDRESS } from "./yul-router.js";

type PairInput = { chainId: string; sellToken: string; buyToken: string };
type TicketInput = PairInput & { sellAmount?: string; minBuyAmount?: string; level?: number };
type FillInput = TicketInput & { sellAmount: string; level: number; startLevel: number };
type TakeQuote = {
  specified_token: string;
  calculated_token: string;
  specified_amount: string;
  calculated_amount: string;
};
type Ticket = ReturnType<typeof ticket>;
const MAX_SIZE = (1n << 112n) - 1n;

function amount(value: string, label: string, max: bigint) {
  if (!/^[1-9][0-9]{0,38}$/.test(value) || BigInt(value) > max) {
    throw new ServiceError("invalid_amount", `${label} must be 1 to ${max} base units as a decimal string.`);
  }
  return BigInt(value);
}

function ticketTerms(input: TicketInput, sellToken1: boolean) {
  const size = input.sellAmount === undefined ? undefined : amount(input.sellAmount, "sell_amount", MAX_SIZE);
  const minimum = input.minBuyAmount === undefined ? undefined : amount(input.minBuyAmount, "min_buy_amount", maxInt128);
  const level = input.level === undefined ? undefined : requireLimitLevel(input.level);
  if (size !== undefined && level !== undefined) return { size, level, minimum };
  if (minimum !== undefined && size !== undefined) {
    return { size, level: levelForMinimum(size, minimum, sellToken1), minimum };
  }
  if (minimum !== undefined && level !== undefined) {
    const required = sellForMinimum(minimum, sellToken1, level);
    return { size: amount(required.toString(), "sell_amount", MAX_SIZE), level, minimum };
  }
  throw new ServiceError("incomplete_limit_order", "Provide at least two of sell_amount, min_buy_amount and level.");
}

function ticket(input: TicketInput) {
  assertLimitOrderChain(input.chainId);
  const pair = limitOrderPair(input.sellToken, input.buyToken);
  const { size, level, minimum } = ticketTerms(input, pair.isToken1);
  const proceeds = amountAtLimit(size, pair.isToken1, level);
  if (proceeds <= 0n || proceeds > maxInt128) {
    throw new ServiceError("invalid_proceeds", "Change sell_amount or level so full-order proceeds are positive and fit int128.");
  }
  if (minimum !== undefined && proceeds < minimum) {
    throw new ServiceError("limit_below_minimum", "This level pays less than min_buy_amount. Omit level to derive one or choose a better price.");
  }
  return { chainId: input.chainId, pair, size, level, minimum, proceeds };
}

function describeTicket(t: Ticket) {
  return {
    chain_id: t.chainId,
    sell_token: t.pair.sellToken,
    buy_token: t.pair.buyToken,
    sell_amount: t.size.toString(),
    ...(t.minimum === undefined ? {} : { min_buy_amount: t.minimum.toString() }),
    level: t.level,
  };
}

function ticketDetails(t: Ticket) {
  return {
    book: LIMIT_ORDER_BOOK,
    token0: t.pair.token0,
    token1: t.pair.token1,
    is_token1: t.pair.isToken1,
    side: t.pair.isToken1 ? "bid" : "ask",
    price_x128: limitPriceX128(t.level).toString(),
    full_fill_buy_amount: t.proceeds.toString(),
  };
}

function assets(t: Ticket) {
  return [
    { chainId: t.chainId, token: t.pair.sellToken, side: "sell" as const },
    { chainId: t.chainId, token: t.pair.buyToken, side: "buy" as const },
  ];
}

function crosses(t: Ticket, level: number | null) {
  if (level === null) return false;
  requireLimitLevel(level, "best_opposing_level");
  return t.pair.isToken1 ? level <= t.level : level >= t.level;
}

function ticketNextStep(t: Ticket, best: number | null | undefined) {
  if (best === undefined) return { next_tool: "get_limit_order_book" };
  return crosses(t, best)
    ? { next_tool: "quote_limit_order_fill", start_level: best }
    : { next_tool: "prepare_limit_order", best_opposing_level: best };
}

export function quoteLimitOrder(input: TicketInput & { bestOpposingLevel?: number | null }) {
  const t = ticket(input);
  return withJurisdiction({
    ...describeTicket(t),
    ...ticketDetails(t),
    ...ticketNextStep(t, input.bestOpposingLevel),
    checks: [
      "price_x128 is token1 base units per token0 base unit scaled by 2^128. Use get_token for decimals and display multipliers.",
      "full_fill_buy_amount assumes the whole resting order fills before collection. No fill is guaranteed. Separate collections can round down and move the remainder to the back of its level.",
      "Use the fresh whole book's best opposing level (null if empty). Quote an immediate fill first if the limit crosses.",
    ],
  }, assets(t));
}

function spend(t: Ticket, to: Address, data: Hex, size: bigint) {
  const native = t.pair.sellToken === zeroAddress;
  const approve = (value: bigint) => erc20ApprovalTransaction(t.chainId, t.pair.sellToken, to, value);
  return {
    transaction: preparedTransaction(t.chainId, to, data, native ? size : 0n),
    approvals: native ? [] : [approve(size)],
    postExecutionTransactions: native ? [] : [approve(0n)],
    atomicBatchRequired: !native,
  };
}

function quoteAmounts(t: Ticket, quote: TakeQuote) {
  if (limitOrderAddress(quote.specified_token, "quote_result.specified_token") !== t.pair.sellToken ||
      limitOrderAddress(quote.calculated_token, "quote_result.calculated_token") !== t.pair.buyToken) {
    throw new ServiceError("quote_mismatch", "quote_result tokens differ from sell_token and buy_token. Re-run quote_limit_order_fill.");
  }
  if (quote.specified_amount === "0" && quote.calculated_amount === "0") return { sold: 0n, bought: 0n };
  return {
    sold: amount(quote.specified_amount, "quote_result.specified_amount", t.size),
    bought: amount(quote.calculated_amount, "quote_result.calculated_amount", maxInt128),
  };
}

function checkResting(t: Ticket, best: number | null, quote?: TakeQuote) {
  if (!crosses(t, best)) {
    if (quote !== undefined) throw new ServiceError("unexpected_quote", "Omit quote_result for a non-crossing order.");
    return;
  }
  if (quote === undefined || quoteAmounts(t, quote).sold !== 0n) {
    throw new ServiceError("crossing_order", "Run quote_limit_order_fill from best_opposing_level and prepare_limit_order_fill first. Only rest a crossing order with a fresh zero/zero quote_result.");
  }
}

export function prepareLimitOrder(input: TicketInput & {
  sender: string; bestOpposingLevel: number | null; quoteResult?: TakeQuote;
}) {
  const t = ticket(input);
  const sender = limitOrderAccount(input.sender, "sender");
  checkResting(t, input.bestOpposingLevel, input.quoteResult);
  // SetParameters packs the side above a two's-complement int24 level and a uint112 size.
  const params = numberToHex(
    ((t.pair.isToken1 ? 1n : 0n) << 136n) | ((BigInt(t.level) & 0xffffffn) << 112n) | t.size,
    { size: 32 },
  );
  const data = encodeFunctionData({
    abi: LIMIT_ORDER_MANAGER_ABI, functionName: "mintAndSet", args: [t.pair.token0, t.pair.token1, params],
  });
  return withJurisdiction(preparedUiAction({
    action: "ekubo_limit_order",
    chainId: t.chainId,
    sender,
    request: { ...describeTicket(t), sender, best_opposing_level: input.bestOpposingLevel },
    ...spend(t, LIMIT_ORDER_MANAGER, data, t.size),
    details: {
      ...ticketDetails(t),
      manager: LIMIT_ORDER_MANAGER,
      after_confirmation: "Use the manager's ERC-721 Transfer from zero to sender in the mined receipt for token_id. Verify with get_limit_order. Do not rely on a simulated ID or burn the NFT.",
    },
    onchainValidation: {
      checks: [
        "Check the balance and fresh whole book before signing. The manager posts only, even if prices move. If a fill is available, re-quote first.",
        "Verify the simulated NFT mint to sender, level and exact resting size. Do not resubmit an uncertain placement. Check its receipt and list_limit_orders first.",
      ],
    },
  }), assets(t));
}

function fillRoute(t: Ticket, start: number, execution?: {
  sold: bigint; minimum: bigint; sender: Address; deadline: number;
}) {
  requireLimitLevel(start, "start_level");
  if (!crosses(t, start)) {
    throw new ServiceError("invalid_start_level", "start_level must be a crossing bid (>= level when selling token0) or ask (<= level when selling token1). Refresh get_limit_order_book.");
  }
  return encodeRoute({
    specifiedToken: t.pair.sellToken,
    calculatedToken: t.pair.buyToken,
    specifiedAmount: execution?.sold ?? t.size,
    calculatedAmountThreshold: execution?.minimum ?? 0n,
    recipient: execution?.sender,
    deadline: execution?.deadline,
    hops: [{
      type: "limitOrders", forwardee: LIMIT_ORDER_BOOK, token0: t.pair.token0, token1: t.pair.token1,
      startLevel: start, limitLevel: t.level, allowPartial: execution === undefined,
    }],
  });
}

function fillReads(t: Ticket, start: number) {
  return readCallsBundle({
    chainId: t.chainId,
    calls: [functionReadCall({
      id: "fill", to: YUL_ROUTER_ADDRESS, abi: YUL_ROUTER_ABI, functionName: "quote",
      data: encodeQuoteCalldata(fillRoute(t, start)),
    })],
  });
}

export function quoteLimitOrderFill(input: FillInput) {
  const t = ticket(input);
  return withJurisdiction({
    ...describeTicket(t),
    start_level: input.startLevel,
    book: LIMIT_ORDER_BOOK,
    router: YUL_ROUTER_ADDRESS,
    read_calls: fillReads(t, input.startLevel),
    checks: [
      "Pass read_calls_reference unchanged to wallet_batch_eth_call. For successful result id fill, use decoded specifiedToken, calculatedToken, specifiedAmount and calculatedAmount as quote_result in snake_case.",
      "Pass the same terms and quote_result to prepare_limit_order_fill. For zero/zero only, use prepare_limit_order with start_level as best_opposing_level and that quote_result. Refresh failed reads.",
    ],
  }, assets(t));
}

function fillMinimum(t: Ticket, sold: bigint, bought: bigint) {
  // Never relax a user-specified minimum, including a partial take. Round
  // the proportional requirement up, leaving the remainder at the same level.
  const required = ((t.minimum ?? 0n) * sold + t.size - 1n) / t.size;
  if (bought < required) {
    throw new ServiceError("fill_below_minimum", "This quote_result falls short of the proportional min_buy_amount. Refresh the book and quote again.");
  }
  const floor = minimumBought(sold, bought, t.pair.isToken1, t.level);
  return required > floor ? required : floor;
}

function fillRemainder(t: Ticket, sold: bigint) {
  const left = t.size - sold;
  // The take must deliver ceil(min * sold / size). Keeping the floor here
  // preserves the original total without inventing an extra unit of output.
  const min = ((t.minimum ?? 0n) * left) / t.size;
  return {
    remaining_sell_amount: left.toString(),
    ...(min === 0n ? {} : { remaining_min_buy_amount: min.toString() }),
    after_confirmation: left === 0n
      ? "No remainder. Do not place another order."
      : "Only after confirmation, refresh the book. Use remaining_sell_amount, the same level and remaining_min_buy_amount if present. Re-quote before another step. No remainder was placed.",
  };
}

export function prepareLimitOrderFill(input: FillInput & {
  sender: string; quoteResult: TakeQuote; deadlineMinutes?: number;
}) {
  const t = ticket(input);
  const sender = limitOrderAccount(input.sender, "sender");
  const reads = fillReads(t, input.startLevel);
  const { sold, bought } = quoteAmounts(t, input.quoteResult);
  if (sold === 0n) {
    throw new ServiceError("empty_fill", "Zero/zero quote_result. Use prepare_limit_order with that quote_result and start_level as best_opposing_level.");
  }
  const minimum = fillMinimum(t, sold, bought);
  const deadline = swapDeadline(input.deadlineMinutes);
  const data = fillRoute(t, input.startLevel, { sold, minimum, deadline, sender });
  return withJurisdiction(preparedUiAction({
    action: "ekubo_limit_order_fill",
    chainId: t.chainId,
    sender,
    request: { ...describeTicket(t), sender, start_level: input.startLevel },
    ...spend(t, YUL_ROUTER_ADDRESS, data, sold),
    details: {
      book: LIMIT_ORDER_BOOK,
      router: YUL_ROUTER_ADDRESS,
      recipient: sender,
      sell_amount: sold.toString(),
      quoted_buy_amount: bought.toString(),
      minimum_buy_amount: minimum.toString(),
      deadline,
      ...fillRemainder(t, sold),
    },
    onchainValidation: {
      read_calls: reads,
      checks: ["Re-run the pending quote and verify its tokens and amounts match quote_result. Simulate this exact input to sender. On a change or expiry refresh the book and quote again."],
    },
  }), assets(t));
}

export function prepareLimitOrderExit(input: PairInput & {
  sender: string; tokenId: string; action: "cancel" | "collect";
}) {
  assertLimitOrderChain(input.chainId);
  const sender = limitOrderAccount(input.sender, "sender");
  const pair = limitOrderPair(input.sellToken, input.buyToken);
  const id = limitTokenId(input.tokenId);
  const collect = input.action === "collect";
  const data = encodeFunctionData({
    abi: LIMIT_ORDER_MANAGER_ABI, functionName: input.action,
    args: [id, pair.token0, pair.token1, pair.isToken1, sender],
  });
  return preparedUiAction({
    action: collect ? "ekubo_limit_order_collection" : "ekubo_limit_order_cancel",
    chainId: input.chainId,
    sender,
    request: {
      chain_id: input.chainId, sender, token_id: id.toString(),
      sell_token: pair.sellToken, buy_token: pair.buyToken,
    },
    transaction: preparedTransaction(input.chainId, LIMIT_ORDER_MANAGER, data, 0n),
    details: {
      manager: LIMIT_ORDER_MANAGER, recipient: sender, is_token1: pair.isToken1,
      effect: collect
        ? "Collect proceeds. The unfilled amount moves to the back of its level, losing queue priority."
        : "Withdraw all proceeds and refund the unfilled amount on this side. Other orders on this NFT are unchanged.",
    },
    onchainValidation: {
      read_calls: limitOrderStateReads(input.chainId, id, pair),
      checks: [
        "Require ownerOf (owner) to match sender and getOrderInfo (info) for this pair and side. Refresh get_limit_order if either read fails.",
        collect
          ? "Require positive proceeds. Simulate payment to sender and check the remaining size."
          : "Require positive unfilled size or proceeds. Verify both payouts to sender in simulation. Never burn the NFT.",
      ],
    },
  });
}

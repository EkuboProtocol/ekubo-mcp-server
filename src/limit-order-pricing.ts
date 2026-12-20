import { toSqrtRatio } from "@ekubo/sdk";
import { ServiceError } from "./core.js";
import { requireLimitLevel } from "./limit-order-common.js";
import { MAX_LIMIT_ORDER_LEVEL, MIN_LIMIT_ORDER_LEVEL } from "./yul-router.js";

const TICKS_PER_LEVEL = 100;

/** Match levels.sol, including the compact EVM sqrt ratio's loss of precision. */
export function limitPriceX128(level: number): bigint {
  requireLimitLevel(level);
  const sqrtRatio = toSqrtRatio(level * TICKS_PER_LEVEL, "evm");
  return (sqrtRatio * sqrtRatio) >> 128n;
}

// LimitOrders._set negates the level before rounding for token1 sales. Taking
// the reciprocal of an already rounded Q128.128 price can overstate proceeds.
function makerPriceX128(isToken1: boolean, level: number): bigint {
  return limitPriceX128(isToken1 ? -level : level);
}

export function amountAtLimit(amount: bigint, isToken1: boolean, level: number): bigint {
  if (amount < 0n) throw new ServiceError("invalid_amount", "sell_amount must be nonnegative.");
  return (amount * makerPriceX128(isToken1, level)) >> 128n;
}

function ceilRatioX128(numerator: bigint, denominator: bigint): bigint {
  return ((numerator << 128n) + denominator - 1n) / denominator;
}

/** Smallest raw sale whose rounded maker proceeds cover buyAmount. */
export function sellForMinimum(buyAmount: bigint, isToken1: boolean, level: number): bigint {
  if (buyAmount < 0n) throw new ServiceError("invalid_amount", "min_buy_amount must be nonnegative.");
  return ceilRatioX128(buyAmount, makerPriceX128(isToken1, level));
}

/** Find the least demanding book level that still meets the raw minimum. */
export function levelForMinimum(sellAmount: bigint, buyAmount: bigint, isToken1: boolean): number {
  if (sellAmount <= 0n) throw new ServiceError("invalid_amount", "sell_amount must be positive.");
  if (buyAmount <= 0n) throw new ServiceError("invalid_amount", "min_buy_amount must be positive.");

  const target = ceilRatioX128(buyAmount, sellAmount);
  let low = MIN_LIMIT_ORDER_LEVEL;
  let high = MAX_LIMIT_ORDER_LEVEL;
  if (target > limitPriceX128(high)) {
    throw new ServiceError(
      "unattainable_limit_price",
      "No level meets min_buy_amount for this sell_amount. Reduce min_buy_amount or increase sell_amount.",
    );
  }

  // Search in buy per sell units, including plateaus of equal rounded prices.
  while (low < high) {
    const middle = low + ((high - low) >> 1);
    if (limitPriceX128(middle) < target) low = middle + 1;
    else high = middle;
  }
  return isToken1 ? 0 - low : low;
}

/** Give an immediate fill one level of rounding room, capped by the quote. */
export function minimumBought(sold: bigint, bought: bigint, isToken1: boolean, level: number): bigint {
  requireLimitLevel(level);
  if (bought <= 0n) return 0n;
  const worseLevel = isToken1
    ? Math.min(MAX_LIMIT_ORDER_LEVEL, level + 1)
    : Math.max(MIN_LIMIT_ORDER_LEVEL, level - 1);
  const atLimit = amountAtLimit(sold, isToken1, worseLevel);
  if (atLimit < 1n) return 1n;
  return atLimit < bought ? atLimit : bought;
}

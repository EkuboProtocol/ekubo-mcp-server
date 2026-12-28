import {
  amount0Delta,
  amount1Delta,
  liquidityToAmountBase,
  liquidityToAmountQuote,
  maxLiquidityForTokenAmounts,
  nextSqrtRatioFromAmount0,
  nextSqrtRatioFromAmount1,
  toSqrtRatio,
} from "@ekubo/sdk";
import { integerSqrt } from "./liquidity.js";

/** Square roots of token1-per-token0 base-unit prices, in Q128. */
export interface RangePrices {
  sqrtPrice: bigint;
  sqrtPriceLower: bigint;
  sqrtPriceUpper: bigint;
}

export interface PairAmounts {
  amount0: bigint;
  amount1: bigint;
}

/** Token1 per token0 in base units, as an exact fraction. */
export interface PriceFraction {
  numerator: bigint;
  denominator: bigint;
}

export interface RatioSwap {
  sellToken0: boolean;
  amount: bigint;
}

const Q128 = 1n << 128n;
const Q256 = 1n << 256n;
const BPS = 10_000n;

const clamp = (value: bigint, low: bigint, high: bigint) =>
  value < low ? low : value > high ? high : value;

const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

export function poolPrice(sqrtPrice: bigint): PriceFraction {
  return { numerator: sqrtPrice * sqrtPrice, denominator: Q256 };
}

export function liquidityFor(amounts: PairAmounts, range: RangePrices): bigint {
  return maxLiquidityForTokenAmounts({
    ...range,
    amountBase: amounts.amount0,
    amountQuote: amounts.amount1,
  });
}

/** The amounts one unit of liquidity takes at the range's price, in Q256. */
function amountsPerLiquidity(range: RangePrices) {
  const { sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const price = clamp(range.sqrtPrice, lower, upper);
  return {
    amount0: ((upper - price) * Q128 * Q256) / (price * upper),
    amount1: ((price - lower) * Q256) / Q128,
  };
}

/**
 * The swap that brings the amounts to the ratio the range takes at its price,
 * or null when they already fit. `executionPrice` is what the swap is taken to
 * execute at; pass its guaranteed price to size the deposit on what is certain
 * to arrive. Rearranged from the interface's `planZapSwap`
 * (`src/util/common/zap.ts`), in exact integers.
 *
 * A swap of less than 0.1% of its side is not worth its cost, unless nothing
 * could be deposited without it.
 */
export function planRatioSwap(
  amounts: PairAmounts,
  range: RangePrices,
  executionPrice: PriceFraction = poolPrice(range.sqrtPrice),
): RatioSwap | null {
  const taken = amountsPerLiquidity(range);
  const { numerator, denominator } = executionPrice;
  // Positive when there is more token0 than the range takes.
  const excess =
    amounts.amount0 * taken.amount1 - amounts.amount1 * taken.amount0;
  if (excess === 0n) return null;
  const sellToken0 = excess > 0n;
  const perPrice = taken.amount1 * denominator + taken.amount0 * numerator;
  const wanted = sellToken0
    ? (excess * denominator) / perPrice
    : (-excess * numerator) / perPrice;
  const available = sellToken0 ? amounts.amount0 : amounts.amount1;
  const amount = wanted > available ? available : wanted;
  if (amount === 0n) return null;
  if (amount * 1_000n < available && liquidityFor(amounts, range) > 0n) {
    return null;
  }
  return { sellToken0, amount };
}

/**
 * The size at which a swap brings the amounts to the ratio the range takes at
 * the price that same swap leaves behind. `sqrtPriceAfter` says what that is
 * for a given size. A bigger swap moves the pool towards needing less of what
 * it buys, so there is one such size, found by bisection up to `first`.
 */
export function settleRatioSwap(
  amounts: PairAmounts,
  range: RangePrices,
  executionPrice: PriceFraction,
  first: RatioSwap,
  sqrtPriceAfter: (amount: bigint) => bigint,
): RatioSwap | null {
  const wantedAfter = (amount: bigint) => {
    const next = planRatioSwap(
      amounts,
      { ...range, sqrtPrice: sqrtPriceAfter(amount) },
      executionPrice,
    );
    return next?.sellToken0 === first.sellToken0 ? next.amount : 0n;
  };
  if (wantedAfter(first.amount) >= first.amount) {
    return { ...first, amount: wantedAfter(first.amount) };
  }
  let low = 0n;
  let high = first.amount;
  while ((high - low) * 10_000n > high) {
    const middle = (low + high) / 2n;
    if (wantedAfter(middle) >= middle) low = middle;
    else high = middle;
  }
  return high === 0n ? null : { ...first, amount: high };
}

export function amountsAfterSwap(
  amounts: PairAmounts,
  swap: { sellToken0: boolean; sold: bigint; bought: bigint } | null,
): PairAmounts {
  if (swap === null) return amounts;
  return swap.sellToken0
    ? {
        amount0: amounts.amount0 - swap.sold,
        amount1: amounts.amount1 + swap.bought,
      }
    : {
        amount0: amounts.amount0 + swap.bought,
        amount1: amounts.amount1 - swap.sold,
      };
}

export function swapPrice(swap: {
  sellToken0: boolean;
  sold: bigint;
  bought: bigint;
}): PriceFraction {
  return swap.sellToken0
    ? { numerator: swap.bought, denominator: swap.sold }
    : { numerator: swap.sold, denominator: swap.bought };
}

/** How far a is above b, in basis points to two decimals. */
export function priceDifferenceBps(a: PriceFraction, b: PriceFraction): number {
  const left = a.numerator * b.denominator;
  const right = b.numerator * a.denominator;
  return Number(((left - right) * 1_000_000n) / right) / 100;
}

export interface PoolSnapshot {
  sqrtPrice: bigint;
  tick: number;
  liquidity: bigint;
  /** Initialized ticks with their net liquidity, in ascending order. */
  ticks: { tick: number; delta: bigint }[];
}

export interface PoolInput {
  isToken1: boolean;
  /** Input reaching the pool's curve, after fees. */
  amount: bigint;
}

/**
 * The pool's square-root price after these exact inputs, walking its indexed
 * ticks. Null when the known liquidity cannot absorb them.
 */
export function sqrtPriceAfterInputs(
  pool: PoolSnapshot,
  inputs: readonly PoolInput[],
): bigint | null {
  const state = { ...pool };
  for (const input of inputs) {
    if (!applyInput(state, input)) return null;
  }
  return state.sqrtPrice;
}

function nextTick({ ticks, tick: current }: PoolSnapshot, isUpward: boolean) {
  return isUpward
    ? ticks.find(({ tick }) => tick > current)
    : ticks.filter(({ tick }) => tick <= current).at(-1);
}

function applyInput(pool: PoolSnapshot, input: PoolInput): boolean {
  let remaining = input.amount;
  while (remaining > 0n) {
    const next = nextTick(pool, input.isToken1);
    if (next === undefined) return false;
    const limit = toSqrtRatio(next.tick, "evm");
    const capacity = input.isToken1
      ? amount1Delta(pool.sqrtPrice, limit, pool.liquidity, true)
      : amount0Delta(limit, pool.sqrtPrice, pool.liquidity, true);
    if (remaining < capacity) {
      const move = input.isToken1
        ? nextSqrtRatioFromAmount1
        : nextSqrtRatioFromAmount0;
      const reached = move(pool.sqrtPrice, pool.liquidity, remaining);
      if (reached === null) return false;
      pool.sqrtPrice = reached;
      return true;
    }
    remaining -= capacity;
    pool.sqrtPrice = limit;
    pool.tick = input.isToken1 ? next.tick : next.tick - 1;
    pool.liquidity += input.isToken1 ? next.delta : -next.delta;
    if (pool.liquidity < 0n) return false;
  }
  return true;
}

export interface DepositTerms {
  maximum: PairAmounts;
  expected: PairAmounts;
  expectedLiquidity: bigint;
  minimumLiquidity: bigint;
  /**
   * How far the pool price can be from the expected one with the deposit still
   * going through. Null on a side where every further price is past the
   * range's edge and so gives the same position as the edge does.
   */
  acceptedMoveBps: { down: number | null; up: number | null };
  /**
   * The largest part of the deposit's value a third party could take by moving
   * the pool's price before it and back after.
   */
  worstCaseLossBps: number;
}

/**
 * The deposit of these amounts at the range's price, bounded by a price
 * tolerance. Null when the amounts are too small to give any liquidity.
 */
export function depositTerms(
  available: PairAmounts,
  range: RangePrices,
  toleranceBps: number,
): DepositTerms | null {
  const maximum = trimToRatio(available, range);
  const expectedLiquidity = liquidityFor(maximum, range);
  const minimumLiquidity = liquidityFloor(maximum, range, toleranceBps);
  if (minimumLiquidity <= 0n || expectedLiquidity < minimumLiquidity) {
    return null;
  }
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const within = clamp(sqrtPrice, lower, upper);
  // The prices at which one side's maximum just covers the liquidity floor.
  const lowest =
    (upper * minimumLiquidity * Q128) /
    (minimumLiquidity * Q128 + maximum.amount0 * upper);
  const highest = lower + (maximum.amount1 * Q128) / minimumLiquidity;
  const moveBps = (edge: bigint) =>
    priceDifferenceBps(poolPrice(edge), poolPrice(sqrtPrice));
  return {
    maximum,
    expected: {
      amount0: liquidityToAmountBase({
        sqrtPriceLower: within,
        sqrtPriceUpper: upper,
        liquidity: expectedLiquidity,
      }),
      amount1: liquidityToAmountQuote({
        sqrtPriceLower: lower,
        sqrtPriceUpper: within,
        liquidity: expectedLiquidity,
      }),
    },
    expectedLiquidity,
    minimumLiquidity,
    acceptedMoveBps: {
      down: lowest <= lower ? null : moveBps(lowest),
      up: highest >= upper ? null : moveBps(highest),
    },
    worstCaseLossBps: Math.max(
      lossBps(maximum, range, clamp(lowest, lower, upper)),
      lossBps(maximum, range, clamp(highest, lower, upper)),
    ),
  };
}

/** Drops the part of one side the range cannot take at its price. */
function trimToRatio(available: PairAmounts, range: RangePrices): PairAmounts {
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  if (sqrtPrice <= lower) return { amount0: available.amount0, amount1: 0n };
  if (sqrtPrice >= upper) return { amount0: 0n, amount1: available.amount1 };
  const liquidity = liquidityFor(available, range);
  return {
    amount0: smaller(
      available.amount0,
      amount0Delta(sqrtPrice, upper, liquidity, true),
    ),
    amount1: smaller(
      available.amount1,
      amount1Delta(lower, sqrtPrice, liquidity, true),
    ),
  };
}

/**
 * The least liquidity that keeps the pool's price within the tolerance.
 *
 * The contract only checks liquidity, so a tolerance has to be expressed as the
 * liquidity these amounts give at its edges. Taking the larger of the two
 * makes both edges binding. An edge past the end of the range binds nothing:
 * every price beyond it gives the position the range's end gives.
 */
function liquidityFloor(
  maximum: PairAmounts,
  range: RangePrices,
  toleranceBps: number,
): bigint {
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const at = (price: bigint) =>
    liquidityFor(maximum, { ...range, sqrtPrice: price });
  if (sqrtPrice <= lower || sqrtPrice >= upper) return at(sqrtPrice);
  const factor = BPS + BigInt(toleranceBps);
  const squared = sqrtPrice * sqrtPrice;
  const low = integerSqrt((squared * BPS) / factor);
  const high = integerSqrt((squared * factor) / BPS);
  const floors = [
    ...(low > lower ? [at(low)] : []),
    ...(high < upper ? [at(high)] : []),
  ];
  if (floors.length === 0) return smaller(at(low), at(high));
  return floors.reduce((a, b) => (a > b ? a : b));
}

/**
 * What is lost by depositing at `depositPrice` and having the price return.
 *
 * Holding L from lower to upper, L * (s' - s)^2 / s' is the difference in
 * token1 between what the deposit puts in at s' and what it is worth at s.
 */
function lossBps(
  maximum: PairAmounts,
  range: RangePrices,
  depositPrice: bigint,
): number {
  const price = clamp(
    range.sqrtPrice,
    range.sqrtPriceLower,
    range.sqrtPriceUpper,
  );
  const liquidity = liquidityFor(maximum, { ...range, sqrtPrice: depositPrice });
  const value =
    (maximum.amount0 * price * price) / Q256 + maximum.amount1;
  if (value === 0n) return 0;
  const loss =
    (liquidity * (depositPrice - price) ** 2n) / (depositPrice * Q128);
  return Number((loss * 1_000_000n) / value) / 100;
}

import { EVM_MAX_TICK, EVM_MIN_TICK, toSqrtRatio } from "@ekubo/sdk";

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

const Q64 = 1n << 64n;
export const Q128 = 1n << 128n;
export const Q256 = 1n << 256n;
export const BPS = 10_000n;

export const clamp = (value: bigint, low: bigint, high: bigint) =>
  value < low ? low : value > high ? high : value;

export const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

export function integerSqrt(value: bigint) {
  if (value < 0n) throw new Error("square root input must be nonnegative");
  if (value < 2n) return value;
  let left = 1n;
  let right = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  while (left < right) {
    const midpoint = (left + right + 1n) >> 1n;
    if (midpoint <= value / midpoint) left = midpoint;
    else right = midpoint - 1n;
  }
  return left;
}

export function poolPrice(sqrtPrice: bigint): PriceFraction {
  return { numerator: sqrtPrice * sqrtPrice, denominator: Q256 };
}

/** The contract's `maxLiquidityForToken0`, with its rounding. */
export const liquidityOfToken0 = (
  amount0: bigint,
  lower: bigint,
  upper: bigint,
) => (amount0 * ((lower * upper) / Q128)) / (upper - lower);

/**
 * The liquidity `Positions` computes for these maxima, to the last unit. A
 * deposit's floor can equal it, so one unit more reverts at an unchanged price.
 * The SDK's `maxLiquidityForTokenAmounts` rounds token0's side later than the
 * contract's `maxLiquidityForToken0` and can be a unit above it.
 */
export function liquidityFor(amounts: PairAmounts, range: RangePrices): bigint {
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const for0 = (from: bigint) => liquidityOfToken0(amounts.amount0, from, upper);
  const for1 = (to: bigint) => (amounts.amount1 * Q128) / (to - lower);
  if (sqrtPrice <= lower) return for0(lower);
  if (sqrtPrice >= upper) return for1(upper);
  return smaller(for0(sqrtPrice), for1(sqrtPrice));
}

const dividedUp = (value: bigint, by: bigint) => (value + by - 1n) / by;

/**
 * Core's `amount0Delta` and `amount1Delta`, rounded up. The SDK's `amount0Delta`
 * can miss the last rounding and be a unit short, and both throw past
 * uint128.
 */
export const amount0For = (liquidity: bigint, lower: bigint, upper: bigint) =>
  dividedUp(dividedUp(liquidity * Q128 * (upper - lower), upper), lower);
export const amount1For = (liquidity: bigint, lower: bigint, upper: bigint) =>
  dividedUp(liquidity * (upper - lower), Q128);

/** The amounts one unit of liquidity takes at the range's price, in Q256. */
export function amountsPerLiquidity(range: RangePrices) {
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
 * A swap is not worth its cost when less than 0.1% of the value would be left
 * over without it.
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
  if (amount === 0n || isNearlyAllUsed(amounts, range)) return null;
  return { sellToken0, amount };
}

/** Whether the range takes all but 0.1% of the value as the amounts are. */
function isNearlyAllUsed(amounts: PairAmounts, range: RangePrices): boolean {
  const { numerator, denominator } = poolPrice(range.sqrtPrice);
  const valueOf = ({ amount0, amount1 }: PairAmounts) =>
    amount0 * numerator + amount1 * denominator;
  const liquidity = liquidityFor(amounts, range);
  const taken = amountsPerLiquidity(range);
  const used = {
    amount0: liquidity * taken.amount0,
    amount1: liquidity * taken.amount1,
  };
  const total = valueOf(amounts) * Q256;
  return (total - valueOf(used)) * 1_000n < total;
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
  while (high - low > 1n && (high - low) * 10_000n > high) {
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
  /** Out of 2^64. */
  fee: bigint;
  /** Null for a pool whose ticks are not in Core's bitmap. */
  tickSpacing: number | null;
}

export interface PoolInput {
  isToken1: boolean;
  /** What Core's swap is given, with the pool's own fee still in it. */
  amount: bigint;
  /** How many words of the tick bitmap Core may search past the first. */
  skipAhead: number;
}

/**
 * The pool's square-root price after these exact inputs, taking the steps of
 * Core's swap. They matter to the last unit: where there is a gap in the
 * liquidity, one unit decides whether the price crosses it. Null when the known
 * liquidity cannot absorb the inputs.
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

interface Stop {
  tick: number;
  /** What Core adds to the liquidity in use when the price rises past it. */
  delta: bigint;
}

/** Core's `TICK_BITMAP_STORAGE_OFFSET`, less its whole words. */
const BITMAP_OFFSET = 89_421_695 % 256;

/** Where Core's bitmap search gives up when it finds no initialized tick. */
function searchEnd(
  from: number,
  spacing: number,
  skipAhead: number,
  isUpward: boolean,
): number {
  const index = Math.floor(from / spacing) + BITMAP_OFFSET + (isUpward ? 1 : 0);
  const word = Math.floor(index / 256) + (isUpward ? skipAhead : -skipAhead);
  const end = (word * 256 + (isUpward ? 255 : 0) - BITMAP_OFFSET) * spacing;
  return Math.max(EVM_MIN_TICK, Math.min(EVM_MAX_TICK, end));
}

/** The next tick Core stops at. Undefined when no liquidity is left that way. */
function nextStop(
  { ticks, tick: from, liquidity, tickSpacing }: PoolSnapshot,
  { isToken1: isUpward, skipAhead }: PoolInput,
): Stop | undefined {
  const next = isUpward
    ? ticks.find(({ tick }) => tick > from)
    : ticks.filter(({ tick }) => tick <= from).at(-1);
  // Without liquidity a stop on the way changes nothing.
  if (next === undefined || tickSpacing === null || liquidity === 0n) return next;
  const end = searchEnd(from, tickSpacing, skipAhead, isUpward);
  const isFound = isUpward ? next.tick <= end : next.tick >= end;
  return isFound ? next : { tick: end, delta: 0n };
}

/** Core's `toSqrtRatio` and back: the price as its compact format holds it. */
function compact(price: bigint, isUp: boolean): bigint | null {
  for (const [bits, dropped] of [[96n, 2n], [128n, 34n], [160n, 66n], [192n, 98n]] as const) {
    const rounded = price + (isUp ? (1n << dropped) - 1n : 0n);
    if (rounded < 1n << bits) return (rounded >> dropped) << dropped;
  }
  return null;
}

/**
 * Core's `nextSqrtRatioFromAmount0` and `nextSqrtRatioFromAmount1` for an
 * input. The SDK keeps a fraction of token0's denominator that Core drops, which
 * is worth many basis points where the pool holds few units of token0.
 */
function priceAfterInput(
  { sqrtPrice, liquidity }: PoolSnapshot,
  isToken1: boolean,
  amount: bigint,
): bigint | null {
  if (amount === 0n) return sqrtPrice;
  const scaled = liquidity * Q128;
  return isToken1
    ? compact(sqrtPrice + (amount * Q128) / liquidity, false)
    : compact(dividedUp(scaled, scaled / sqrtPrice + amount), true);
}

/** Core's `sqrtRatioToTick`: the last tick whose price is not above this one. */
function tickAt(price: bigint): number {
  // The double is good to far less than a tick, so this is at most one off.
  let tick = Math.floor(
    (2 * Math.log(Number(price) / Number(Q128))) / Math.log1p(1e-6),
  );
  if (toSqrtRatio(tick, "evm") > price) tick -= 1;
  else if (tick < EVM_MAX_TICK && toSqrtRatio(tick + 1, "evm") <= price) tick += 1;
  return tick;
}

/**
 * Swaps up to the limit. What is left of the amount, or null when the price
 * stops short of the limit.
 */
function swapUpTo(
  pool: PoolSnapshot,
  isToken1: boolean,
  amount: bigint,
  limit: bigint,
): bigint | null {
  if (pool.liquidity === 0n) return amount;
  const taken = amount - dividedUp(amount * pool.fee, Q64);
  const reached = priceAfterInput(pool, isToken1, taken);
  if (reached === limit) return 0n;
  if (reached !== null && reached < limit === isToken1) {
    // Core keeps the tick of a price that did not move. The next input's search
    // of the bitmap starts from it.
    if (reached !== pool.sqrtPrice) pool.tick = tickAt(reached);
    pool.sqrtPrice = reached;
    return null;
  }
  const needed = isToken1
    ? amount1For(pool.liquidity, pool.sqrtPrice, limit)
    : amount0For(pool.liquidity, limit, pool.sqrtPrice);
  return amount - dividedUp(needed * Q64, Q64 - pool.fee);
}

/** More stops than this cost Core more gas than any quoted route. */
const MAX_STOPS = 1_000;

function applyInput(pool: PoolSnapshot, input: PoolInput): boolean {
  const { isToken1 } = input;
  let remaining = input.amount;
  for (let stops = 0; stops < MAX_STOPS && remaining > 0n; stops++) {
    const next = nextStop(pool, input);
    if (next === undefined) return false;
    const limit = toSqrtRatio(next.tick, "evm");
    const left = swapUpTo(pool, isToken1, remaining, limit);
    if (left === null) return true;
    remaining = left;
    pool.sqrtPrice = limit;
    pool.tick = isToken1 ? next.tick : next.tick - 1;
    pool.liquidity += isToken1 ? next.delta : -next.delta;
    if (pool.liquidity < 0n) return false;
  }
  return remaining <= 0n;
}

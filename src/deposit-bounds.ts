import {
  EVM_MAX_SQRT_RATIO,
  EVM_MIN_SQRT_RATIO,
  fixedSqrtRatioToFloat,
  floatSqrtRatioToFixed,
} from "@ekubo/sdk";
import { type Address, encodeFunctionData, type Hex } from "viem";
import {
  amount0For,
  amount1For,
  amountsPerLiquidity,
  BPS,
  clamp,
  integerSqrt,
  liquidityFor,
  liquidityOfToken0,
  type PairAmounts,
  poolPrice,
  priceDifferenceBps,
  Q128,
  Q256,
  type RangePrices,
  smaller,
} from "./any-ratio-math.js";
import { canUseYulRouter } from "./contracts.js";
import type { PreparedTransaction } from "./execution-plan.js";
import { decodePoolConfig } from "./pools.js";
import {
  encodeRoute,
  YUL_ROUTER_ABI,
  YUL_ROUTER_ADDRESS,
} from "./yul-router.js";

type PoolKey = { token0: Address; token1: Address; config: Hex };

/**
 * How a swap reaches pools with each extension. An extension that is not
 * listed may refuse unsigned swaps (the ones that need a signature per swap
 * do), and a price check that always reverts would block every deposit.
 */
const CHECKABLE_EXTENSIONS = new Map<string, "core" | "forwarded">([
  ["0x0000000000000000000000000000000000000000", "core"],
  ["0xd47f1b1edcfeabb08f6ebd8fc337c27e636c75ba", "core"], // TWAMM
  ["0xd4f1060cb9c1a13e1d2d20379b8aa2cf7541ed9b", "core"], // first TWAMM
  ["0x517e506700271aea091b02f42756f5e174af5230", "core"], // Oracle
  ["0xd4b54d0ca6979da05f25895e6e269e678ba00f9e", "core"], // BoostedFees
  ["0x948b9c2c99718034954110cb61a6e08e107745f9", "core"], // BoostedFees
  ["0x5555ff9ff2757500bf4ee020dcfd0210cffa41be", "forwarded"], // MEVCapture
]);

export const PRICE_CHECK_ERRORS_ABI = [
  { type: "error", name: "SqrtRatioLimitWrongDirection", inputs: [] },
] as const;

function priceCheckHopType(chainId: string, config: Hex) {
  if (!canUseYulRouter(chainId)) return undefined;
  return CHECKABLE_EXTENSIONS.get(
    decodePoolConfig(config).extension.toLowerCase(),
  );
}

/** Whether a plan can check this pool's price on chain. */
export function canCheckPoolPrice(chainId: string, config: Hex): boolean {
  return priceCheckHopType(chainId, config) !== undefined;
}

export interface DepositBounds {
  maximum: PairAmounts;
  expected: PairAmounts;
  expectedLiquidity: bigint;
  minimumLiquidity: bigint;
  /**
   * The pool prices the plan checks for on chain, as Q128 square roots. Null
   * when only the liquidity floor protects the deposit.
   */
  checkedPrices: { low: bigint; high: bigint } | null;
  /**
   * How far the pool price can be from the expected one with the deposit still
   * going through. Null on a side with no limit, where every further price
   * gives the same position as the range's edge does.
   */
  acceptedMoveBps: { down: number | null; up: number | null };
  /**
   * The largest part of the deposit's value a third party could take by moving
   * the pool's price before it and back after.
   */
  worstCaseLossBps: number;
}

/**
 * The bounds of every LP deposit this server prepares.
 *
 * `Positions` checks nothing but liquidity. For given maxima that peaks at the
 * price they fit, so a floor low enough for one edge of the tolerance can be
 * met far past the other. So the tolerance is enforced by checking the pool's
 * price in the same atomic plan (see `priceCheckTransactions`), and the floor
 * is only the least liquidity any price within the tolerance gives.
 *
 * Without a price check, the maxima are trimmed to the expected price's ratio
 * and the floor is the larger of the two edges' liquidities. That never
 * accepts more than the tolerance either, but it accepts less on one side, and
 * very little of it near the end of a range.
 *
 * Null when the amounts are too small to give any liquidity, or more than Core
 * can hold.
 */
export function depositBounds(input: {
  maximum: PairAmounts;
  range: RangePrices;
  toleranceBps: number;
  checksPrice: boolean;
}): DepositBounds | null {
  const { range, checksPrice } = input;
  if (!isRepresentable(input.maximum, range)) return null;
  const edges = toleranceEdges(range.sqrtPrice, input.toleranceBps);
  const maximum = checksPrice
    ? input.maximum
    : trimToRatio(input.maximum, range);
  const expectedLiquidity = liquidityFor(maximum, range);
  const minimumLiquidity = checksPrice
    ? looseFloor(maximum, range, edges)
    : strictFloor(maximum, range, edges);
  if (minimumLiquidity <= 0n || expectedLiquidity < minimumLiquidity) {
    return null;
  }
  const accepted = acceptedPrices(
    maximum,
    range,
    minimumLiquidity,
    checksPrice ? edges : null,
  );
  const moveBps = (edge: bigint | null) =>
    edge === null
      ? null
      : priceDifferenceBps(poolPrice(edge), poolPrice(range.sqrtPrice));
  const { sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  return {
    maximum,
    expected: amountsFor(expectedLiquidity, maximum, range),
    expectedLiquidity,
    minimumLiquidity,
    checkedPrices: checksPrice ? edges : null,
    acceptedMoveBps: { down: moveBps(accepted.low), up: moveBps(accepted.high) },
    worstCaseLossBps: Math.max(
      lossBps(range, accepted.low ?? lower),
      lossBps(range, accepted.high ?? upper),
    ),
  };
}

/** What Core counts a change in liquidity, or in either token, with. */
const MAX_DELTA = (1n << 127n) - 1n;

function isRepresentable(maximum: PairAmounts, range: RangePrices): boolean {
  return [
    maximum.amount0,
    maximum.amount1,
    liquidityFor(maximum, range),
  ].every((value) => value <= MAX_DELTA);
}

/** P/(1+t) and P*(1+t) as the square roots Core can hold. */
function toleranceEdges(sqrtPrice: bigint, toleranceBps: number) {
  const factor = BPS + BigInt(toleranceBps);
  const squared = sqrtPrice * sqrtPrice;
  const representable = (value: bigint) =>
    floatSqrtRatioToFixed(
      fixedSqrtRatioToFloat(
        clamp(value, EVM_MIN_SQRT_RATIO, EVM_MAX_SQRT_RATIO),
      ),
    );
  return {
    low: representable(integerSqrt((squared * BPS) / factor)),
    high: representable(integerSqrt((squared * factor) / BPS)),
  };
}

/**
 * The least liquidity at either edge. An edge whose price these amounts cannot
 * fund at all is left out, so that the floor refuses it instead of accepting
 * an empty position.
 */
function looseFloor(
  maximum: PairAmounts,
  range: RangePrices,
  { low, high }: { low: bigint; high: bigint },
): bigint {
  return [range.sqrtPrice, low, high]
    .map((sqrtPrice) => liquidityFor(maximum, { ...range, sqrtPrice }))
    .filter((liquidity) => liquidity > 0n)
    .reduce((a, b) => (a === 0n ? b : smaller(a, b)), 0n);
}

/**
 * The larger liquidity of the two edges, which makes both binding. An edge past
 * the end of the range binds nothing: every price beyond it gives the position
 * the range's end gives.
 *
 * One unit is added because the contract rounds liquidity down: with few units,
 * prices far past an edge still give what the edge does. Amounts too small to
 * tell the tolerance apart from the expected price are refused by that.
 */
function strictFloor(
  maximum: PairAmounts,
  range: RangePrices,
  { low, high }: { low: bigint; high: bigint },
): bigint {
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const at = (price: bigint) =>
    liquidityFor(maximum, { ...range, sqrtPrice: price });
  if (sqrtPrice <= lower || sqrtPrice >= upper) return at(sqrtPrice);
  const floors = [
    ...(low > lower ? [at(low)] : []),
    ...(high < upper ? [at(high)] : []),
  ];
  if (floors.length === 0) return smaller(at(low), at(high));
  return floors.reduce((a, b) => (a > b ? a : b)) + 1n;
}

/**
 * The lowest price in the range at which token0's maximum gives the liquidity.
 * Searched, as the contract's rounding on the way has no simple inverse and
 * matters where prices are a few units.
 */
function lowestFunding(
  { amount0 }: PairAmounts,
  { sqrtPriceLower: lower, sqrtPriceUpper: upper }: RangePrices,
  liquidity: bigint,
): bigint {
  let [low, high] = [lower, upper];
  while (low < high) {
    const middle = (low + high) / 2n;
    if (liquidityOfToken0(amount0, middle, upper) >= liquidity) high = middle;
    else low = middle + 1n;
  }
  return low;
}

/** The prices the liquidity floor and the price check both accept. */
function acceptedPrices(
  maximum: PairAmounts,
  range: RangePrices,
  minimumLiquidity: bigint,
  checked: { low: bigint; high: bigint } | null,
): { low: bigint | null; high: bigint | null } {
  const { sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  // The prices at which one side's maximum just covers the liquidity floor.
  const lowest = lowestFunding(maximum, range, minimumLiquidity);
  const highest = lower + (maximum.amount1 * Q128) / minimumLiquidity;
  const low = lowest <= lower ? null : lowest;
  const high = highest >= upper ? null : highest;
  if (checked === null) return { low, high };
  return {
    low: low !== null && low > checked.low ? low : checked.low,
    high: high === null ? checked.high : smaller(high, checked.high),
  };
}

/** What Core takes for this liquidity. It rounds up, but never past the maxima. */
function amountsFor(
  liquidity: bigint,
  maximum: PairAmounts,
  range: RangePrices,
): PairAmounts {
  const { sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  const within = clamp(range.sqrtPrice, lower, upper);
  return {
    amount0: smaller(
      maximum.amount0,
      amount0For(liquidity, within, upper),
    ),
    amount1: smaller(
      maximum.amount1,
      amount1For(liquidity, lower, within),
    ),
  };
}

/**
 * Drops the token a range does not use at its price, also exactly at its edge.
 * If it were sent, the deposit could go through once the price is in the range.
 */
export function withoutUnusedToken(
  available: PairAmounts,
  { sqrtPrice, sqrtPriceLower, sqrtPriceUpper }: RangePrices,
): PairAmounts {
  return {
    amount0: sqrtPrice >= sqrtPriceUpper ? 0n : available.amount0,
    amount1: sqrtPrice <= sqrtPriceLower ? 0n : available.amount1,
  };
}

/** Drops the part of one side the range cannot take at its price. */
export function trimToRatio(
  available: PairAmounts,
  range: RangePrices,
): PairAmounts {
  const { sqrtPrice, sqrtPriceLower: lower, sqrtPriceUpper: upper } = range;
  if (sqrtPrice <= lower || sqrtPrice >= upper) {
    return withoutUnusedToken(available, range);
  }
  const liquidity = liquidityFor(available, range);
  return {
    amount0: smaller(
      available.amount0,
      amount0For(liquidity, sqrtPrice, upper),
    ),
    amount1: smaller(
      available.amount1,
      amount1For(liquidity, lower, sqrtPrice),
    ),
  };
}

/** What a deposit at the range's price loses when the price goes to another. */
export function lossIfPriceMovesTo(sqrtPrice: bigint, range: RangePrices) {
  return lossBps({ ...range, sqrtPrice }, range.sqrtPrice);
}

/**
 * What is lost by depositing at `depositPrice` and having the price return: the
 * value put in, less what the same liquidity is worth at the range's price, as
 * a share of what is put in, rounded up. The liquidity cancels out.
 */
function lossBps(range: RangePrices, depositPrice: bigint): number {
  const { sqrtPrice } = range;
  const valueAt = (price: bigint) => {
    const { amount0, amount1 } = amountsPerLiquidity({
      ...range,
      sqrtPrice: price,
    });
    return (amount0 * sqrtPrice * sqrtPrice) / Q256 + amount1;
  };
  const deposited = valueAt(depositPrice);
  const kept = valueAt(sqrtPrice);
  if (deposited <= kept) return 0;
  const lost = (deposited - kept) * 1_000_000n;
  return Number((lost + deposited - 1n) / deposited) / 100;
}

/**
 * Two calls that revert unless the pool's price is within the bounds, to run
 * right before the deposit in the same atomic batch.
 *
 * Each asks the Yul router to `quote` a swap of one base unit limited to an
 * edge of the tolerance. Core refuses a swap whose limit is already behind the
 * pool's price, with `SqrtRatioLimitWrongDirection`, and the router passes
 * that on. Otherwise the quote always undoes its swap, so the check moves no
 * tokens, needs no approval and leaves the pool as it was, with or without
 * liquidity. Extensions run as they would in a swap, so a pool that settles
 * orders first is checked at the price the deposit meets.
 */
export function priceCheckTransactions(input: {
  chainId: string;
  poolKey: PoolKey;
  checkedPrices: DepositBounds["checkedPrices"];
}): PreparedTransaction[] {
  const { chainId, poolKey, checkedPrices } = input;
  const type = priceCheckHopType(chainId, poolKey.config);
  if (checkedPrices === null || type === undefined) return [];
  const { token0, token1 } = poolKey;
  const check = (tokenIn: Address, tokenOut: Address, limit: bigint) => ({
    chain_id: chainId,
    to: YUL_ROUTER_ADDRESS,
    data: encodeFunctionData({
      abi: YUL_ROUTER_ABI,
      functionName: "quote",
      args: [
        encodeRoute({
          specifiedToken: tokenIn,
          calculatedToken: tokenOut,
          specifiedAmount: 1n,
          calculatedAmountThreshold: 0n,
          hops: [
            {
              type,
              poolKey: { token0, token1, config: poolKey.config },
              sqrtRatioLimit: fixedSqrtRatioToFloat(limit),
              allowPartial: true,
            },
          ],
        }),
      ],
    }),
    value: "0",
  });
  return [
    check(token0, token1, checkedPrices.low),
    check(token1, token0, checkedPrices.high),
  ];
}

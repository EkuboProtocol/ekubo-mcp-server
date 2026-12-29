import { describe, expect, it } from "bun:test";
import { fixedSqrtRatioToFloat, toSqrtRatio } from "@ekubo/sdk";
import { liquidityFor, type RangePrices } from "../src/any-ratio-math.js";
import { canCheckPoolPrice, type DepositBounds, depositBounds, priceCheckTransactions, trimToRatio, withoutUnusedToken } from "../src/deposit-bounds.js";
import vectors from "./fixtures/deposit-bounds.vectors.json";

const at = (tick: number) => toSqrtRatio(tick, "evm");
type Vector = (typeof vectors)[number];
const inputs = (vector: Vector) => ({
  maximum: { amount0: BigInt(vector.amount0), amount1: BigInt(vector.amount1) },
  range: { sqrtPrice: BigInt(vector.sqrt_price), sqrtPriceLower: at(vector.tick_lower), sqrtPriceUpper: at(vector.tick_upper) },
  toleranceBps: vector.tolerance_bps,
});
const published = (bounds: DepositBounds) => ({
  min: bounds.minimumLiquidity.toString(),
  max0: bounds.maximum.amount0.toString(),
  max1: bounds.maximum.amount1.toString(),
  move: bounds.acceptedMoveBps,
  loss: bounds.worstCaseLossBps,
});

/** What Core and Positions do with the plan when the pool is at this price. */
function goesThrough(bounds: DepositBounds, range: RangePrices, sqrtPrice: bigint) {
  const checked = bounds.checkedPrices;
  if (checked !== null && (sqrtPrice < checked.low || sqrtPrice > checked.high)) return false;
  return liquidityFor(bounds.maximum, { ...range, sqrtPrice }) >= bounds.minimumLiquidity;
}

describe("deposit bounds", () => {
  // The interface builds its bounds from the same file.
  for (const vector of vectors) {
    it(`matches the shared vector: ${vector.case}`, () => {
      const checked = depositBounds({ ...inputs(vector), checksPrice: true })!;
      expect(published(checked)).toEqual(vector.checked as ReturnType<typeof published>);
      expect(checked.checkedPrices).toEqual({ low: BigInt(vector.low), high: BigInt(vector.high) });
      expect(fixedSqrtRatioToFloat(checked.checkedPrices!.low).toString()).toBe(vector.low_float);
      expect(fixedSqrtRatioToFloat(checked.checkedPrices!.high).toString()).toBe(vector.high_float);
      expect(published(depositBounds({ ...inputs(vector), checksPrice: false })!)).toEqual(vector.liquidity_only as ReturnType<typeof published>);
      // The first vector also fixes the calls.
      for (const { token0, token1, config, to, calls } of Object.values(vector.calldata ?? {})) {
        const poolKey = { token0, token1, config } as Parameters<typeof priceCheckTransactions>[0]["poolKey"];
        const transactions = priceCheckTransactions({ chainId: "1", poolKey, checkedPrices: checked.checkedPrices });
        expect(transactions).toEqual(calls.map((data) => ({ chain_id: "1", to, data, value: "0" })) as typeof transactions);
      }
    });

    it(`accepts every price it can fund within the tolerance and none past it: ${vector.case}`, () => {
      const { range, maximum, toleranceBps } = inputs(vector);
      const bounds = depositBounds({ maximum, range, toleranceBps, checksPrice: true })!;
      const width = Math.log(1 + toleranceBps / 10_000) * 1e6;
      const center = Math.log(Number(range.sqrtPrice) / 2 ** 128) * 2e6;
      for (let share = -1.5; share <= 1.5; share += 0.05) {
        const price = at(Math.trunc(center + share * width));
        const canFund = liquidityFor(maximum, { ...range, sqrtPrice: price }) > 0n;
        if (Math.abs(Math.abs(share) - 1) < 0.01) continue;
        expect(goesThrough(bounds, range, price)).toBe(Math.abs(share) < 1 && canFund);
      }
    });
  }

  it("never risks more than the tolerance itself", () => {
    for (const toleranceBps of [10, 100, 1_000, 5_000]) {
      for (const lower of [-900_000, -50_000, -3_000, 1_000, 40_000]) {
        for (const width of [2_000, 60_000, 1_200_000]) {
          const range = { sqrtPrice: at(0), sqrtPriceLower: at(lower), sqrtPriceUpper: at(lower + width) };
          for (const checksPrice of [true, false]) {
            const bounds = depositBounds({ maximum: { amount0: 10n ** 18n, amount1: 10n ** 18n }, range, toleranceBps, checksPrice })!;
            expect(bounds.worstCaseLossBps).toBeLessThanOrEqual(toleranceBps);
          }
        }
      }
    }
  });

  // The three below hold the fallback to what a deposit can really give.
  it("never asks for more liquidity than out-of-proportion amounts give", () => {
    const E18 = 10n ** 18n;
    for (const [lower, upper] of [[-88_722_000, 88_722_000], [-100_000, 100_000], [-290_000, 50_000], [-5_000, 2_000]] as const) {
      const range = { sqrtPrice: at(0), sqrtPriceLower: at(lower), sqrtPriceUpper: at(upper) };
      for (const [amount0, amount1] of [[E18, 1_000n * E18], [1_000n * E18, E18], [E18, E18]] as const) {
        for (const toleranceBps of [1, 100, 5_000]) {
          const bounds = depositBounds({ maximum: { amount0, amount1 }, range, toleranceBps, checksPrice: false })!;
          expect(bounds.minimumLiquidity).toBeLessThanOrEqual(liquidityFor(bounds.maximum, range));
          expect(goesThrough(bounds, range, range.sqrtPrice)).toBe(true);
          expect(bounds.maximum).toEqual(trimToRatio({ amount0, amount1 }, range));
          // An excess of either token does not change what is accepted.
          for (const edge of [bounds.acceptedMoveBps.down, bounds.acceptedMoveBps.up]) {
            expect(Math.abs(edge ?? 0)).toBeLessThanOrEqual(toleranceBps + 0.01);
          }
        }
      }
    }
  });

  it("would accept a price past the tolerance if the excess were sent", () => {
    // Why the maxima in the calldata must be the trimmed ones.
    const range = { sqrtPrice: at(0), sqrtPriceLower: at(-290_000), sqrtPriceUpper: at(50_000) };
    const supplied = { amount0: 10n ** 19n, amount1: 5n * 10n ** 18n };
    const bounds = depositBounds({ maximum: supplied, range, toleranceBps: 100, checksPrice: false })!;
    const past = at(30_000);
    expect(goesThrough(bounds, range, past)).toBe(false);
    expect(goesThrough({ ...bounds, maximum: { ...supplied, amount1: supplied.amount1 * 2n } }, range, past)).toBe(true);
  });

  it("drops the token a one-sided range does not use, also at its edge", () => {
    const both = { amount0: 7n, amount1: 9n };
    const priced = (tick: number) => ({ sqrtPrice: at(tick), sqrtPriceLower: at(1_000), sqrtPriceUpper: at(2_000) });
    for (const drop of [withoutUnusedToken, trimToRatio]) {
      expect(drop(both, priced(0))).toEqual({ amount0: 7n, amount1: 0n });
      expect(drop(both, priced(1_000))).toEqual({ amount0: 7n, amount1: 0n });
      expect(drop(both, priced(2_000))).toEqual({ amount0: 0n, amount1: 9n });
      expect(drop(both, priced(3_000))).toEqual({ amount0: 0n, amount1: 9n });
    }
    expect(withoutUnusedToken(both, priced(1_500))).toEqual(both);
  });

  it("never accepts a price past the tolerance for a few base units", () => {
    for (const [lower, upper] of [[-88_722_000, 88_722_000], [-290_000, 50_000], [-15_000, 250_000]] as const) {
      const range = { sqrtPrice: at(0), sqrtPriceLower: at(lower), sqrtPriceUpper: at(upper) };
      for (const amount of [1n, 2n, 100n, 201n, 5_000n, 1_000_003n]) {
        for (const toleranceBps of [1, 100, 1_000]) {
          const bounds = depositBounds({ maximum: { amount0: amount, amount1: amount * 3n }, range, toleranceBps, checksPrice: false });
          if (bounds === null) continue;
          expect(goesThrough(bounds, range, range.sqrtPrice)).toBe(true);
          const edge = Math.ceil(Math.log(1 + toleranceBps / 10_000) * 1e6);
          for (const tick of [edge + 1, edge * 2, 500_000, 1_000_000]) {
            for (const past of [tick, -tick]) {
              if (past < upper && past > lower) expect(goesThrough(bounds, range, at(past))).toBe(false);
            }
          }
        }
      }
    }
    // Two units in a full range: one unit of liquidity would still be there at +170%.
    const range = { sqrtPrice: at(0), sqrtPriceLower: at(-88_722_000), sqrtPriceUpper: at(88_722_000) };
    expect(depositBounds({ maximum: { amount0: 2n, amount1: 2n }, range, toleranceBps: 100, checksPrice: false })!.minimumLiquidity).toBe(2n);
  });

  it("expects what Core takes, which it rounds up", () => {
    const range = { sqrtPrice: at(0), sqrtPriceLower: at(-88_722_000), sqrtPriceUpper: at(88_722_000) };
    expect(depositBounds({ maximum: { amount0: 2n, amount1: 2n }, range, toleranceBps: 100, checksPrice: true })!.expected).toEqual({ amount0: 2n, amount1: 2n });
  });

  it("keeps both tokens of a deposit of single units", () => {
    const range = { sqrtPrice: at(0), sqrtPriceLower: at(-100_000), sqrtPriceUpper: at(100_000) };
    expect(trimToRatio({ amount0: 1n, amount1: 1n }, range)).toEqual({ amount0: 1n, amount1: 1n });
  });

  it("checks limits within the compact format's precision of the exact ones", () => {
    for (const tick of [-20_000_000, 0, 20_000, 60_000_000]) {
      const range = { sqrtPrice: at(tick), sqrtPriceLower: at(-88_722_835), sqrtPriceUpper: at(88_722_835) };
      const { low, high } = depositBounds({ maximum: { amount0: 10n ** 30n, amount1: 10n ** 30n }, range, toleranceBps: 100, checksPrice: true })!.checkedPrices!;
      const expected = range.sqrtPrice ** 2n;
      expect(high ** 2n * 10_000n).toBeLessThanOrEqual(expected * 10_100n);
      // Under the exact limit by less than 10^-18 of the price.
      expect(low ** 2n * 10_100n * 10n ** 18n).toBeGreaterThan(expected * 10_000n * (10n ** 18n - 1n));
    }
  });

  it("reports the lowest accepted price exactly where prices are a few units", () => {
    const range = { sqrtPrice: at(-86_160_000), sqrtPriceLower: at(-86_171_000), sqrtPriceUpper: at(-86_155_000) };
    const bounds = depositBounds({ maximum: { amount0: 10n ** 30n, amount1: 1n }, range, toleranceBps: 100, checksPrice: false })!;
    expect(goesThrough(bounds, range, range.sqrtPriceLower)).toBe(false);
    expect(bounds.acceptedMoveBps.down).not.toBeNull();
  });

  it("works at the ends of the price range", () => {
    for (const checksPrice of [true, false]) {
      for (const tick of [88_722_000, 88_722_835]) {
        const high = { sqrtPrice: at(tick), sqrtPriceLower: at(-1_000), sqrtPriceUpper: at(1_000) };
        expect(depositBounds({ maximum: { amount0: 0n, amount1: 10n ** 22n }, range: high, toleranceBps: 100, checksPrice })).not.toBeNull();
        const low = { ...high, sqrtPrice: at(-tick) };
        expect(depositBounds({ maximum: { amount0: 10n ** 22n, amount1: 0n }, range: low, toleranceBps: 100, checksPrice })).not.toBeNull();
      }
    }
  });

  it("refuses more than Core can hold instead of failing on it", () => {
    const range = { sqrtPrice: at(0), sqrtPriceLower: at(1_000), sqrtPriceUpper: at(2_000) };
    for (const checksPrice of [true, false]) {
      for (const amount0 of [1n << 126n, (1n << 128n) - 1n]) {
        expect(depositBounds({ maximum: { amount0, amount1: 0n }, range, toleranceBps: 100, checksPrice })).toBeNull();
      }
    }
  });

  it("checks only pools whose price an unsigned swap can test", () => {
    const config = (extension: string) => `0x${extension}0000000000000000800003e8` as const;
    expect(canCheckPoolPrice("1", config("00".repeat(20)))).toBe(true);
    expect(canCheckPoolPrice("1", config("5555ff9ff2757500bf4ee020dcfd0210cffa41be"))).toBe(true);
    // Fynd and any unknown extension.
    expect(canCheckPoolPrice("1", config("550cfe1292d0d9c0d28f232b3f42edb4439b1d09"))).toBe(false);
    expect(canCheckPoolPrice("1", config("11".repeat(20)))).toBe(false);
    // A chain without the router.
    expect(canCheckPoolPrice("300", config("00".repeat(20)))).toBe(false);
  });
});

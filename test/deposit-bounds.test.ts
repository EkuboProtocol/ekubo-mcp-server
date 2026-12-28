import { describe, expect, it } from "bun:test";
import { fixedSqrtRatioToFloat, toSqrtRatio } from "@ekubo/sdk";
import { liquidityFor, type RangePrices } from "../src/any-ratio-math.js";
import { canCheckPoolPrice, type DepositBounds, depositBounds, priceCheckTransactions } from "../src/deposit-bounds.js";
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

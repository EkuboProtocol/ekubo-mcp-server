import { describe, expect, it } from "bun:test";
import { ServiceError } from "../src/core.js";
import {
  amountAtLimit,
  levelForMinimum,
  limitPriceX128,
  minimumBought,
  sellForMinimum,
} from "../src/limit-order-pricing.js";
import { MAX_LIMIT_ORDER_LEVEL, MIN_LIMIT_ORDER_LEVEL } from "../src/yul-router.js";

const maxSize = (1n << 112n) - 1n;

describe("limit order prices and maker proceeds", () => {
  // Local EVM output from evm-contracts 47a26ec (solc 0.8.33), using
  // levelToPriceX128 and the mulPriceX128Down expression in LimitOrders._set.
  it("matches the book's Q128.128 rounding across the price range", () => {
    expect(limitPriceX128(MIN_LIMIT_ORDER_LEVEL)).toBe(1n);
    expect(limitPriceX128(-443614)).toBe(18447513992710871046n);
    expect(limitPriceX128(-1)).toBe(340248340402613897589817814432534164112n);
    expect(limitPriceX128(0)).toBe(1n << 128n);
    expect(limitPriceX128(1)).toBe(340316396842083298550113670790727700736n);
    expect(limitPriceX128(443614)).toBe(6276839756460891684907226154042355573417215194669255509264n);
    expect(limitPriceX128(MAX_LIMIT_ORDER_LEVEL)).toBe(
      115782424122616857180980094017323656747601385391280881396482940535869586538496n,
    );
  });

  it("floors the signed level price for token1 sales, including at the endpoints", () => {
    expect(amountAtLimit(maxSize, false, 1)).toBe(5192816113923390175630396587993280n);
    expect(amountAtLimit(maxSize, true, 1)).toBe(5191777655069181786954007178230805n);
    expect(amountAtLimit(maxSize, true, -198688)).toBe(2209354480453785867457110608153531976573730n);
    expect(amountAtLimit(maxSize, true, MIN_LIMIT_ORDER_LEVEL)).toBe(
      1766699586831922259231263641621759558848840640902664422505587611273587520n,
    );
    expect(amountAtLimit(maxSize, true, MAX_LIMIT_ORDER_LEVEL)).toBe(0n);
    expect(amountAtLimit(0n, true, 0)).toBe(0n);
  });

  it("rejects invalid levels before calling the SDK or clamping a buffer", () => {
    for (const level of [MIN_LIMIT_ORDER_LEVEL - 1, MAX_LIMIT_ORDER_LEVEL + 1, 0.1, NaN, Infinity]) {
      expect(() => limitPriceX128(level)).toThrow(ServiceError);
      expect(() => minimumBought(1n, 1n, true, level)).toThrow(/level must be an integer/);
    }
  });
});

describe("limit order minimums", () => {
  it("uses base units for 18 and 6 decimal tokens and rounds toward the requested minimum", () => {
    const base = 10n ** 18n;
    const quote = 2350n * 10n ** 6n;
    expect(levelForMinimum(base, quote, false)).toBe(-198688);
    expect(amountAtLimit(base, false, -198688)).toBe(2350142045n);
    expect(amountAtLimit(base, false, -198689)).toBe(2349907043n);
    expect(sellForMinimum(quote, false, -198688)).toBe(999939558642931792n);

    expect(levelForMinimum(quote, base, true)).toBe(-198689);
    expect(amountAtLimit(quote, true, -198689)).toBe(1000039557548658594n);
    expect(amountAtLimit(quote, true, -198688)).toBe(999939558642931791n);
    expect(sellForMinimum(base, true, -198689)).toBe(2349907044n);
  });

  it("preserves exact levels and rounds fractional sell amounts up to the next unit", () => {
    for (const isToken1 of [false, true]) {
      expect(levelForMinimum(maxSize, maxSize, isToken1)).toBe(0);
      expect(levelForMinimum(1n, 2n, isToken1)).toBe(isToken1 ? -6932 : 6932);
      expect(sellForMinimum(maxSize, isToken1, 0)).toBe(maxSize);
      expect(sellForMinimum(0n, isToken1, 0)).toBe(0n);
      expect(sellForMinimum(1n, isToken1, isToken1 ? 1 : -1)).toBe(2n);
    }
  });

  it("handles equal rounded prices and reports unachievable minimums on both sides", () => {
    const maxProceeds = 340253963701615659573412426007742977215n;
    for (const isToken1 of [false, true]) {
      const best = isToken1 ? MIN_LIMIT_ORDER_LEVEL : MAX_LIMIT_ORDER_LEVEL;
      expect(levelForMinimum(1n, maxProceeds, isToken1)).toBe(best);
      expect(amountAtLimit(1n, isToken1, best)).toBe(maxProceeds);
      expect(() => levelForMinimum(1n, maxProceeds + 1n, isToken1)).toThrow(ServiceError);
      expect(() => levelForMinimum(1n, maxProceeds + 1n, isToken1)).toThrow(/min_buy_amount.*sell_amount/);
      // The smallest grid price requires a sale above the book's size cap.
      expect(sellForMinimum(1n, isToken1, -best)).toBe(1n << 128n);
      expect(levelForMinimum(1n << 128n, 1n, isToken1)).toBe(-best);
    }
  });

  it("names the invalid amount in validation errors", () => {
    expect(() => levelForMinimum(0n, 1n, false)).toThrow(/sell_amount/);
    expect(() => levelForMinimum(1n, 0n, true)).toThrow(/min_buy_amount/);
    expect(() => amountAtLimit(-1n, true, 0)).toThrow(/sell_amount/);
    expect(() => sellForMinimum(-1n, false, 0)).toThrow(/min_buy_amount/);
  });

  it("selects the first acceptable level and smallest sale across deterministic sizes and prices", () => {
    let seed = 43395;
    function next() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    }
    for (let i = 0; i < 128; i++) {
      const sell = 1n + (BigInt(next()) << BigInt(next() % 81));
      const buy = 1n + (BigInt(next()) << BigInt(next() % 97));
      for (const isToken1 of [false, true]) {
        const level = levelForMinimum(sell, buy, isToken1);
        const worse = level + (isToken1 ? 1 : -1);
        expect(amountAtLimit(sell, isToken1, level)).toBeGreaterThanOrEqual(buy);
        expect(amountAtLimit(sell, isToken1, worse)).toBeLessThan(buy);
        const minimum = sellForMinimum(buy, isToken1, level);
        expect(minimum).toBeLessThanOrEqual(sell);
        expect(amountAtLimit(minimum, isToken1, level)).toBeGreaterThanOrEqual(buy);
        expect(amountAtLimit(minimum - 1n, isToken1, level)).toBeLessThan(buy);
      }
    }
  });

  it("buffers immediate fills by one level without exceeding the quote or losing the last unit", () => {
    for (const isToken1 of [false, true]) {
      expect(minimumBought(1_000_000n, 1_000_000n, isToken1, 0)).toBe(999_900n);
      expect(minimumBought(1_000_000n, 500_000n, isToken1, 0)).toBe(500_000n);
      expect(minimumBought(1n, 1n, isToken1, 0)).toBe(1n);
      expect(minimumBought(0n, 0n, isToken1, 0)).toBe(0n);
      const boundary = isToken1 ? MAX_LIMIT_ORDER_LEVEL : MIN_LIMIT_ORDER_LEVEL;
      expect(minimumBought(maxSize, 2n, isToken1, boundary)).toBe(1n);
    }
  });
});

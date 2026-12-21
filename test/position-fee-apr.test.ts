import { describe, expect, it } from "bun:test";
import { deriveEvmPoolId } from "@ekubo/sdk";
import { keccak256 } from "viem";
import { positionFeeApr } from "../src/position-fee-apr.js";
import { buildPositionStateReadPlan } from "../src/position-state.js";

const YEAR = 31_536_000;
const DAY = 86_400;
const Q128 = 2n ** 128n;
const POOL = "0x628dc44c0a6a6e4a6300db8faa081ed4f391fcac359cf494bf3bbe26b49cee3a";
const OTHER_POOL = "0x01";
const bounds = { lower: -1_000_000, upper: 1_000_000 };
// The sqrt price at the lower bound. The upper bound's is its inverse.
const SQRT_LOWER = 1.000001 ** -500_000;
const LIQUIDITY = 10n ** 18n;
const START = Date.parse("2026-01-01T00:00:00.000Z") / 1_000;

function time(seconds: number) {
  return new Date(seconds * 1_000).toISOString();
}

function sqrtRatio(sqrtPrice: number) {
  return BigInt(Math.round(sqrtPrice * 2 ** 64)) * 2n ** 64n;
}

/** The value in token1 of `liquidity` in the range at `sqrtPrice`, token0 priced at `price`. */
function principal(liquidity: bigint, sqrtPrice: number, price: number) {
  const inRange = Math.min(Math.max(sqrtPrice, SQRT_LOWER), 1 / SQRT_LOWER);
  const amount0 = Number(liquidity) * (1 / inRange - SQRT_LOWER);
  const amount1 = Number(liquidity) * (inRange - SQRT_LOWER);
  return amount1 + amount0 * price;
}

function update(
  at: number,
  block: number,
  liquidityDelta: bigint,
  sqrtPrice: number | null = 1,
  scope: Record<string, unknown> = {},
) {
  return {
    type: "update",
    block_number: block.toString(),
    transaction_hash: "0x01",
    timestamp: time(at),
    pool_id: POOL,
    bounds,
    liquidity_delta: liquidityDelta.toString(),
    delta0: "0",
    delta1: "0",
    sqrt_ratio: sqrtPrice === null ? null : sqrtRatio(sqrtPrice).toString(),
    ...scope,
  };
}

/** A fee collection, with the negative deltas the API reports. */
function collect(
  at: number,
  block: number,
  fees0: bigint,
  fees1: bigint,
  scope: Record<string, unknown> = {},
) {
  return {
    type: "collect_fees",
    block_number: block.toString(),
    transaction_hash: "0x02",
    timestamp: time(at),
    pool_id: POOL,
    bounds,
    delta0: (-fees0).toString(),
    delta1: (-fees1).toString(),
    ...scope,
  };
}

/** The API lists events newest first. */
function newestFirst(...events: Record<string, unknown>[]) {
  return events.reverse();
}

function feeApr(
  events: unknown,
  position: {
    liquidity?: unknown;
    sqrtPrice?: number;
    now?: number;
    poolId?: bigint;
  } = {},
) {
  return positionFeeApr({
    events,
    poolId: "poolId" in position ? position.poolId : BigInt(POOL),
    bounds,
    liquidity: "liquidity" in position ? position.liquidity : "0",
    sqrtRatio:
      position.sqrtPrice === undefined
        ? undefined
        : sqrtRatio(position.sqrtPrice).toString(),
    now: position.now ?? START + 365 * DAY,
  });
}

function available(result: ReturnType<typeof positionFeeApr>) {
  if (!result.available) throw new Error(`unavailable: ${result.reason}`);
  return result;
}

describe("position fee APR from events", () => {
  it("measures a closed position over its life at the price it was closed at", () => {
    const result = available(
      feeApr(
        newestFirst(
          update(START, 100, LIQUIDITY, 1),
          collect(START + 73 * DAY, 200, 4n * 10n ** 15n, 6n * 10n ** 15n),
          update(START + 73 * DAY, 200, -LIQUIDITY, 1),
        ),
      ),
    );
    // At price 1 the fees are worth 0.01e18 of token1, earned in a fifth of a
    // year on a principal that was the same at both ends.
    const held = principal(LIQUIDITY, 1, 1);
    expect(result.apr_from_collected_fees).toBeCloseTo((1e16 / held) * 5, 12);
    expect(result.open).toBe(false);
    expect(result.fees_collected).toEqual({
      amount0: "4000000000000000",
      amount1: "6000000000000000",
    });
    expect(result.reference_price).toBeCloseTo(1, 12);
    expect(result.principal_seconds / (held * 73 * DAY)).toBeCloseTo(1, 12);
    expect(result.units).toContain("1.0 is 100%");
    expect(result.units).toContain("token1 base units per token0 base unit");
    expect(result.measured_from).toBe("2026-01-01T00:00:00.000Z");
    expect(result.measured_to).toBe(time(START + 73 * DAY));
    expect(result.liquidity).toBe("0");
    expect(result.uncollected_fees).toContain("closed");
  });

  it("values an open position at the pool's price now and says how to add uncollected fees", () => {
    const now = START + 100 * DAY;
    const sqrtPriceNow = 1.1;
    const price = sqrtPriceNow ** 2;
    const result = available(
      feeApr(newestFirst(update(START, 100, LIQUIDITY, 1)), {
        liquidity: LIQUIDITY.toString(),
        sqrtPrice: sqrtPriceNow,
        now,
      }),
    );
    const held =
      ((principal(LIQUIDITY, 1, price) +
        principal(LIQUIDITY, sqrtPriceNow, price)) /
        2) *
      100 *
      DAY;
    expect(result.open).toBe(true);
    expect(result.apr_from_collected_fees).toBe(0);
    expect(result.reference_price).toBeCloseTo(price, 12);
    expect(result.principal_seconds / held).toBeCloseTo(1, 12);
    expect(result.measured_to).toBe(time(now));
    expect(result.liquidity).toBe(LIQUIDITY.toString());

    // The recipe an agent follows with fees0 and fees1 from the chain.
    expect(result.uncollected_fees).toContain(
      "apr = apr_from_collected_fees + (fees1 + fees0 * reference_price) / principal_seconds * 31536000",
    );
    const fees0 = 3e15;
    const fees1 = 2e15;
    const complete =
      result.apr_from_collected_fees +
      ((fees1 + fees0 * result.reference_price) / result.principal_seconds) *
        YEAR;
    expect(complete).toBeCloseTo(((fees1 + fees0 * price) / held) * YEAR, 12);
  });

  it("weights each period by its length and leaves out the time the position was empty", () => {
    const result = available(
      feeApr(
        newestFirst(
          update(START, 100, LIQUIDITY, 1),
          update(START + 10 * DAY, 200, LIQUIDITY, 1),
          update(START + 30 * DAY, 300, -2n * LIQUIDITY, 1),
          // Empty for 100 days, then open again for 5.
          update(START + 130 * DAY, 400, LIQUIDITY, 1),
          collect(START + 135 * DAY, 500, 0n, 10n ** 16n),
          update(START + 135 * DAY, 500, -LIQUIDITY, 1),
        ),
      ),
    );
    const one = principal(LIQUIDITY, 1, 1);
    const held = one * 10 * DAY + 2 * one * 20 * DAY + one * 5 * DAY;
    expect(result.principal_seconds / held).toBeCloseTo(1, 12);
    expect(result.apr_from_collected_fees).toBeCloseTo((1e16 / held) * YEAR, 12);
  });

  it("orders events by block and keeps the API's order inside one", () => {
    // Deposited and withdrawn in one block, then deposited again: read in the
    // wrong order the liquidity would go negative.
    const events = [
      update(START + 50 * DAY, 300, -LIQUIDITY, 1),
      update(START, 200, LIQUIDITY, 1),
      update(START, 100, -LIQUIDITY, 1),
      update(START, 100, LIQUIDITY, 1),
    ];
    const result = available(feeApr(events));
    expect(result.principal_seconds / (principal(LIQUIDITY, 1, 1) * 50 * DAY)).toBeCloseTo(1, 12);
  });

  it("counts only the events of the position's own pool and range", () => {
    const otherRange = { bounds: { lower: -2_000_000, upper: 2_000_000 } };
    const otherPool = { pool_id: OTHER_POOL };
    const own = [
      update(START, 100, LIQUIDITY, 1),
      collect(START + 73 * DAY, 200, 0n, 10n ** 16n),
      update(START + 73 * DAY, 200, -LIQUIDITY, 1),
    ];
    const expected = available(feeApr(newestFirst(...own)));
    const mixed = available(
      feeApr(
        newestFirst(
          update(START - DAY, 50, 7n * LIQUIDITY, 2, otherPool),
          own[0]!,
          update(START + DAY, 150, 3n * LIQUIDITY, 1, otherRange),
          collect(START + 2 * DAY, 160, 10n ** 18n, 10n ** 18n, otherRange),
          collect(START + 3 * DAY, 170, 10n ** 18n, 10n ** 18n, otherPool),
          own[1]!,
          own[2]!,
          { type: "transfer", block_number: "210", timestamp: time(START + 80 * DAY) },
          { type: "claim_rewards", block_number: "220", timestamp: time(START + 81 * DAY), reward_amount: "5" },
        ),
      ),
    );
    // The other pool and the other range are reported, and left out.
    expect(expected.other_ranges).toBe(0);
    expect(mixed).toEqual({ ...expected, other_ranges: 2 });
    // The pool id is compared as a number, however the API pads it.
    expect(
      available(
        feeApr(newestFirst(...own.map((event) => ({ ...event, pool_id: `0x00${POOL.slice(2)}` })))),
      ),
    ).toEqual(expected);
  });

  it("uses the nearer bound when the closing price is far outside the range", () => {
    const result = available(
      feeApr(
        newestFirst(
          update(START, 100, LIQUIDITY, 1),
          collect(START + 73 * DAY, 200, 0n, 10n ** 16n),
          update(START + 73 * DAY, 200, -LIQUIDITY, 1e-9),
        ),
      ),
    );
    expect(result.reference_price).toBeCloseTo(SQRT_LOWER ** 2, 12);
    const price = SQRT_LOWER ** 2;
    const held =
      ((principal(LIQUIDITY, 1, price) + principal(LIQUIDITY, 1e-9, price)) / 2) *
      73 *
      DAY;
    expect(result.apr_from_collected_fees).toBeCloseTo((1e16 / held) * YEAR, 12);
  });

  it("gives no figure, and the reason, when the events cannot back one", () => {
    const deposit = update(START, 100, LIQUIDITY, 1);
    const open = { liquidity: LIQUIDITY.toString(), sqrtPrice: 1 };
    const cases: [string, ReturnType<typeof positionFeeApr>][] = [
      ["unknown_pool", feeApr([deposit], { ...open, poolId: undefined })],
      ["no_deposit", feeApr([], open)],
      ["no_deposit", feeApr(undefined, open)],
      ["no_deposit", feeApr([update(START, 100, LIQUIDITY, 1, { pool_id: OTHER_POOL })], open)],
      // An update from before the API reported pools and ranges on events.
      ["no_deposit", feeApr([{ ...deposit, pool_id: undefined, bounds: undefined }], open)],
      ["incomplete_events", feeApr([update(START, 100, LIQUIDITY, null)], open)],
      ["incomplete_events", feeApr([update(START, 100, -LIQUIDITY, 1)], open)],
      ["incomplete_events", feeApr([{ ...deposit, liquidity_delta: "1e18" }], open)],
      ["incomplete_events", feeApr([{ ...deposit, timestamp: "not a time" }], open)],
      ["events_trail_position", feeApr([deposit], { liquidity: (2n * LIQUIDITY).toString(), sqrtPrice: 1 })],
      ["events_trail_position", feeApr([deposit], { liquidity: undefined, sqrtPrice: 1 })],
      ["no_pool_price", feeApr([deposit], { liquidity: LIQUIDITY.toString() })],
      [
        "no_time_held",
        feeApr(newestFirst(deposit, update(START, 100, -LIQUIDITY, 1))),
      ],
      ["no_time_held", feeApr([deposit], { ...open, now: START })],
    ];
    for (const [reason, result] of cases) {
      expect(result).toMatchObject({ available: false, reason });
      expect((result as { guidance: string }).guidance.length).toBeGreaterThan(20);
    }
  });
});

describe("the pool id a position's events are matched on", () => {
  // Positions as the index lists them, each with the pool id the indexer
  // reports on that position's own events.
  const cases = [
    {
      label: "Positions v3 with an extension, on Base",
      chain_id: "0x2105",
      positions_address: "0x2d9876a21af7545f8632c3af76ec90b5ad4b66d",
      pool_key: {
        token0: "0x4200000000000000000000000000000000000006",
        token1: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        fee: "0x0",
        tick_spacing: "0x400",
        extension: "0x550cfe1292d0d9c0d28f232b3f42edb4439b1d09",
        stableswap_params: null,
      },
      pool_id: "0x34d55c244920f8e10638cab7086defe26974752142a894d52c9451e45c91d209",
    },
    {
      label: "Positions v3 with a fee and the native token, on Ethereum",
      chain_id: "0x1",
      positions_address: "0x2d9876a21af7545f8632c3af76ec90b5ad4b66d",
      pool_key: {
        token0: "0x0",
        token1: "0xae78736cd615f374d3085123a210448e74fc6393",
        fee: "0x20c49ba5e353f7",
        tick_spacing: "0x3e8",
        extension: "0x0",
        stableswap_params: null,
      },
      pool_id: "0x964a1828ae0e55c939c302b3647a65d77f93f950f14723c0ddbc9e7479758116",
    },
    {
      label: "the recompiled Positions v3, on BNB Chain",
      chain_id: "0x38",
      positions_address: "0xa2971e0c37cfdb13ae8440a0c94ef1a1af39e326",
      pool_key: {
        token0: "0x4902c5ebc598265ed2212b559b042de8a5eeec3f",
        token1: "0x55d398326f99059ff775485246999027b3197955",
        fee: "0x0",
        tick_spacing: "0x400",
        extension: "0x550cfe1292d0d9c0d28f232b3f42edb4439b1d09",
        stableswap_params: null,
      },
      pool_id: "0x942e8f465b349913a0a115c8f346028f549129748184d8eac4fafc7b88c863a9",
    },
    {
      label: "a retired Ve33 position, on Robinhood Chain",
      chain_id: "0x1237",
      positions_address: "0xda38ac72ce7220c4dd7719d114ef94edadb8f068",
      pool_key: {
        token0: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
        token1: "0xb90a19ff0af67f7779aff50a882a9cff42446400",
        fee: "0x0",
        tick_spacing: "0x400",
        extension: "0xd18685a514e59b06d59824e16db07e73345d9953",
        stableswap_params: null,
      },
      pool_id: "0xe7e8d0ef9ffbd77205d187781c549316a79a6b0e120f9dc1cc72f8701bc269a7",
    },
    {
      label: "Positions v2, whose pool config is packed differently, on Ethereum",
      chain_id: "0x1",
      positions_address: "0xa37cc341634afd9e0919d334606e676dbab63e17",
      pool_key: {
        token0: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        token1: "0xdac17f958d2ee523a2206206994597c13d831ec7",
        fee: "0x53e2d6238da3",
        tick_spacing: "0x32",
        extension: "0x0",
        stableswap_params: null,
      },
      pool_id: "0xca5b3ef9770bb95940bd4e0bff5ead70a5973d904a8b370b52147820e61a2ff6",
    },
  ];

  for (const { label, pool_id, ...position } of cases) {
    it(`is the one the indexer reports for ${label}`, () => {
      const plan = buildPositionStateReadPlan({ ...position, id: "0x1", bounds });
      if (!plan.available) throw new Error(plan.reason);
      expect<string>(deriveEvmPoolId(plan.pool_key, keccak256)).toBe(pool_id);
    });
  }
});

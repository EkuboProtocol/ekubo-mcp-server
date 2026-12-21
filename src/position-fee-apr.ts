/**
 * A position's fee APR from its indexed events, with no read of a past block:
 * the fees it earned over the principal it held for how long. This is the
 * figure the interface's position page shows as "Implied APR".
 *
 * The events give every liquidity change with the pool price it was made at,
 * and every fee collection. Between two liquidity changes the liquidity is
 * constant, so the principal at each end follows from the liquidity, the
 * range and the pool price there, and the principal held over the period is
 * the average of the two. Fees and principal are valued at one price, so the
 * result does not depend on which token it is counted in.
 *
 * Fees owed and not yet collected are only on chain, which this server does
 * not read. An open position's figure therefore counts collected fees, and
 * comes with what the caller needs to add the rest from the current-state
 * read.
 */

const SECONDS_IN_A_YEAR = 31_536_000;
const Q128 = 2 ** 128;
const HALF_LOG_TICK = Math.log(1.000001) / 2;
/**
 * A pool emptied of one token can sit at a price many orders of magnitude
 * outside a range. Valuing at such a price would count one token as
 * worthless, so past this factor (in sqrt price) the nearer bound is used.
 */
const FAR_OUTSIDE_RANGE = 1_000;
const UNITS =
  "apr_from_collected_fees is a ratio: 1.0 is 100%. Fees are token base units. reference_price is token1 base units per token0 base unit. principal_seconds is token1 base units times seconds.";
const ADD_UNCOLLECTED =
  "Add fees0 and fees1 from the current-state read: apr = apr_from_collected_fees + (fees1 + fees0 * reference_price) / principal_seconds * 31536000.";

export interface PositionBounds {
  lower: number;
  upper: number;
}

/** The position after one of its liquidity changes, or as it stands now. */
interface Moment {
  /** Unix seconds. */
  time: number;
  /** The pool's sqrt price, in raw token1 per raw token0. */
  sqrtPrice: number;
  /** The position's liquidity from this moment on. */
  liquidity: bigint;
}

interface FeeHistory {
  changes: Moment[];
  fees0: bigint;
  fees1: bigint;
}

const UNAVAILABLE = {
  unknown_pool:
    "This position's pool id could not be derived for its chain or Positions manager, so its events cannot be told apart from the NFT's others. Report no fee APR.",
  no_deposit:
    "position_history holds no deposit into this pool and range, so there is nothing to measure. If the position was just opened, call get_position again shortly.",
  incomplete_events:
    "A liquidity change in position_history lacks the pool price it was made at, or the changes do not add up. Do not estimate the APR from the remaining events.",
  events_trail_position:
    "position_history does not add up to indexed_position.liquidity yet: a deposit or withdrawal is still being indexed. Call get_position again shortly.",
  no_pool_price:
    "indexed_position.pool_state has no price to value an open position at. Call get_position again shortly, and report no fee APR until it has one.",
  no_time_held:
    "The position held no principal for any length of time, for example because it was opened and closed in one block. There is no fee APR to report.",
} as const;

export type PositionFeeApr =
  | {
      available: false;
      reason: keyof typeof UNAVAILABLE;
      guidance: string;
    }
  | {
      available: true;
      /** False once the position's liquidity is back to zero. */
      open: boolean;
      apr_from_collected_fees: number;
      fees_collected: { amount0: string; amount1: string };
      reference_price: number;
      principal_seconds: number;
      /** What the numbers above are counted in. */
      units: string;
      measured_from: string;
      measured_to: string;
      /** The liquidity the events add up to. */
      liquidity: string;
      /** The NFT's other pools and ranges in the events, which are left out. */
      other_ranges: number;
      uncollected_fees: string;
    };

function unavailable(reason: keyof typeof UNAVAILABLE): PositionFeeApr {
  return { available: false, reason, guidance: UNAVAILABLE[reason] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An integer the API sent as a string, or undefined if it is not one. */
function integer(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^(?:-?\d+|0x[0-9a-fA-F]+)$/.test(value)) {
    return undefined;
  }
  return BigInt(value);
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function sameBounds(value: unknown, bounds: PositionBounds): boolean {
  return (
    isRecord(value) &&
    value.lower === bounds.lower &&
    value.upper === bounds.upper
  );
}

/**
 * True for an event of this pool and range. One NFT can hold positions in
 * several pools and ranges, and its history lists them all.
 */
function isOfPosition(
  event: Record<string, unknown>,
  poolId: bigint,
  bounds: PositionBounds,
): boolean {
  return integer(event.pool_id) === poolId && sameBounds(event.bounds, bounds);
}

/** How many other pools and ranges the NFT's liquidity changes are in. */
function otherRanges(
  events: unknown,
  poolId: bigint,
  bounds: PositionBounds,
): number {
  if (!Array.isArray(events)) return 0;
  const others = new Set<string>();
  for (const event of events) {
    if (
      isRecord(event) &&
      event.type === "update" &&
      !isOfPosition(event, poolId, bounds)
    ) {
      others.add(JSON.stringify([event.pool_id, event.bounds]));
    }
  }
  return others.size;
}

/** The position's own events, oldest first. The API lists them newest first. */
function ownEvents(
  events: unknown,
  poolId: bigint,
  bounds: PositionBounds,
): Record<string, unknown>[] {
  if (!Array.isArray(events)) return [];
  return events
    .filter(
      (event): event is Record<string, unknown> =>
        isRecord(event) && isOfPosition(event, poolId, bounds),
    )
    .reverse()
    .sort((a, b) => {
      const blockA = integer(a.block_number) ?? 0n;
      const blockB = integer(b.block_number) ?? 0n;
      return blockA < blockB ? -1 : blockA > blockB ? 1 : 0;
    });
}

function eventTime(event: Record<string, unknown>): number | undefined {
  if (typeof event.timestamp !== "string") return undefined;
  const time = Date.parse(event.timestamp);
  return Number.isFinite(time) ? Math.floor(time / 1_000) : undefined;
}

/** The position once a liquidity change of `delta` was made on top of `before`. */
function liquidityChange(
  event: Record<string, unknown>,
  before: bigint,
): Moment | undefined {
  const delta = integer(event.liquidity_delta);
  const sqrtRatio = integer(event.sqrt_ratio);
  const time = eventTime(event);
  if (delta === undefined || sqrtRatio === undefined || time === undefined) {
    return undefined;
  }
  const liquidity = before + delta;
  if (liquidity < 0n || sqrtRatio <= 0n) return undefined;
  return { time, sqrtPrice: Number(sqrtRatio) / Q128, liquidity };
}

/**
 * The liquidity changes and collected fees in a position's events. Undefined
 * when they cannot back a calculation.
 */
function feeHistory(events: Record<string, unknown>[]): FeeHistory | undefined {
  const history: FeeHistory = { changes: [], fees0: 0n, fees1: 0n };
  for (const event of events) {
    if (event.type === "collect_fees") {
      history.fees0 += abs(integer(event.delta0) ?? 0n);
      history.fees1 += abs(integer(event.delta1) ?? 0n);
    } else if (event.type === "update") {
      const change = liquidityChange(
        event,
        history.changes.at(-1)?.liquidity ?? 0n,
      );
      if (!change) return undefined;
      history.changes.push(change);
    }
  }
  return history;
}

interface Valuation {
  sqrtLower: number;
  sqrtUpper: number;
  /** Raw token1 per raw token0. */
  price: number;
}

function valuation(bounds: PositionBounds, sqrtPrice: number): Valuation {
  const sqrtLower = Math.exp(bounds.lower * HALF_LOG_TICK);
  const sqrtUpper = Math.exp(bounds.upper * HALF_LOG_TICK);
  const reference =
    sqrtPrice > sqrtUpper * FAR_OUTSIDE_RANGE
      ? sqrtUpper
      : sqrtPrice < sqrtLower / FAR_OUTSIDE_RANGE
        ? sqrtLower
        : sqrtPrice;
  return { sqrtLower, sqrtUpper, price: reference * reference };
}

/** The principal of `liquidity` at a pool price, in raw token1. */
function principalValue(
  liquidity: bigint,
  sqrtPrice: number,
  { sqrtLower, sqrtUpper, price }: Valuation,
): number {
  const inRange = Math.min(Math.max(sqrtPrice, sqrtLower), sqrtUpper);
  const amount0 = Number(liquidity) * (1 / inRange - 1 / sqrtUpper);
  const amount1 = Number(liquidity) * (inRange - sqrtLower);
  return amount1 + amount0 * price;
}

/** The principal held over time, in raw token1 seconds. */
function principalSeconds(moments: Moment[], value: Valuation): number {
  let total = 0;
  for (let i = 1; i < moments.length; i++) {
    const { time, sqrtPrice, liquidity } = moments[i - 1]!;
    const seconds = moments[i]!.time - time;
    if (liquidity <= 0n || seconds <= 0) continue;
    const opening = principalValue(liquidity, sqrtPrice, value);
    const closing = principalValue(liquidity, moments[i]!.sqrtPrice, value);
    total += ((opening + closing) / 2) * seconds;
  }
  return total;
}

/**
 * The moments the principal is known at: each liquidity change, and now for
 * a position that is still open, at the pool's indexed price.
 */
function knownMoments(
  changes: Moment[],
  sqrtRatio: bigint | undefined,
  now: number,
): Moment[] | undefined {
  const last = changes.at(-1)!;
  if (last.liquidity === 0n) return changes;
  if (sqrtRatio === undefined || sqrtRatio <= 0n) return undefined;
  return [
    ...changes,
    { time: now, sqrtPrice: Number(sqrtRatio) / Q128, liquidity: last.liquidity },
  ];
}

function isoTime(seconds: number): string {
  return new Date(seconds * 1_000).toISOString();
}

function measured(
  history: FeeHistory,
  moments: Moment[],
  bounds: PositionBounds,
  others: number,
): PositionFeeApr {
  const last = moments.at(-1)!;
  const value = valuation(bounds, last.sqrtPrice);
  const held = principalSeconds(moments, value);
  const collected = Number(history.fees1) + Number(history.fees0) * value.price;
  const apr = (collected / held) * SECONDS_IN_A_YEAR;
  if (!(held > 0) || !Number.isFinite(apr)) return unavailable("no_time_held");

  const open = last.liquidity > 0n;
  return {
    available: true,
    open,
    apr_from_collected_fees: apr,
    fees_collected: {
      amount0: history.fees0.toString(),
      amount1: history.fees1.toString(),
    },
    reference_price: value.price,
    principal_seconds: held,
    units: UNITS,
    measured_from: isoTime(moments[0]!.time),
    measured_to: isoTime(last.time),
    liquidity: last.liquidity.toString(),
    other_ranges: others,
    uncollected_fees: open
      ? `Not counted. ${ADD_UNCOLLECTED} If that read's liquidity differs from liquidity here, the events trail the chain: call get_position again.`
      : `The position is closed, and a withdrawal normally collects every fee, so apr_from_collected_fees is its fee APR over its life. Only if the current-state read still shows fees0 or fees1 above 0: ${ADD_UNCOLLECTED}`,
  };
}

/**
 * The fee APR of the position in `poolId` and `bounds` that `events` (a
 * `position_history.events` list) belongs to. `liquidity` and `sqrtRatio`
 * are the indexed position's liquidity and its pool's current sqrt price as
 * a 128.128 fixed point number; `now` is Unix seconds.
 */
export function positionFeeApr(input: {
  events: unknown;
  /** Undefined when the position's pool key could not be encoded. */
  poolId: bigint | undefined;
  bounds: PositionBounds;
  liquidity: unknown;
  sqrtRatio: unknown;
  now: number;
}): PositionFeeApr {
  if (input.poolId === undefined) return unavailable("unknown_pool");
  const history = feeHistory(
    ownEvents(input.events, input.poolId, input.bounds),
  );
  if (!history) return unavailable("incomplete_events");
  const last = history.changes.at(-1);
  if (!last) return unavailable("no_deposit");
  if (integer(input.liquidity) !== last.liquidity) {
    return unavailable("events_trail_position");
  }
  const moments = knownMoments(
    history.changes,
    integer(input.sqrtRatio),
    input.now,
  );
  if (!moments) return unavailable("no_pool_price");
  return measured(
    history,
    moments,
    input.bounds,
    otherRanges(input.events, input.poolId, input.bounds),
  );
}

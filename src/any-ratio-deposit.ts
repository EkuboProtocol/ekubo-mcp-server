import { EVM_MAX_TICK, EVM_MIN_TICK, toSqrtRatio } from "@ekubo/sdk";
import {
  type Address,
  decodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  parseAbi,
  stringToHex,
} from "viem";
import {
  amountsAfterSwap,
  type PairAmounts,
  planRatioSwap,
  poolPrice,
  type PoolInput,
  priceDifferenceBps,
  type PriceFraction,
  type RangePrices,
  type RatioSwap,
  type PoolSnapshot,
  settleRatioSwap,
  sqrtPriceAfterInputs,
  swapPrice,
} from "./any-ratio-math.js";
import { canUseYulRouter } from "./contracts.js";
import {
  canCheckPoolPrice,
  type DepositBounds,
  depositBounds,
  lossIfPriceMovesTo,
  trimToRatio,
} from "./deposit-bounds.js";
import {
  type CandidateFailure,
  type Env,
  type ExecutableSwap,
  executableSwaps,
  getTokens,
  indicativeSwap,
  type QuoteCandidate,
  ServiceError,
  ZERO_X_NATIVE_TOKEN,
} from "./core.js";
import {
  type ExecutionPlanStepInput,
  executionPlanFromSteps,
  type SimulationFailurePolicy,
  transactionIdentity,
} from "./execution-plan.js";
import {
  assertLiquidityExtensionActive,
  assertPoolBounds,
  depositManager,
  indexedSqrtPrice,
  DEPOSIT_FAILURE_POLICY,
  depositProtection,
  depositProtectionNote,
  erc20Approval,
  normalizeAddress,
  positionOwnerValidation,
  positionsDepositSteps,
  uint128,
  V3_CORE_ADDRESS,
  validateBounds,
} from "./liquidity.js";
import { decodePoolConfig, getPool, getPoolLiquidity, uint256 } from "./pools.js";
import { quoteJurisdiction } from "./token-restrictions.js";
import { type EvmQuoterQuote, quoterNodeToHop } from "./yul-router.js";
import { isSettler } from "./zero-x-settler.js";

type Fetcher = typeof fetch;

export interface AnyRatioDepositInput {
  chainId: string;
  sender: string;
  coreAddress: string;
  poolId: string;
  mode: "mint_new" | "add_liquidity";
  tokenId?: string;
  positionsAddress?: string;
  tickLower: number;
  tickUpper: number;
  amount0: string;
  amount1: string;
  swapSlippageBps: number;
  depositSlippageBps: number;
}

interface Validated {
  chainId: string;
  sender: Address;
  coreAddress: Address;
  mode: AnyRatioDepositInput["mode"];
  tokenId: bigint | undefined;
  positionsAddress: Address;
  tickLower: number;
  tickUpper: number;
  amounts: PairAmounts;
  swapSlippageBps: number;
  depositSlippageBps: number;
}

interface TargetPool {
  poolId: string;
  poolKey: { token0: Address; token1: Address; config: Hex };
  decodedConfig: ReturnType<typeof decodePoolConfig>;
  sqrtPrice: bigint;
  tick: number;
  liquidity: bigint;
  range: RangePrices;
}

/** How a swap touches the pool the deposit goes to. */
interface PoolEffect {
  usesPool: "yes" | "no" | "possible" | "unknown";
  /** The indexed price when the move cannot be worked out. */
  sqrtPrice: bigint;
  estimated: boolean;
  /** The price if only `part` of `whole` were swapped along the same route. */
  priceAtShare?: (part: bigint, whole: bigint) => bigint | null;
}

interface FirmSwap extends ExecutableSwap {
  plan: RatioSwap;
  effect: PoolEffect;
  failures: CandidateFailure[];
}

const NATIVE_TOKEN = getAddress("0x0000000000000000000000000000000000000000");
// The same address and code on every chain where the interface offers 0x.
const ALLOWANCE_HOLDER = getAddress(
  "0x0000000000001fF3684f28c67538d4D072C22734",
);
const ALLOWANCE_HOLDER_ABI = parseAbi([
  "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
]);
const SETTLER_ABI = parseAbi([
  "function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
]);
/**
 * 0x's name for Ekubo's v3 pools. It does not say which pools a route fills
 * from or how far it moves them, and a swap that moves the target pool past the
 * deposit's tolerance reverts the plan. Ekubo's own quotes cover those pools
 * and say what goes through each.
 */
const ZERO_X_EKUBO_SOURCE = "Ekubo_V3";
/** From here a price gap or move is worth telling the user about. */
const NOTABLE_BPS = 100;
/** Less accepted price movement than this and ordinary trading can revert it. */
const TIGHT_BPS = 10;

/**
 * Core also stops at boundaries of its tick bitmap and rounds the amount and
 * the fee at each. The estimate leaves those stops out: from this many base
 * units on, a unit or two per stop is a fraction of a basis point.
 */
const TINY_SWAP = 100_000n;

const NOTHING_TO_DEPOSIT =
  "These amounts give no liquidity in this range within deposit_slippage_bps (too few base units to hold that tolerance), or more than a pool can hold. Use other amounts or a different range.";

const FAILURE_POLICY: SimulationFailurePolicy = {
  ...DEPOSIT_FAILURE_POLICY,
  rpc_error: {
    action: "retry_same_plan",
    instruction:
      "The RPC or simulation service failed, not the plan. Retry it once the service recovers, provided the swap quote has not expired.",
  },
  execution_reverted: {
    action: "reprepare_plan",
    instruction:
      "The batch is atomic, so nothing was swapped or deposited. Decode the revert. SqrtRatioLimitWrongDirection means the pool price left the deposit tolerance; DepositFailedDueToSlippage means it moved where these amounts give less than minimum_liquidity, which can be within the tolerance; a revert in the swap step usually means its output fell below the minimum. For these, prepare again for a fresh quote with the same tolerances; only the user can widen either one. For any other revert, check balances and ownership first.",
  },
};

/**
 * One atomic plan that swaps part of the caller's tokens so the rest fits a
 * price range, then deposits both.
 */
export async function prepareAnyRatioDeposit(
  env: Env,
  raw: AnyRatioDepositInput,
  fetcher: Fetcher = fetch,
) {
  const input = validateInput(raw);
  const pool = await targetPool(env, input, raw.poolId, fetcher);
  const swap = await firmSwap(env, input, pool, fetcher);
  const { range, terms } = depositAfter(input, pool, swap);
  if (terms === null) {
    throw new ServiceError(
      "invalid_liquidity",
      NOTHING_TO_DEPOSIT,
    );
  }
  const tokens = await getTokens(
    env,
    {
      tokens: [pool.poolKey.token0, pool.poolKey.token1].map((address) => ({
        chainId: input.chainId,
        address,
      })),
    },
    fetcher,
  );
  return anyRatioResult({ input, pool, swap, range, terms, tokens });
}

/** The deposit a swap leaves room for. Its terms are null when there is none. */
function depositAfter(
  input: Validated,
  pool: TargetPool,
  swap: Omit<FirmSwap, "failures"> | null,
) {
  const range = {
    ...pool.range,
    sqrtPrice: swap?.effect.sqrtPrice ?? pool.sqrtPrice,
  };
  const guaranteed = amountsAfterSwap(input.amounts, swapAmounts(swap, true));
  const terms = depositBounds({
    maximum: trimToRatio(guaranteed, range),
    range,
    toleranceBps: input.depositSlippageBps,
    checksPrice: canCheckPoolPrice(input.chainId, pool.poolKey.config),
  });
  return { range, terms };
}

function validateInput(input: AnyRatioDepositInput): Validated {
  const coreAddress = normalizeAddress(input.coreAddress);
  if (coreAddress !== V3_CORE_ADDRESS) {
    throw new ServiceError(
      "unsupported_core",
      "core_address must be the v3 Core returned by get_position_pool_candidates",
    );
  }
  const positionsAddress = depositManager(input);
  validateBounds(input.tickLower, input.tickUpper);
  const amounts = {
    amount0: uint128(input.amount0, "amount0"),
    amount1: uint128(input.amount1, "amount1"),
  };
  if (amounts.amount0 === 0n && amounts.amount1 === 0n) {
    throw new ServiceError(
      "invalid_amounts",
      "amount0 or amount1 must be positive",
    );
  }
  if ((input.mode === "add_liquidity") !== (input.tokenId !== undefined)) {
    throw new ServiceError(
      "invalid_mode",
      "mint_new must omit token_id; add_liquidity must provide token_id",
    );
  }
  return {
    chainId: input.chainId,
    sender: normalizeAddress(input.sender),
    coreAddress,
    positionsAddress,
    mode: input.mode,
    tokenId:
      input.tokenId === undefined
        ? undefined
        : uint256(input.tokenId, "token_id"),
    tickLower: input.tickLower,
    tickUpper: input.tickUpper,
    amounts,
    swapSlippageBps: input.swapSlippageBps,
    depositSlippageBps: input.depositSlippageBps,
  };
}

async function targetPool(
  env: Env,
  input: Validated,
  poolId: string,
  fetcher: Fetcher,
): Promise<TargetPool> {
  const pool = await getPool(
    env,
    { chainId: input.chainId, coreAddress: input.coreAddress, poolId },
    fetcher,
  );
  assertLiquidityExtensionActive(input.chainId, pool.pool_key.config);
  const decodedConfig = decodePoolConfig(pool.pool_key.config);
  assertPoolBounds(decodedConfig, input.tickLower, input.tickUpper);
  if (pool.pool_state === null) {
    throw new ServiceError(
      "uninitialized_pool",
      "This pool has no indexed price, so a swap cannot be sized for it. For a new pool, swap first if needed, then use prepare_lp_position_deposit with pool_initialized=false and initial_tick.",
    );
  }
  const { sqrt_ratio: sqrtRatio, tick, liquidity } = pool.pool_state;
  const sqrtPrice = indexedSqrtPrice(sqrtRatio);
  return {
    poolId: pool.pool_id,
    poolKey: pool.pool_key,
    decodedConfig,
    sqrtPrice,
    tick: indexedTick(tick),
    liquidity: indexedInteger(liquidity, "liquidity"),
    range: {
      sqrtPrice,
      sqrtPriceLower: toSqrtRatio(input.tickLower, "evm"),
      sqrtPriceUpper: toSqrtRatio(input.tickUpper, "evm"),
    },
  };
}

function indexedInteger(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^(?:[0-9]+|0x[0-9a-fA-F]+)$/.test(value)) {
    throw new ServiceError(
      "invalid_upstream_response",
      `Indexed pool state has no exact ${field}`,
    );
  }
  return BigInt(value);
}

/**
 * The swap to execute, or null when the amounts already fit.
 *
 * Two rounds and no more: an indicative quote at the pool's price shows what
 * the swap really costs and how far it moves the pool, and the firm quote is
 * asked for at the size those imply. What is still off afterwards stays with
 * the sender and is reported.
 */
async function firmSwap(
  env: Env,
  input: Validated,
  pool: TargetPool,
  fetcher: Fetcher,
): Promise<FirmSwap | null> {
  const first = planRatioSwap(input.amounts, pool.range);
  if (first === null) return null;
  const effectOf = poolEffectReader(env, input, pool, fetcher);
  try {
    const indicative = await indicativeSwap(
      env,
      swapIntent(input, pool, first),
      fetcher,
    );
    const plan = resized(input, pool, first, {
      price: swapPrice({
        sellToken0: first.sellToken0,
        sold: indicative.amountIn,
        bought:
          (indicative.amountOut * 10_000n) /
          BigInt(10_000 + input.swapSlippageBps),
      }),
      effect: await effectOf(indicative),
    });
    const intent = {
      ...swapIntent(input, pool, plan),
      sender: input.sender,
      slippageBps: input.swapSlippageBps,
      zeroXSlippagePpm: zeroXSlippage(
        input.swapSlippageBps,
        (indicative.amountOut * plan.amount) /
          (indicative.amountIn || 1n) || 1n,
      ),
    };
    const { swaps, failures } = await executableSwaps(
      env,
      intent,
      (swap) => assertSwapTerms(input, pool, plan, swap),
      fetcher,
    );
    if (swaps.length === 0) {
      throw new ServiceError("quote_unavailable", "No usable quote", failures);
    }
    // The best output is no use when its swap moves the pool to where the
    // amounts it leaves cannot be deposited.
    const unfit: CandidateFailure[] = [];
    for (const swap of swaps) {
      const found = { ...swap, plan, effect: await effectOf(swap.candidate) };
      if (depositAfter(input, pool, found).terms !== null) {
        return { ...found, failures: [...failures, ...unfit] };
      }
      unfit.push({
        source: swap.candidate.source,
        code: "invalid_liquidity",
        message: "What this swap leaves cannot be deposited at the price it moves the pool to",
        retry_recommended: false,
      });
    }
    throw new ServiceError("invalid_liquidity", NOTHING_TO_DEPOSIT);
  } catch (error) {
    throw noSwapError(error);
  }
}

function swapIntent(input: Validated, pool: TargetPool, swap: RatioSwap) {
  const { token0, token1 } = pool.poolKey;
  return {
    chainId: input.chainId,
    tokenIn: swap.sellToken0 ? token0 : token1,
    tokenOut: swap.sellToken0 ? token1 : token0,
    quoteType: "exact_input" as const,
    amount: swap.amount.toString(),
    zeroXExcludedSources: ZERO_X_EKUBO_SOURCE,
    fundsDeposit: true,
  };
}

/**
 * The firm swap's size, from what the indicative one costs and how far it
 * moves the pool. Falls back to the first size when the pool's move cannot be
 * worked out, or leaves nothing to swap: that price only holds after the swap.
 */
function resized(
  input: Validated,
  pool: TargetPool,
  first: RatioSwap,
  learned: { price: PriceFraction; effect: PoolEffect },
): RatioSwap {
  if (learned.price.numerator === 0n || learned.price.denominator === 0n) {
    return first;
  }
  const { priceAtShare, sqrtPrice } = learned.effect;
  return (
    settleRatioSwap(
      input.amounts,
      pool.range,
      learned.price,
      first,
      (amount) => priceAtShare?.(amount, first.amount) ?? sqrtPrice,
    ) ?? first
  );
}

function noSwapError(error: unknown): unknown {
  if (!(error instanceof ServiceError) || error.code !== "quote_unavailable") {
    return error;
  }
  const failures = error.details as CandidateFailure[];
  const retryable = failures.some((failure) => failure.retry_recommended);
  return new ServiceError(
    "quote_unavailable",
    `${
      retryable
        ? "A swap provider failed; retry the same call shortly."
        : "No swap route exists for the amount this deposit needs. Try a smaller amount or a range that needs less of the missing token."
    } Nothing was prepared. To deposit without a swap, use prepare_lp_position_deposit with amounts in the range's ratio.`,
    reportedFailures(failures),
  );
}

/** A timeout's text is the runtime's and adds nothing to its code. */
function reportedFailures(failures: CandidateFailure[]) {
  return failures.map(({ message, ...failure }) =>
    failure.code === "upstream_timeout"
      ? failure
      : { ...failure, message },
  );
}

/** Whether a minimum keeps the output within the tolerance, to the base unit. */
function isWithinSwapTolerance(
  { amountOut }: QuoteCandidate,
  minimumAmountOut: bigint,
  slippageBps: number,
): boolean {
  return (
    minimumAmountOut <= amountOut &&
    minimumAmountOut * 10_000n >= amountOut * BigInt(10_000 - slippageBps)
  );
}

/**
 * What to ask 0x for so that its minimum, which it rounds down, is not below
 * the user's bound: about one base unit of the output less than the tolerance.
 */
function zeroXSlippage(slippageBps: number, amountOut: bigint): bigint {
  const tolerance = BigInt(slippageBps) * 100n;
  const unit = 1n + 1_100_000n / amountOut;
  return tolerance > unit ? tolerance - unit : 0n;
}

/** Why a quote cannot fund a deposit, whatever its minimum. Null if it can. */
function unusableQuote(
  plan: RatioSwap,
  { amountIn, raw, source }: QuoteCandidate,
): string | null {
  if (amountIn !== plan.amount) {
    return `sells ${amountIn} base units instead of the ${plan.amount} asked for`;
  }
  if (source !== "ekubo") return null;
  return allowsPartialFill(raw as EvmQuoterQuote)
    ? "may sell only part of the amount"
    : null;
}

function allowsPartialFill({ splits }: EvmQuoterQuote): boolean {
  return splits.some(({ route }) =>
    route.some((node) => {
      const hop = quoterNodeToHop(node);
      return "allowPartial" in hop && Boolean(hop.allowPartial);
    }),
  );
}

/**
 * Checks that the calldata itself guarantees the minimum the deposit is sized
 * on. Without that, a short swap would let the deposit draw on other funds of
 * the sender's. Ekubo routes are encoded here from the same terms; 0x's come
 * from its API, so they are decoded.
 *
 * A swap that sells less than asked is refused too: what it leaves of the sold
 * token fits neither the deposit nor its approval.
 */
function assertSwapTerms(
  input: Validated,
  pool: TargetPool,
  plan: RatioSwap,
  { candidate, prepared, minimumAmountOut }: ExecutableSwap,
) {
  const { tokenIn, tokenOut } = swapIntent(input, pool, plan);
  const unusable = unusableQuote(plan, candidate);
  if (unusable !== null) {
    throw new ServiceError(
      "swap_terms_mismatch",
      `The ${candidate.source} quote ${unusable}, so it was refused`,
    );
  }
  const matches =
    isWithinSwapTolerance(candidate, minimumAmountOut, input.swapSlippageBps) &&
    (candidate.source === "ekubo" ||
      zeroXTermsMatch({
        chainId: input.chainId,
        sender: input.sender,
        tokenIn,
        tokenOut,
        amount: plan.amount,
        minimumAmountOut,
        to: prepared.transaction.to,
        data: prepared.transaction.data,
        value: BigInt(prepared.transaction.value),
        spender: candidate.approvalSpender,
      }));
  if (!matches) {
    throw new ServiceError(
      "swap_terms_mismatch",
      `The ${candidate.source} transaction does not guarantee the requested amounts, minimum or recipient, so it was refused`,
    );
  }
}

function zeroXTermsMatch(swap: {
  chainId: string;
  sender: Address;
  tokenIn: Address;
  tokenOut: Address;
  amount: bigint;
  minimumAmountOut: bigint;
  to: Address;
  data: Hex;
  value: bigint;
  spender: Address | null;
}): boolean {
  const isNativeInput = swap.tokenIn === NATIVE_TOKEN;
  const outer = decodedArgs(() =>
    decodeFunctionData({ abi: ALLOWANCE_HOLDER_ABI, data: swap.data }),
  );
  const inner =
    outer &&
    decodedArgs(() =>
      decodeFunctionData({ abi: SETTLER_ABI, data: outer[4] }),
    );
  if (!outer || !inner) return false;
  const [operator, token, amount, target] = outer;
  const [slippage] = inner;
  const holders = [swap.to, swap.spender ?? ALLOWANCE_HOLDER];
  const buyToken =
    swap.tokenOut === NATIVE_TOKEN
      ? getAddress(ZERO_X_NATIVE_TOKEN)
      : swap.tokenOut;
  return [
    holders.every((holder) => getAddress(holder) === ALLOWANCE_HOLDER),
    operator === target && isSettler(swap.chainId, target),
    swap.value === (isNativeInput ? swap.amount : 0n),
    // 0x names the zero address for a native sale. Any other token here would
    // let the Settler pull it through a standing allowance.
    token === swap.tokenIn && amount === swap.amount,
    slippage.recipient === swap.sender,
    slippage.buyToken === buyToken,
    slippage.minAmountOut === swap.minimumAmountOut,
  ].every(Boolean);
}

function decodedArgs<T>(decode: () => { args: T }): T | null {
  try {
    return decode().args;
  } catch {
    return null;
  }
}

/**
 * Works out where a swap leaves the target pool. The tick data is fetched once,
 * and only for a swap that goes through the pool.
 */
function poolEffectReader(
  env: Env,
  input: Validated,
  pool: TargetPool,
  fetcher: Fetcher,
) {
  let snapshots: Promise<PoolSnapshot | null> | undefined;
  const unmoved = (usesPool: PoolEffect["usesPool"]): PoolEffect => ({
    usesPool,
    sqrtPrice: pool.sqrtPrice,
    estimated: false,
  });
  return async (candidate: QuoteCandidate): Promise<PoolEffect> => {
    if (candidate.source !== "ekubo") {
      return unmoved(zeroXPoolUse(candidate.raw));
    }
    const inputs = readableRouteInputs(candidate.raw as EvmQuoterQuote, pool);
    if (inputs === null) return unmoved("yes");
    if (inputs.length === 0) return unmoved("no");
    snapshots ??= poolSnapshot(env, input, pool, fetcher);
    const snapshot = await snapshots;
    if (snapshot === null) return unmoved("yes");
    const priceAtShare = (part: bigint, whole: bigint) =>
      sqrtPriceAfterInputs(
        snapshot,
        inputs.map((entry) => ({
          ...entry,
          amount: (entry.amount * part) / whole,
        })),
      );
    const sqrtPrice = priceAtShare(1n, 1n);
    return sqrtPrice === null
      ? unmoved("yes")
      : { usesPool: "yes", sqrtPrice, estimated: true, priceAtShare };
  };
}

type TickChange = PoolSnapshot["ticks"][number];

/** Null when the pool's liquidity by tick cannot be had. */
async function poolSnapshot(
  env: Env,
  input: Validated,
  pool: TargetPool,
  fetcher: Fetcher,
): Promise<PoolSnapshot | null> {
  const { sqrtPrice, tick, liquidity, decodedConfig } = pool;
  if (decodedConfig.pool_type === "concentrated") {
    const ticks = await poolTicks(env, input, pool, fetcher);
    return ticks && { sqrtPrice, tick, liquidity, ticks };
  }
  // Every position has the pool's one range, which the input was checked to be.
  // Core stores all the liquidity whatever the price, and uses it only inside.
  const { tickLower: lower, tickUpper: upper } = input;
  return {
    sqrtPrice,
    tick,
    liquidity: tick >= lower && tick < upper ? liquidity : 0n,
    ticks: [
      { tick: lower, delta: liquidity },
      { tick: upper, delta: -liquidity },
    ],
  };
}

/**
 * The pool's liquidity by tick. Null when it cannot be had: the move is then
 * reported as unknown, and the price check still bounds the deposit.
 */
async function poolTicks(
  env: Env,
  input: Validated,
  pool: TargetPool,
  fetcher: Fetcher,
) {
  const { liquidity_deltas: deltas } = await getPoolLiquidity(
    env,
    {
      chainId: input.chainId,
      coreAddress: input.coreAddress,
      poolId: pool.poolId,
    },
    fetcher,
  ).catch(() => ({ liquidity_deltas: [null] }));
  const ticks = deltas.map(liquidityChange);
  return ticks.every((entry) => entry !== null)
    ? ticks.sort((a, b) => a.tick - b.tick)
    : null;
}

function liquidityChange(entry: unknown): TickChange | null {
  const { tick, net_liquidity_delta_diff: delta } = (entry ?? {}) as Record<
    string,
    unknown
  >;
  return isTick(tick, EVM_MIN_TICK) && /^-?[0-9]+$/.test(String(delta))
    ? { tick: Number(tick), delta: BigInt(String(delta)) }
    : null;
}

/** The API gives ticks as numbers; decimal strings are taken too. */
function isTick(value: unknown, lowest: number) {
  return (
    /^-?[0-9]+$/.test(String(value)) &&
    Number(value) >= lowest &&
    Number(value) <= EVM_MAX_TICK
  );
}

function indexedTick(value: unknown): number {
  // A swap to the lowest price leaves the pool one tick below the lowest.
  if (!isTick(value, EVM_MIN_TICK - 1)) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Indexed pool state has no usable tick",
    );
  }
  return Number(value);
}

/** 0x names the venues it fills from, not the pools. */
function zeroXPoolUse(raw: unknown): PoolEffect["usesPool"] {
  const fills = (raw as { route?: { fills?: ({ source?: unknown } | null)[] } })?.route
    ?.fills;
  if (!Array.isArray(fills)) return "unknown";
  const venues = fills.map((fill) => fill?.source);
  if (venues.some((venue) => /ekubo/i.test(String(venue)))) return "possible";
  return venues.every((venue) => typeof venue === "string") ? "no" : "unknown";
}

interface HopAccounting {
  token_in: string;
  amount_in: string;
  components?: { kind: string; token: string; amount: string }[];
}

/**
 * What an Ekubo route puts into the pool, after fees. Null when the route uses
 * the pool but the quote does not say with how much.
 */
function routeInputs(
  quote: EvmQuoterQuote,
  pool: TargetPool,
): PoolInput[] | null {
  const inputs = quote.splits.flatMap((split) => {
    const accounting = (split as { hop_accounting?: HopAccounting[] })
      .hop_accounting;
    return split.route.flatMap((node, index) =>
      node.swap !== undefined && isSamePool(node.swap.pool_key, pool)
        ? [hopInput(accounting?.[index], pool)]
        : [],
    );
  });
  return inputs.every((entry) => entry !== null) ? inputs : null;
}

/** `routeInputs`, with accounting that cannot be read taken as missing. */
function readableRouteInputs(quote: EvmQuoterQuote, pool: TargetPool) {
  try {
    return routeInputs(quote, pool);
  } catch {
    return null;
  }
}

function isSamePool(
  key: { token0: string; token1: string; config: string },
  { poolKey }: TargetPool,
) {
  return (["token0", "token1", "config"] as const).every(
    (field) => BigInt(key[field]) === BigInt(poolKey[field]),
  );
}

function hopInput(
  hop: HopAccounting | undefined,
  pool: TargetPool,
): PoolInput | null {
  if (hop === undefined) return null;
  const fees = (hop.components ?? [])
    .filter(({ token }) => BigInt(token) === BigInt(hop.token_in))
    .reduce((total, { amount }) => total + BigInt(amount), 0n);
  return {
    isToken1: BigInt(hop.token_in) === BigInt(pool.poolKey.token1),
    amount: BigInt(hop.amount_in) - fees,
  };
}

function swapAmounts(swap: Omit<FirmSwap, "failures"> | null, isMinimum: boolean) {
  return (
    swap && {
      sellToken0: swap.plan.sellToken0,
      sold: swap.candidate.amountIn,
      bought: isMinimum ? swap.minimumAmountOut : swap.candidate.amountOut,
    }
  );
}

interface Prepared {
  input: Validated;
  pool: TargetPool;
  swap: FirmSwap | null;
  /** The range at the price the deposit is expected to meet. */
  range: RangePrices;
  terms: DepositBounds;
  tokens: unknown;
}

function anyRatioResult(prepared: Prepared) {
  const { input, pool, swap, terms } = prepared;
  const { positionsAddress } = input;
  const steps: ExecutionPlanStepInput[] = [
    ...swapSteps(input.chainId, swap),
    ...positionsDepositSteps({
      chainId: input.chainId,
      positionsAddress,
      tokenId: input.tokenId,
      poolKey: pool.poolKey,
      tickLower: input.tickLower,
      tickUpper: input.tickUpper,
      bounds: terms,
    }),
  ];
  const action =
    input.mode === "mint_new"
      ? "ekubo_any_ratio_mint_lp_position"
      : "ekubo_any_ratio_add_lp_liquidity";
  const request = {
    chain_id: input.chainId,
    sender: input.sender,
    core_address: input.coreAddress,
    pool_id: pool.poolId,
    mode: input.mode,
    token_id: input.tokenId?.toString() ?? null,
    bounds: { lower: input.tickLower, upper: input.tickUpper },
    amount0: input.amounts.amount0.toString(),
    amount1: input.amounts.amount1.toString(),
    swap_slippage_bps: input.swapSlippageBps,
    deposit_slippage_bps: input.depositSlippageBps,
  };
  const isAtomic = steps.length > 1;
  const jurisdiction = anyRatioJurisdiction(input, pool, swap);
  return {
    schema_version: "1",
    jurisdiction,
    action,
    plan_id: keccak256(
      stringToHex(
        JSON.stringify({
          action,
          request,
          steps: steps.map((step) => transactionIdentity(step.transaction)),
        }),
      ),
    ),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request,
    terms: anyRatioTerms(prepared),
    pool: {
      pool_key: pool.poolKey,
      decoded_config: pool.decodedConfig,
      indexed_state_cache_max_age_seconds: 180,
    },
    tokens: prepared.tokens,
    positions_manager: {
      address: positionsAddress,
      contract: "Positions",
      resource_uri: `ekubo://contracts/evm/${input.chainId}/${positionsAddress}`,
    },
    onchain_validation: {
      owner: positionOwnerValidation(
        input.chainId,
        positionsAddress,
        input.sender,
        input.tokenId,
      ),
      exact_transaction_simulation_required: true,
    },
    execution_plan: {
      ...executionPlanFromSteps({
        chainId: input.chainId,
        sender: input.sender,
        steps,
        atomicBatchRequired: isAtomic,
        simulationFailurePolicy: FAILURE_POLICY,
      }),
      extensions: { "ekubo.jurisdiction": jurisdiction },
    },
    atomicity: atomicity(prepared, isAtomic),
    wallet_handoff: {
      instruction:
        "Show the user terms and warnings, then pass execution_plan_reference unchanged as the wallet's reference argument for simulation and authorization. Prepare again after a revert, an expired quote or any changed input; never edit the plan.",
    },
  };
}

function swapSteps(
  chainId: string,
  swap: FirmSwap | null,
): ExecutionPlanStepInput[] {
  if (swap === null) return [];
  return [
    ...swap.prepared.approvals.map((transaction) => ({
      kind: "approval" as const,
      transaction,
    })),
    { kind: "execution", transaction: swap.prepared.transaction },
    ...swapAllowanceCleanup(chainId, swap),
  ];
}

/**
 * AllowanceHolder takes the amount sold as a limit, so a Settler that needs less
 * for the minimum output would leave the rest approved. Ekubo's router takes
 * exactly what it is approved for, as routes that may fill in part are refused.
 * An allowance the sender already had is theirs to keep or revoke.
 */
function swapAllowanceCleanup(
  chainId: string,
  { candidate, prepared }: FirmSwap,
): ExecutionPlanStepInput[] {
  if (candidate.source !== "0x") return [];
  return prepared.approvals.slice(-1).map(({ to }) => ({
    kind: "allowance_cleanup",
    transaction: erc20Approval(chainId, to, ALLOWANCE_HOLDER, 0n).transaction,
  }));
}

function anyRatioJurisdiction(
  { chainId }: Validated,
  { poolKey: { token0, token1 } }: TargetPool,
  swap: FirmSwap | null,
) {
  return quoteJurisdiction([
    { chainId, token: token0, side: "buy" },
    { chainId, token: token1, side: "buy" },
    ...(swap === null
      ? []
      : [
          {
            chainId,
            token: swap.plan.sellToken0 ? token0 : token1,
            side: "sell" as const,
          },
        ]),
  ]);
}

function anyRatioTerms(prepared: Prepared) {
  const { input, pool, swap, range, terms } = prepared;
  const expected = amountsAfterSwap(input.amounts, swapAmounts(swap, false));
  const moved = priceDifferenceBps(
    poolPrice(range.sqrtPrice),
    poolPrice(pool.sqrtPrice),
  );
  const executed = swapAmounts(swap, false);
  const gap =
    executed &&
    priceDifferenceBps(poolPrice(range.sqrtPrice), swapPrice(executed));
  return {
    swap: swap && swapTerms(input, pool, swap),
    pool_price: {
      swap_uses_target_pool: swap?.effect.usesPool ?? "no",
      expected_move_from_swap_bps:
        swap === null || swap.effect.usesPool === "no"
          ? 0
          : swap.effect.estimated
            ? moved
            : null,
      expected_sqrt_ratio: range.sqrtPrice.toString(),
      above_swap_price_bps: gap,
    },
    deposit: {
      expected_amount0: terms.expected.amount0.toString(),
      expected_amount1: terms.expected.amount1.toString(),
      maximum_amount0: terms.maximum.amount0.toString(),
      maximum_amount1: terms.maximum.amount1.toString(),
      expected_liquidity: terms.expectedLiquidity.toString(),
      slippage_bps: input.depositSlippageBps,
      ...depositProtection(terms),
    },
    expected_left_with_sender: {
      amount0: (expected.amount0 - terms.expected.amount0).toString(),
      amount1: (expected.amount1 - terms.expected.amount1).toString(),
    },
    notes: [
      ...swapNotes(swap),
      depositProtectionNote(terms),
    ],
    warnings: warnings(prepared, moved, gap),
  };
}

function swapNotes(swap: FirmSwap | null): string[] {
  if (swap === null) return [];
  return [
    "Front-running the swap can cost up to swap.slippage_bps of its output, on top of the deposit's worst_case_loss_bps.",
    "The deposit is sized on swap.minimum_received; anything received above it, up to swap.expected_received, stays with the sender.",
    ...(swapFees(swap.candidate) === null
      ? [
          "The provider's list of fees could not be read. The amounts are already net of any fees.",
        ]
      : []),
    ...(swap.candidate.source === "0x"
      ? [
          `amount_sold is the most 0x can take. If it takes less, the rest stays with the sender.${
            swap.prepared.approvals.length > 0
              ? " The approval this plan makes for it is cleared after the swap."
              : ""
          }`,
          "0x keeps output above its quote and states no expiry here; some of its quotes last only about a minute, so simulate promptly.",
        ]
      : []),
  ];
}

function swapTerms(input: Validated, pool: TargetPool, swap: FirmSwap) {
  const { candidate, prepared } = swap;
  const { tokenIn, tokenOut } = swapIntent(input, pool, swap.plan);
  const fees = swapFees(candidate);
  return {
    source: candidate.source,
    sell_token: tokenIn,
    buy_token: tokenOut,
    amount_sold: candidate.amountIn.toString(),
    expected_received: candidate.amountOut.toString(),
    minimum_received: swap.minimumAmountOut.toString(),
    slippage_bps: input.swapSlippageBps,
    price_impact: prepared.priceImpact,
    fees_included_in_amounts: fees?.length === 0 ? null : fees,
    estimated_gas: prepared.estimatedRouteGas,
    quote_expiry_timestamp: prepared.quoteExpiryTimestamp,
    unavailable_sources: reportedFailures(swap.failures),
  };
}

/**
 * Fees the provider itemizes, by kind and token. Null when its list cannot be
 * read: the amounts are net of them, so that is no reason to refuse the swap.
 */
function swapFees(candidate: QuoteCandidate) {
  try {
    return itemizedFees(candidate);
  } catch {
    return null;
  }
}

function itemizedFees(candidate: QuoteCandidate) {
  const listed =
    candidate.source === "ekubo"
      ? (candidate.raw as EvmQuoterQuote).splits.flatMap((split) =>
          (
            (split as { hop_accounting?: HopAccounting[] }).hop_accounting ?? []
          ).flatMap((hop) => hop.components ?? []),
        )
      : Object.entries(
          (candidate.raw as { fees?: Record<string, unknown> }).fees ?? {},
        ).flatMap(([kind, fee]) => itemizedFee(kind, fee));
  const totals = new Map<string, { kind: string; token: string; amount: bigint }>();
  for (const { kind, token, amount } of listed) {
    const key = `${kind}:${token.toLowerCase()}`;
    const total = totals.get(key) ?? { kind, token: getAddress(token), amount: 0n };
    totals.set(key, { ...total, amount: total.amount + BigInt(amount) });
  }
  return [...totals.values()]
    .filter(({ amount }) => amount > 0n)
    .map((fee) => ({ ...fee, amount: fee.amount.toString() }));
}

function itemizedFee(kind: string, fee: unknown) {
  const { token, amount } = (fee ?? {}) as { token?: unknown; amount?: unknown };
  return typeof token === "string" && typeof amount === "string"
    ? [{ kind, token, amount }]
    : [];
}

function warnings(
  prepared: Prepared,
  moved: number,
  gap: number | null,
): string[] {
  const { swap, terms } = prepared;
  const { down, up } = terms.acceptedMoveBps;
  const isTight = [down, up].some(
    (move) => move !== null && Math.abs(move) < TIGHT_BPS,
  );
  return [
    ...(gap !== null && Math.abs(gap) >= NOTABLE_BPS
      ? [
          `The pool price is ${Math.abs(gap)} bps ${gap > 0 ? "above" : "below"} the swap's price. If the swap's price is the market's, the deposit is made at a price others can trade against. Tell the user before continuing.`,
        ]
      : []),
    ...(Math.abs(moved) >= NOTABLE_BPS
      ? [
          `The swap itself is expected to move this pool's price by ${moved} bps, and the deposit is made at the moved price. If trading brings the price back, the deposit loses about ${lossIfPriceMovesTo(prepared.pool.sqrtPrice, prepared.range)} bps on top of the swap's own price impact; worst_case_loss_bps does not include either. A smaller amount or a deeper pool avoids it.`,
        ]
      : []),
    ...unknownMoveWarning(swap?.effect),
    ...tinySwapWarning(swap),
    ...leftoverWarning(prepared),
    ...(isTight
      ? [
          "The pool price is close to the end of the range, so even a small move on one side reverts the plan. Prepare again if it does.",
        ]
      : []),
  ];
}

function leftoverWarning({ input, swap, range, terms }: Prepared): string[] {
  const price = poolPrice(range.sqrtPrice);
  const valueOf = ({ amount0, amount1 }: PairAmounts) =>
    (amount0 * price.numerator) / price.denominator + amount1;
  const held = valueOf(amountsAfterSwap(input.amounts, swapAmounts(swap, false)));
  if (held === 0n) return [];
  const leftBps = Number(
    ((held - valueOf(terms.expected)) * 1_000_000n) / held,
  ) / 100;
  return leftBps < NOTABLE_BPS + input.swapSlippageBps
    ? []
    : [
        `About ${leftBps} bps of the value is expected to stay in the wallet undeposited. See expected_left_with_sender.`,
      ];
}

function tinySwapWarning(swap: FirmSwap | null): string[] {
  return swap?.effect.estimated && swap.plan.amount < TINY_SWAP
    ? [
        `The swap is only ${swap.plan.amount} base units. Core's rounding by single units can then move the pool's price further from the estimate than the deposit tolerance, and the whole plan reverts. A larger amount avoids it.`,
      ]
    : [];
}

function unknownMoveWarning(effect: PoolEffect | undefined): string[] {
  if (effect === undefined || effect.usesPool === "no" || effect.estimated) {
    return [];
  }
  const use =
    effect.usesPool === "yes" ? "trades through" : "may trade through";
  return [
    `The swap ${use} the target pool, and how far that moves its price is not known. If it is more than the deposit tolerance the whole plan reverts.`,
  ];
}

/** What to do in a wallet that cannot run every step or none. */
function atomicity(
  { input, pool, swap }: Prepared,
  isAtomic: boolean,
) {
  if (!isAtomic || swap === null) {
    return { required: isAtomic, separate_swap: null };
  }
  const { tokenIn, tokenOut, amount } = swapIntent(input, pool, swap.plan);
  const boughtSide = swap.plan.sellToken0 ? "amount1" : "amount0";
  return {
    required: true,
    separate_swap: {
      instruction:
        "Only for a wallet that can run step 2's deposit as an atomic batch but cannot include this swap in one. A wallet with no atomic batches cannot deposit safely: do not swap, and tell the user. Never send this plan's steps one by one. Swap with step 1 and wait for its receipt, measure how much buy_token the sender's balance rose, then prepare step 2 with that measured amount and the unsold remainder, keeping native gas aside. 0x's minimum in step 1 can be under slippage_bps by less than one base unit.",
      steps: [
        {
          tool: "get_quotes_with_plans",
          arguments: {
            chain_id: input.chainId,
            token_in: tokenIn,
            token_out: tokenOut,
            quote_type: "exact_input",
            amount,
            sender: input.sender,
            slippage_bps: input.swapSlippageBps,
          },
        },
        {
          tool: "prepare_lp_position_deposit",
          arguments_template: {
            chain_id: input.chainId,
            sender: input.sender,
            core_address: input.coreAddress,
            pool_id: pool.poolId,
            mode: input.mode,
            ...(input.tokenId === undefined
              ? {}
              : {
                  token_id: input.tokenId.toString(),
                  positions_address: input.positionsAddress,
                }),
            tick_lower: input.tickLower,
            tick_upper: input.tickUpper,
            ...sequentialMaxima(input, swap, boughtSide),
            slippage_bps: input.depositSlippageBps,
          },
        },
      ],
    },
  };
}

function sequentialMaxima(
  { amounts }: Validated,
  { candidate }: FirmSwap,
  boughtSide: "amount0" | "amount1",
) {
  const soldSide = boughtSide === "amount0" ? "amount1" : "amount0";
  return {
    [`max_${soldSide}`]: (amounts[soldSide] - candidate.amountIn).toString(),
    [`max_${boughtSide}`]: `<${amounts[boughtSide]} plus the measured amount received>`,
  };
}

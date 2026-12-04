import { encodeFunctionData, parseAbi, zeroAddress, type Abi, type Address } from "viem";
import { z } from "zod";
import { readCallsBundle, type ReadCall } from "./abi-decode.js";
import { ServiceError } from "./core.js";
import { catalogSummary } from "./mcp-catalog.js";
import {
  CHECKS_RULE,
  CURVE_CHAIN_ID,
  CURVE_DEPLOYMENT,
  CURVE_GAUGE_ABI,
  CURVE_POOL_ABI,
  LP_DECIMALS,
  MAX_GAUGE_REWARDS,
  TWOCRYPTO_NG_VERSIONS,
  addressInput,
  chainInput,
  poolReads,
  read,
  supportedPool,
  type CurvePoolType,
  type Fetcher,
} from "./curve.js";
import {
  decodedString,
  decodedStrings,
  decodeWalletResults,
  requireChecks,
  walletResultsInput,
  type DecodedResults,
  type WalletResults,
} from "./curve-results.js";
import type { ExecutionPlanStepInput } from "./execution-plan.js";
import { quoteJurisdiction, type AssetSide } from "./token-restrictions.js";
import { erc20ApprovalTransaction, preparedTransaction, preparedUiAction } from "./ui-actions.js";

/**
 * Curve preparation tools. The server holds no RPC, and Curve's API is
 * discovery input only, so every tool takes two calls. The first returns a
 * read bundle for the user's own wallet: the pinned factory's record of the
 * pool (coins, gauge, implementation or version) plus any quote
 * (calc_token_amount, calc_withdraw_one_coin or the pool balances). The second
 * call carries the wallet's raw results back (or, from older clients, values
 * decoded by the agent); the server decodes them, refuses to build a plan
 * unless every check holds and the factory record matches the pool it is
 * about to target, then applies slippage_bps itself so an agent never decodes
 * an ABI word or computes a minimum.
 */

// Overloaded Vyper entry points are encoded with the explicit-receiver form.
const STABLE_NG_ABI = parseAbi([
  "function add_liquidity(uint256[] _amounts,uint256 _min_mint_amount,address _receiver) returns (uint256)",
  "function calc_token_amount(uint256[] _amounts,bool _is_deposit) view returns (uint256)",
  "function remove_liquidity(uint256 _burn_amount,uint256[] _min_amounts,address _receiver) returns (uint256[])",
  "function remove_liquidity_one_coin(uint256 _burn_amount,int128 i,uint256 _min_received,address _receiver) returns (uint256)",
  "function calc_withdraw_one_coin(uint256 _burn_amount,int128 i) view returns (uint256)",
  "function balances(uint256 i) view returns (uint256)",
]);

const TWOCRYPTO_NG_ABI = parseAbi([
  "function add_liquidity(uint256[2] amounts,uint256 min_mint_amount,address receiver) returns (uint256)",
  "function calc_token_amount(uint256[2] amounts,bool deposit) view returns (uint256)",
  "function remove_liquidity(uint256 _amount,uint256[2] min_amounts,address receiver) returns (uint256[2])",
  "function remove_liquidity_one_coin(uint256 token_amount,uint256 i,uint256 min_amount,address receiver) returns (uint256)",
  "function calc_withdraw_one_coin(uint256 token_amount,uint256 i) view returns (uint256)",
  "function balances(uint256 i) view returns (uint256)",
]);

const GAUGE_WRITE_ABI = parseAbi([
  "function deposit(uint256 _value)",
  "function withdraw(uint256 _value)",
  "function claim_rewards()",
]);
const MINTER_ABI = parseAbi(["function mint(address gauge_addr)"]);
const ZAP_ABI = parseAbi([
  "function deposit_and_stake(address deposit,address lp_token,address gauge,uint256 n_coins,address[] coins,uint256[] amounts,uint256 min_mint_amount,bool use_underlying,bool use_dynarray,address pool) payable",
]);
const GAUGE_CONTROLLER_ABI = parseAbi(["function gauge_types(address _addr) view returns (int128)"]);
const ERC20_READ_ABI = parseAbi(["function balanceOf(address _owner) view returns (uint256)"]);
const NATIVE_SENTINEL = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const BPS = 10_000n;
/** Same ceiling as the Uniswap quote tools; higher values leave almost no minimum. */
const MAX_SLIPPAGE_BPS = 1_000;

// ---------------------------------------------------------------------------
// Inputs

const baseUnits = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/, "must be a decimal integer string in base units")
  // Zod runs refinements after a failed regex too, so the parse is guarded.
  .refine((value) => !/^\d+$/.test(value) || BigInt(value) < 1n << 256n, "must fit uint256");
const positiveBaseUnits = baseUnits.refine((value) => value !== "0", "must be positive");
const slippageInput = z
  .number()
  .int()
  .min(0)
  .max(MAX_SLIPPAGE_BPS)
  .describe("Whole bps below the wallet-quoted output, applied exactly (rounded down); 10 = 0.1%. No default");
const senderInput = addressInput.describe("Wallet that signs and receives");
const poolInput = addressInput.describe("stable-ng or twocrypto-ng pool from get_curve_pools");

const confirmationFields = {
  factory_coins: z.array(addressInput).min(2).max(8),
  factory_gauge: addressInput,
  factory_implementation: addressInput.optional().describe("stable-ng"),
  pool_version: z.string().max(32).optional().describe("twocrypto-ng"),
};
const CONFIRMATION = "Legacy alternative to results, from quote_query.resume.decoded_arguments";
const resultsInput = walletResultsInput
  .optional()
  .describe("Omit first; then the wallet_batch_eth_call results array, unchanged and undecoded");
// Legacy inputs are summarised in the catalog; the server still validates every field.
const confirmationInput = catalogSummary(
  z.object(confirmationFields),
  "{factory_coins, factory_gauge, factory_implementation | pool_version}",
)
  .optional()
  .describe(CONFIRMATION);
const claimConfirmationInput = catalogSummary(
  z.object({
    ...confirmationFields,
    reward_tokens: z.array(addressInput).max(MAX_GAUGE_REWARDS).optional().describe("reward_token_0..reward_count-1"),
  }),
  "{factory_coins, factory_gauge, factory_implementation | pool_version, reward_tokens}",
)
  .optional()
  .describe(CONFIRMATION);
type Confirmation = z.output<typeof claimConfirmationInput>;

export const prepareCurveDepositSchema = z.object({
  chain_id: chainInput,
  pool: poolInput,
  sender: senderInput,
  amounts: z
    .array(baseUnits)
    .min(2)
    .max(8)
    .describe("Base units per coin in get_curve_pool coins order; 0 skips a coin"),
  slippage_bps: slippageInput,
  stake: z
    .boolean()
    .default(false)
    .describe("Also stake all the new LP in the gauge, through Curve's deposit-and-stake zap; only staked LP earns CRV and gauge rewards"),
  results: resultsInput,
  quoted_lp_amount: baseUnits.optional().describe("Legacy alternative to results: decoded quoted_lp_amount, LP base units"),
  confirmation: confirmationInput,
});

export const prepareCurveGaugeSchema = z.object({
  chain_id: chainInput,
  pool: poolInput,
  sender: senderInput,
  amount: positiveBaseUnits.describe("LP amount, base units (18 decimals)"),
  results: resultsInput,
  confirmation: confirmationInput,
});

/** The sender's whole unstaked LP balance, read through the wallet's results. */
const STAKE_ALL = "all";

export const prepareCurveGaugeStakeSchema = prepareCurveGaugeSchema.extend({
  amount: z
    .union([positiveBaseUnits, z.literal(STAKE_ALL)])
    .describe('LP amount, base units (18 decimals), or "all" for the sender\'s whole unstaked LP balance, read by the wallet'),
});

export const prepareCurveRewardsClaimSchema = z.object({
  chain_id: chainInput,
  pool: poolInput,
  sender: senderInput,
  crv: z.boolean().default(true).describe("Mint gauge CRV through the Minter"),
  extra_rewards: z.boolean().default(true).describe("Claim the gauge's extra reward tokens"),
  results: resultsInput,
  confirmation: claimConfirmationInput,
});

export const prepareCurveWithdrawSchema = z.object({
  chain_id: chainInput,
  pool: poolInput,
  sender: senderInput,
  lp_amount: positiveBaseUnits.describe("LP to burn, base units (18 decimals)"),
  coin: addressInput.optional().describe("Withdraw only this coin; omit for every coin in proportion"),
  slippage_bps: slippageInput,
  unstake_first: z.boolean().default(false).describe("Unstake lp_amount from the gauge first"),
  results: resultsInput,
  quoted_coin_amount: baseUnits.optional().describe("Legacy, with coin: decoded quoted_coin_amount, base units"),
  quoted_balances: z
    .array(baseUnits)
    .min(2)
    .max(8)
    .optional()
    .describe("Legacy, without coin: decoded quoted_balance_<i> in coin order"),
  quoted_lp_total_supply: baseUnits.optional().describe("Legacy, without coin: decoded lp_total_supply"),
  confirmation: confirmationInput,
});

// ---------------------------------------------------------------------------
// Shared helpers

type PoolContext = Awaited<ReturnType<typeof poolContext>>;

/** Every plan targets the caller's own pool argument; the API entry only supplies its coins and gauge. */
async function poolContext(pool: Address, fetcher: Fetcher) {
  const found = await supportedPool(pool, fetcher, false);
  return {
    type: found.type,
    pool,
    name: found.summary.name,
    coins: found.coins,
    gauge: found.summary.gauge,
  };
}

function notConfirmed(ctx: PoolContext, message: string, mismatched: string[]) {
  return new ServiceError("curve_pool_not_confirmed", `${message} Nothing was prepared.`, {
    pool: ctx.pool,
    argument: "confirmation",
    mismatched,
    retryable: false,
  });
}

function sameAddresses(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value.toLowerCase() === b[index]!.toLowerCase());
}

function confirmationMismatches(ctx: PoolContext, confirmation: NonNullable<Confirmation>): string[] {
  const mismatched: string[] = [];
  if (!sameAddresses(confirmation.factory_coins, ctx.coins)) mismatched.push("factory_coins");
  if (confirmation.factory_gauge !== (ctx.gauge ?? zeroAddress)) mismatched.push("factory_gauge");
  const implementation = CURVE_DEPLOYMENT.stable_ng.plain_implementation;
  if (ctx.type === "stable_ng" && confirmation.factory_implementation !== implementation) {
    mismatched.push("factory_implementation");
  }
  return mismatched;
}

function requireTestedVersion(ctx: PoolContext, version: string | undefined) {
  if (ctx.type !== "twocrypto_ng" || (TWOCRYPTO_NG_VERSIONS as readonly string[]).includes(version ?? "")) return;
  if (version === undefined) throw notConfirmed(ctx, "confirmation.pool_version is missing; copy the decoded pool_version.", ["pool_version"]);
  throw new ServiceError(
    "unsupported_curve_pool_type",
    `Pool ${ctx.pool} is twocrypto-ng ${version}, a build these plans have not been tested against (tested: ${TWOCRYPTO_NG_VERSIONS.join(", ")}). Nothing was prepared; pick another pool.`,
    { pool: ctx.pool, pool_version: version, supported_versions: TWOCRYPTO_NG_VERSIONS, retryable: false },
  );
}

/**
 * The server-enforced half of the on-chain confirmation: no plan is built
 * unless the pinned factory's record, decoded by the user's wallet, names the
 * same coins, gauge and implementation the plan is about to use. Expected
 * values are deliberately not echoed, so a mismatch cannot be "fixed" by copying.
 */
function requireConfirmed(ctx: PoolContext, confirmation: Confirmation) {
  if (confirmation === undefined) {
    throw notConfirmed(
      ctx,
      "confirmation is missing. Call first without results or quoted values, run quote_query.read_calls_reference through wallet_batch_eth_call, and call again with results set to the wallet's results array.",
      ["confirmation"],
    );
  }
  const mismatched = confirmationMismatches(ctx, confirmation);
  if (mismatched.length > 0) {
    throw notConfirmed(
      ctx,
      `The pinned factory's ${mismatched.join(", ")} for ${ctx.pool} do not match the pool Curve's API describes. If they were copied unchanged from the wallet, the API data is wrong: stop and do not act on this pool.`,
      mismatched,
    );
  }
  requireTestedVersion(ctx, confirmation.pool_version);
}

/** Refuses results mixed with the legacy decoded values, before any upstream call. */
function rejectMixedResume(input: { results?: WalletResults }, legacy: Record<string, unknown>) {
  if (input.results === undefined) return;
  const mixed = Object.keys(legacy).filter((key) => legacy[key] !== undefined);
  if (mixed.length === 0) return;
  throw new ServiceError(
    "invalid_input",
    `results replaces ${mixed.join(", ")}; pass either results (preferred) or the decoded values, not both.`,
    { argument: "results", retryable: false },
  );
}

/**
 * Decodes the wallet's results for the quote bundle this tool issued (the
 * pool identity reads plus `quoteCalls`) and refuses unless every check holds.
 */
function confirmedResults(ctx: PoolContext, results: WalletResults, quoteCalls: readonly ReadCall[]): DecodedResults {
  const identity = identityReads(ctx);
  const decoded = decodeWalletResults([...identity.calls, ...quoteCalls], results);
  requireChecks(ctx.pool, identity.checks, decoded);
  return decoded;
}

function confirmationFrom(ctx: PoolContext, decoded: DecodedResults): NonNullable<Confirmation> {
  return {
    factory_coins: decodedStrings(decoded, "factory_coins") as Address[],
    factory_gauge: decodedString(decoded, "factory_gauge") as Address,
    ...(ctx.type === "stable_ng"
      ? { factory_implementation: decodedString(decoded, "factory_implementation") as Address }
      : { pool_version: decodedString(decoded, "pool_version") }),
  };
}

function confirmationOf(ctx: PoolContext, input: { results?: WalletResults; confirmation?: Confirmation }): Confirmation {
  if (input.results === undefined) return input.confirmation;
  return confirmationFrom(ctx, confirmedResults(ctx, input.results, []));
}

function poolAbi(type: CurvePoolType): Abi {
  return type === "stable_ng" ? STABLE_NG_ABI : TWOCRYPTO_NG_ABI;
}

function poolCall(ctx: PoolContext, functionName: string, args: readonly unknown[]) {
  const data = encodeFunctionData({ abi: poolAbi(ctx.type), functionName, args } as never);
  return preparedTransaction(CURVE_CHAIN_ID, ctx.pool, data, 0n);
}

function poolRead(ctx: PoolContext, id: string, functionName: string, args: readonly unknown[]): ReadCall {
  return read(id, ctx.pool, poolAbi(ctx.type), functionName, args);
}

function execution(to: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): ExecutionPlanStepInput {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  return { kind: "execution", transaction: preparedTransaction(CURVE_CHAIN_ID, to, data, 0n) };
}

function approval(token: Address, spender: Address, amount: bigint): ExecutionPlanStepInput {
  return {
    kind: amount === 0n ? "allowance_cleanup" : "approval",
    transaction: erc20ApprovalTransaction(CURVE_CHAIN_ID, token, spender, amount),
  };
}

function requireGauge(ctx: PoolContext, argument: string): Address {
  if (ctx.gauge !== null) return ctx.gauge;
  throw new ServiceError(
    "curve_pool_has_no_gauge",
    `Pool ${ctx.pool} has no gauge, so ${argument} cannot be prepared. Nothing was prepared; deposit or withdraw without staking instead.`,
    { pool: ctx.pool, argument, retryable: false },
  );
}

function minimum(quoted: bigint, slippageBps: number): bigint {
  return (quoted * (BPS - BigInt(slippageBps))) / BPS;
}

/**
 * Curve pools take no deadline, so the minimum is a plan's only protection:
 * a zero quote or a minimum rounded to zero is refused rather than signed.
 */
function guardedMinimum(quoted: bigint, slippageBps: number, argument: string): bigint {
  if (quoted === 0n) {
    throw new ServiceError(
      "invalid_quote",
      `${argument} is 0 for a positive amount, which would leave the plan with no minimum. Re-run the quote and copy the decoded value unchanged; if the pool really quotes 0, do not proceed.`,
      { argument, retryable: false },
    );
  }
  const result = minimum(quoted, slippageBps);
  if (result === 0n) {
    throw new ServiceError(
      "invalid_slippage",
      `slippage_bps ${slippageBps} reduces the minimum from ${argument} to 0, which would leave the plan with no minimum. Lower slippage_bps or use a larger amount.`,
      { argument: "slippage_bps", retryable: false },
    );
  }
  return result;
}

function identityReads(ctx: PoolContext) {
  return poolReads(ctx.type, ctx.pool, ctx.coins, ctx.gauge);
}

function bundle(calls: readonly ReadCall[], from?: Address) {
  return readCallsBundle({
    chainId: CURVE_CHAIN_ID,
    blockParameter: "latest",
    ...(from === undefined ? {} : { from }),
    calls,
  });
}

/** Jurisdiction metadata for every token a Curve result moves. */
function curveJurisdiction(tokens: readonly Address[], side: AssetSide) {
  return quoteJurisdiction([...new Set(tokens)].map((token) => ({ chainId: CURVE_CHAIN_ID, token, side })));
}

function poolBrief(ctx: PoolContext) {
  return {
    pool: ctx.pool,
    name: ctx.name,
    pool_type: ctx.type,
    lp_token: ctx.pool,
    lp_decimals: LP_DECIMALS,
    gauge: ctx.gauge,
    coins: ctx.coins,
  };
}

function decodedOf(id: string) {
  return `<wallet_batch_eth_call result ${id}, decoded>`;
}

/** The resume value for `confirmation`: the factory record the server compares before building a plan. */
function confirmationResume(ctx: PoolContext, rewards = false) {
  return {
    factory_coins: decodedOf("factory_coins"),
    factory_gauge: decodedOf("factory_gauge"),
    ...(ctx.type === "stable_ng"
      ? { factory_implementation: decodedOf("factory_implementation") }
      : { pool_version: decodedOf("pool_version") }),
    ...(rewards ? { reward_tokens: "<decoded reward_token_0 .. reward_token_(reward_count-1), in order>" } : {}),
  };
}

function quotePhase(
  tool: string,
  request: Record<string, unknown>,
  ctx: PoolContext,
  calls: readonly ReadCall[],
  resume: Record<string, unknown>,
  rewards = false,
) {
  const identity = identityReads(ctx);
  return {
    schema_version: "1",
    action: tool.replace(/^prepare_/, ""),
    phase: "quote",
    next_phase: "execute",
    execution_plan_ready: false,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request,
    pool: poolBrief(ctx),
    quote_query: {
      read_calls: bundle([...identity.calls, ...calls]),
      checks: identity.checks,
      resume: {
        tool,
        preserve_original_arguments: true,
        arguments: { results: "<the wallet_batch_eth_call result's results array, unchanged>" },
        instruction:
          "Pass the wallet's results array as a value, without decoding it: this tool decodes every call, runs every check and applies slippage_bps itself. A failed check returns curve_check_failed with each call_id, expected and actual: stop, the pool is not what Curve's API reports.",
        decoded_arguments: { ...resume, confirmation: confirmationResume(ctx, rewards) },
      },
    },
    wallet_handoff: {
      instruction: `Pass quote_query.read_calls_reference unchanged as wallet_batch_eth_call's reference argument, then call ${tool} again with the same arguments plus results: the wallet result's results array. Do not decode results, compute minimums or build calldata yourself.`,
    },
  };
}

const VALIDATE = "Pass onchain_validation.read_calls_reference unchanged as wallet_batch_eth_call's reference argument.";

/** Fresh-quote rule for a plan's validation bundle: a stale quote is wrong in either direction. */
function requoteRule(fresh: string, relayed: string) {
  return `Compare the fresh ${fresh} with ${relayed}: if it differs by more than slippage_bps in either direction, prepare again with the fresh quote. Lower means the plan reverts; far higher means the relayed quote was wrong and the minimum is too loose. Never widen slippage instead.`;
}

const NO_DEADLINE =
  "Curve pools take no deadline: the minimum is the only bound, so simulate immediately before authorizing and re-quote after any revert.";

const STAKED_DEPOSIT_RULE =
  " With stake, the coins are approved to Curve's deposit-and-stake zap, which deposits from itself: a pool that admits only listed depositors reverts with it, so then prepare with stake=false and stake afterwards with prepare_curve_gauge_stake amount \"all\".";

// ---------------------------------------------------------------------------
// Deposit

type DepositInput = z.output<typeof prepareCurveDepositSchema>;

function depositAmounts(input: DepositInput, ctx: PoolContext): bigint[] {
  if (input.amounts.length !== ctx.coins.length) {
    throw new ServiceError(
      "invalid_amounts",
      `amounts has ${input.amounts.length} entries but pool ${ctx.pool} has ${ctx.coins.length} coins; pass one base-unit amount per coin in this order: ${ctx.coins.join(", ")}.`,
      { coins: ctx.coins, retryable: false },
    );
  }
  const amounts = input.amounts.map(BigInt);
  if (amounts.every((amount) => amount === 0n)) {
    throw new ServiceError("invalid_amounts", "amounts must include at least one positive coin amount.", {
      retryable: false,
    });
  }
  if (ctx.coins.some((coin) => coin === NATIVE_SENTINEL)) {
    throw new ServiceError("unsupported_curve_pool_type", `Pool ${ctx.pool} holds native ETH, which these plans do not support.`, {
      pool: ctx.pool,
      retryable: false,
    });
  }
  return amounts;
}

function depositRequest(input: DepositInput, ctx: PoolContext) {
  return {
    chain_id: CURVE_CHAIN_ID,
    pool: ctx.pool,
    sender: input.sender,
    amounts: input.amounts,
    slippage_bps: input.slippage_bps,
    stake: input.stake,
    ...(input.quoted_lp_amount === undefined ? {} : { quoted_lp_amount: input.quoted_lp_amount }),
  };
}

function depositedCoins(ctx: PoolContext, amounts: readonly bigint[]): Address[] {
  return ctx.coins.filter((_, index) => amounts[index]! > 0n);
}

function stakeSteps(ctx: PoolContext, gauge: Address, amount: bigint): ExecutionPlanStepInput[] {
  return [
    approval(ctx.pool, gauge, amount),
    execution(gauge, GAUGE_WRITE_ABI, "deposit", [amount]),
    approval(ctx.pool, gauge, 0n),
  ];
}

/**
 * The exact mint is known only on chain, so a plan of static calls cannot
 * stake it with gauge.deposit. Curve's deposit-and-stake zap adds the
 * liquidity and stakes every LP token it received for the sender in the same
 * call, so nothing is left unstaked.
 */
function zapCall(ctx: PoolContext, gauge: Address, amounts: bigint[], minMint: bigint): ExecutionPlanStepInput {
  return execution(CURVE_DEPLOYMENT.deposit_and_stake_zap, ZAP_ABI, "deposit_and_stake", [
    ctx.pool,
    ctx.pool,
    gauge,
    BigInt(ctx.coins.length),
    ctx.coins,
    amounts,
    minMint,
    false,
    // stable-ng takes a dynamic array; twocrypto-ng takes uint256[2].
    ctx.type === "stable_ng",
    zeroAddress,
  ]);
}

function depositSteps(input: DepositInput, ctx: PoolContext, amounts: bigint[], gauge: Address | null, minMint: bigint) {
  const funded = ctx.coins.flatMap((coin, index) => (amounts[index]! > 0n ? [{ coin, amount: amounts[index]! }] : []));
  const spender = gauge === null ? ctx.pool : CURVE_DEPLOYMENT.deposit_and_stake_zap;
  const call =
    gauge === null
      ? { kind: "execution" as const, transaction: poolCall(ctx, "add_liquidity", [amounts, minMint, input.sender]) }
      : zapCall(ctx, gauge, amounts, minMint);
  return [
    ...funded.map(({ coin, amount }) => approval(coin, spender, amount)),
    call,
    ...funded.map(({ coin }) => approval(coin, spender, 0n)),
  ];
}

function stakeDetails(gauge: Address | null, minMint: bigint) {
  if (gauge === null) {
    return {
      staked_lp: "none",
      unstaked_remainder: "The LP stays in the wallet and earns no CRV or gauge rewards until staked with prepare_curve_gauge_stake (amount \"all\").",
    };
  }
  return {
    staked_lp: "all_minted",
    min_staked_lp_amount: minMint.toString(),
    deposit_and_stake_zap: CURVE_DEPLOYMENT.deposit_and_stake_zap,
    unstaked_remainder: "None: Curve's deposit-and-stake zap stakes every LP token the deposit mints, so the simulation shows the gauge balance rising by the full mint and lp_balance unchanged.",
  };
}

function depositPlan(input: DepositInput, ctx: PoolContext, amounts: bigint[], gauge: Address | null) {
  requireConfirmed(ctx, input.confirmation);
  const quoted = BigInt(input.quoted_lp_amount!);
  const minMint = guardedMinimum(quoted, input.slippage_bps, "quoted_lp_amount");
  const funded = depositedCoins(ctx, amounts);
  const steps = depositSteps(input, ctx, amounts, gauge, minMint);
  const identity = identityReads(ctx);
  const plan = preparedUiAction({
    action: "curve_deposit",
    chainId: CURVE_CHAIN_ID,
    sender: input.sender,
    request: depositRequest(input, ctx),
    steps,
    atomicBatchRequired: true,
    details: {
      protocol: "curve",
      pool: poolBrief(ctx),
      quoted_lp_amount: quoted.toString(),
      min_mint_amount: minMint.toString(),
      slippage_bps: input.slippage_bps,
      ...stakeDetails(gauge, minMint),
      no_deadline: NO_DEADLINE,
    },
    onchainValidation: {
      status: "not_executed",
      read_calls: bundle(
        [
          ...identity.calls,
          poolRead(ctx, "quoted_lp_amount", "calc_token_amount", [amounts, true]),
          ...funded.map((coin, index) => read(`coin_balance_${index}`, coin, ERC20_READ_ABI, "balanceOf", [input.sender])),
        ],
        input.sender,
      ),
      checks: identity.checks,
      instruction: `${VALIDATE} ${CHECKS_RULE} coin_balance_<n> covers the deposited coins in order and must cover each amount. ${requoteRule("quoted_lp_amount", "details.quoted_lp_amount")}${gauge === null ? "" : STAKED_DEPOSIT_RULE}`,
    },
  });
  return { ...plan, jurisdiction: curveJurisdiction(depositedCoins(ctx, amounts), "sell") };
}

function depositQuoteReads(ctx: PoolContext, amounts: bigint[]): ReadCall[] {
  return [poolRead(ctx, "quoted_lp_amount", "calc_token_amount", [amounts, true])];
}

/** The legacy decoded arguments, filled from the wallet's results. */
function depositFromResults(input: DepositInput, ctx: PoolContext, amounts: bigint[]): DepositInput {
  const decoded = confirmedResults(ctx, input.results!, depositQuoteReads(ctx, amounts));
  return {
    ...input,
    quoted_lp_amount: decodedString(decoded, "quoted_lp_amount"),
    confirmation: confirmationFrom(ctx, decoded),
  };
}

export async function prepareCurveDeposit(raw: z.input<typeof prepareCurveDepositSchema>, fetcher: Fetcher = fetch) {
  const input = prepareCurveDepositSchema.parse(raw);
  rejectMixedResume(input, { quoted_lp_amount: input.quoted_lp_amount, confirmation: input.confirmation });
  const ctx = await poolContext(input.pool, fetcher);
  const amounts = depositAmounts(input, ctx);
  const gauge = input.stake ? requireGauge(ctx, "stake") : null;
  if (input.results !== undefined) return depositPlan(depositFromResults(input, ctx, amounts), ctx, amounts, gauge);
  if (input.quoted_lp_amount !== undefined) return depositPlan(input, ctx, amounts, gauge);
  return {
    ...quotePhase(
      "prepare_curve_deposit",
      depositRequest(input, ctx),
      ctx,
      depositQuoteReads(ctx, amounts),
      { quoted_lp_amount: decodedOf("quoted_lp_amount") },
    ),
    jurisdiction: curveJurisdiction(depositedCoins(ctx, amounts), "sell"),
  };
}

// ---------------------------------------------------------------------------
// Gauge stake and unstake

type GaugeInput = z.output<typeof prepareCurveGaugeStakeSchema>;

function lpBalanceRead(ctx: PoolContext, sender: Address): ReadCall {
  return read("lp_balance", ctx.pool, CURVE_POOL_ABI, "balanceOf", [sender]);
}

function requireAllResults(input: GaugeInput) {
  if (input.amount !== STAKE_ALL || input.results !== undefined || input.confirmation === undefined) return;
  throw new ServiceError(
    "invalid_input",
    'amount "all" is read from the wallet: pass results (the wallet_batch_eth_call results array) instead of confirmation.',
    { argument: "results", retryable: false },
  );
}

function nothingToStake(ctx: PoolContext, sender: Address) {
  return new ServiceError(
    "nothing_to_stake",
    `${sender} holds no unstaked LP in ${ctx.pool}, so there is nothing to stake. Nothing was prepared; the LP may already be staked (see gauge_balance from get_curve_position).`,
    { pool: ctx.pool, argument: "amount", lp_balance: "0", retryable: false },
  );
}

/** The confirmation and LP amount, with "all" resolved from the wallet's lp_balance read. */
function resolvedGauge(ctx: PoolContext, input: GaugeInput) {
  if (input.amount !== STAKE_ALL) return { confirmation: confirmationOf(ctx, input), amount: input.amount };
  if (input.results === undefined) return { confirmation: undefined, amount: undefined };
  const decoded = confirmedResults(ctx, input.results, [lpBalanceRead(ctx, input.sender)]);
  const amount = decodedString(decoded, "lp_balance");
  if (amount === "0") throw nothingToStake(ctx, input.sender);
  return { confirmation: confirmationFrom(ctx, decoded), amount };
}

async function gaugeAction(raw: unknown, fetcher: Fetcher, stake: boolean) {
  const input: GaugeInput = (stake ? prepareCurveGaugeStakeSchema : prepareCurveGaugeSchema).parse(raw);
  rejectMixedResume(input, { confirmation: input.confirmation });
  requireAllResults(input);
  const ctx = await poolContext(input.pool, fetcher);
  const gauge = requireGauge(ctx, stake ? "a gauge stake" : "a gauge unstake");
  const tool = stake ? "prepare_curve_gauge_stake" : "prepare_curve_gauge_unstake";
  const request = { chain_id: CURVE_CHAIN_ID, pool: ctx.pool, sender: input.sender, amount: input.amount };
  const jurisdiction = curveJurisdiction([ctx.pool], stake ? "sell" : "buy");
  const resolved = resolvedGauge(ctx, input);
  if (resolved.confirmation === undefined) {
    const reads = input.amount === STAKE_ALL ? [lpBalanceRead(ctx, input.sender)] : [];
    return { ...quotePhase(tool, request, ctx, reads, {}), jurisdiction };
  }
  requireConfirmed(ctx, resolved.confirmation);
  const plan = gaugePlan(ctx, input, gauge, BigInt(resolved.amount!), stake, request);
  return { ...plan, jurisdiction };
}

const STAKE_RULE = "lp_balance must cover amount. If gauge_is_killed is true the gauge earns no CRV: say so before authorizing.";
const STAKE_ALL_RULE =
  ' amount "all" was resolved from lp_balance when the wallet read it (details.lp_amount); LP received after that read stays unstaked, so prepare again if lp_balance has grown.';

function gaugePlan(ctx: PoolContext, input: GaugeInput, gauge: Address, amount: bigint, stake: boolean, request: Record<string, unknown>) {
  const identity = identityReads(ctx);
  const rule = stake ? `${STAKE_RULE}${input.amount === STAKE_ALL ? STAKE_ALL_RULE : ""}` : "gauge_balance must cover amount.";
  return preparedUiAction({
    action: stake ? "curve_gauge_stake" : "curve_gauge_unstake",
    chainId: CURVE_CHAIN_ID,
    sender: input.sender,
    request,
    steps: stake ? stakeSteps(ctx, gauge, amount) : [execution(gauge, GAUGE_WRITE_ABI, "withdraw", [amount])],
    atomicBatchRequired: stake,
    details: { protocol: "curve", pool: poolBrief(ctx), lp_amount: amount.toString(), ...gaugeDetails(stake) },
    onchainValidation: {
      status: "not_executed",
      read_calls: bundle(
        [
          ...identity.calls,
          lpBalanceRead(ctx, input.sender),
          read("gauge_balance", gauge, CURVE_GAUGE_ABI, "balanceOf", [input.sender]),
        ],
        input.sender,
      ),
      checks: identity.checks,
      instruction: `${VALIDATE} ${CHECKS_RULE} ${rule}`,
    },
  });
}

function gaugeDetails(stake: boolean) {
  return stake
    ? { earns: "Staked LP earns CRV (claim with prepare_curve_rewards_claim) and any extra gauge rewards; trading fees still accrue to the LP." }
    : {
        returns_lp_not_coins: "This returns LP to the sender; turn it into coins with prepare_curve_withdraw.",
        rewards_stay_claimable: "Unstaking does not claim; accrued CRV and extra rewards stay claimable with prepare_curve_rewards_claim.",
      };
}

export function prepareCurveGaugeStake(raw: z.input<typeof prepareCurveGaugeStakeSchema>, fetcher: Fetcher = fetch) {
  return gaugeAction(raw, fetcher, true);
}

export function prepareCurveGaugeUnstake(raw: z.input<typeof prepareCurveGaugeSchema>, fetcher: Fetcher = fetch) {
  return gaugeAction(raw, fetcher, false);
}

// ---------------------------------------------------------------------------
// Reward claim

type ClaimInput = z.output<typeof prepareCurveRewardsClaimSchema>;

function claimSteps(input: ClaimInput, gauge: Address): ExecutionPlanStepInput[] {
  return [
    ...(input.crv ? [execution(CURVE_DEPLOYMENT.minter, MINTER_ABI, "mint", [gauge])] : []),
    ...(input.extra_rewards ? [execution(gauge, GAUGE_WRITE_ABI, "claim_rewards")] : []),
  ];
}

/** The gauge's own reward list, read so the claim describes what claim_rewards really pays. */
function rewardListReads(gauge: Address): ReadCall[] {
  return [
    read("reward_count", gauge, CURVE_GAUGE_ABI, "reward_count"),
    ...Array.from({ length: MAX_GAUGE_REWARDS }, (_, index) =>
      read(`reward_token_${index}`, gauge, CURVE_GAUGE_ABI, "reward_tokens", [BigInt(index)]),
    ),
  ];
}

/** Extra reward tokens from the wallet-decoded gauge list; Curve's API list is not used for a plan. */
function confirmedRewards(input: ClaimInput, ctx: PoolContext): Address[] {
  if (!input.extra_rewards) return [];
  const listed = input.confirmation?.reward_tokens;
  if (listed === undefined) {
    throw notConfirmed(
      ctx,
      "confirmation.reward_tokens is missing; with extra_rewards it must carry the decoded reward_token_0 .. reward_token_(reward_count-1).",
      ["reward_tokens"],
    );
  }
  return [...new Set(listed)].filter((token) => token !== zeroAddress);
}

function claimReads(input: ClaimInput, ctx: PoolContext, gauge: Address, rewards: readonly Address[]): ReadCall[] {
  const crv = input.crv
    ? [
        read("claimable_crv", gauge, CURVE_GAUGE_ABI, "claimable_tokens", [input.sender]),
        read("gauge_type", CURVE_DEPLOYMENT.gauge_controller, GAUGE_CONTROLLER_ABI, "gauge_types", [gauge]),
      ]
    : [];
  const extra = input.extra_rewards
    ? [
        ...rewardListReads(gauge),
        ...rewards.map((token) =>
          read(`claimable_reward_${token}`, gauge, CURVE_GAUGE_ABI, "claimable_reward", [input.sender, token]),
        ),
      ]
    : [];
  return [...identityReads(ctx).calls, ...crv, ...extra];
}

/** reward_token_0 .. reward_token_(reward_count-1), decoded from the wallet's results. */
function rewardTokensFrom(ctx: PoolContext, decoded: DecodedResults): Address[] {
  const count = decodedString(decoded, "reward_count");
  if (BigInt(count) > BigInt(MAX_GAUGE_REWARDS)) {
    throw new ServiceError(
      "curve_check_failed",
      `On-chain check failed for ${ctx.pool}: reward_count expected at most ${MAX_GAUGE_REWARDS}, got ${count}. This is not a LiquidityGaugeV6. Nothing was prepared; stop and do not act on this pool.`,
      { pool: ctx.pool, argument: "results", failed_checks: [{ call_id: "reward_count", expected: { at_most: String(MAX_GAUGE_REWARDS) }, actual: count }], retryable: false },
    );
  }
  return Array.from({ length: Number(count) }, (_, index) => decodedString(decoded, `reward_token_${index}`) as Address);
}

function claimFromResults(input: ClaimInput, ctx: PoolContext, reads: readonly ReadCall[]): ClaimInput {
  const decoded = confirmedResults(ctx, input.results!, reads);
  const rewards = input.extra_rewards ? { reward_tokens: rewardTokensFrom(ctx, decoded) } : {};
  return { ...input, confirmation: { ...confirmationFrom(ctx, decoded), ...rewards } };
}

function parseClaim(raw: z.input<typeof prepareCurveRewardsClaimSchema>): ClaimInput {
  const input = prepareCurveRewardsClaimSchema.parse(raw);
  rejectMixedResume(input, { confirmation: input.confirmation });
  if (!input.crv && !input.extra_rewards) {
    throw new ServiceError("invalid_input", "crv and extra_rewards are both false, so there is nothing to claim. Set at least one to true.", {
      retryable: false,
    });
  }
  return input;
}

export async function prepareCurveRewardsClaim(
  raw: z.input<typeof prepareCurveRewardsClaimSchema>,
  fetcher: Fetcher = fetch,
) {
  const parsed = parseClaim(raw);
  const ctx = await poolContext(parsed.pool, fetcher);
  const gauge = requireGauge(ctx, "a reward claim");
  const request = { chain_id: CURVE_CHAIN_ID, pool: ctx.pool, sender: parsed.sender, crv: parsed.crv, extra_rewards: parsed.extra_rewards };
  const reads = parsed.extra_rewards ? rewardListReads(gauge) : [];
  const input = parsed.results === undefined ? parsed : claimFromResults(parsed, ctx, reads);
  if (input.confirmation === undefined) {
    // The received tokens are known only from the gauge's own list, so the
    // jurisdiction block arrives with the plan.
    return quotePhase("prepare_curve_rewards_claim", request, ctx, reads, {}, input.extra_rewards);
  }
  requireConfirmed(ctx, input.confirmation);
  const rewards = confirmedRewards(input, ctx);
  const tokens = [...(input.crv ? [CURVE_DEPLOYMENT.crv] : []), ...rewards];
  const plan = preparedUiAction({
    action: "curve_rewards_claim",
    chainId: CURVE_CHAIN_ID,
    sender: input.sender,
    request,
    steps: claimSteps(input, gauge),
    details: {
      protocol: "curve",
      pool: poolBrief(ctx),
      minter: CURVE_DEPLOYMENT.minter,
      reward_tokens: tokens,
      merkl_rewards_not_included: "Merkl campaigns on this pool are claimed with the merkl tools, not here.",
    },
    onchainValidation: {
      status: "not_executed",
      read_calls: bundle(claimReads(input, ctx, gauge, rewards), input.sender),
      checks: identityReads(ctx).checks,
      instruction: `${VALIDATE} ${CHECKS_RULE} A failing gauge_type read means the gauge is not in the GaugeController and Minter.mint reverts: prepare again with crv=false. If reward_token_0 .. reward_token_(reward_count-1) differ from confirmation.reward_tokens, prepare again with the fresh list. Zero claimable amounts succeed and move nothing, so there is no reason to spend gas on them.`,
    },
  });
  return { ...plan, jurisdiction: curveJurisdiction(tokens, "buy") };
}

// ---------------------------------------------------------------------------
// Withdraw

type WithdrawInput = z.output<typeof prepareCurveWithdrawSchema>;

function coinIndex(input: WithdrawInput, ctx: PoolContext): number | null {
  if (input.coin === undefined) return null;
  const index = ctx.coins.indexOf(input.coin);
  if (index >= 0) return index;
  throw new ServiceError(
    "invalid_coin",
    `coin ${input.coin} is not in pool ${ctx.pool}; pass one of ${ctx.coins.join(", ")}, or omit coin to withdraw every coin.`,
    { coins: ctx.coins, retryable: false },
  );
}

function rejectMismatchedQuote(input: WithdrawInput, index: number | null) {
  const balanced = input.quoted_balances !== undefined || input.quoted_lp_total_supply !== undefined;
  const wrong =
    index === null
      ? input.quoted_coin_amount !== undefined && "quoted_coin_amount needs coin"
      : balanced && "quoted_balances and quoted_lp_total_supply are for a withdrawal without coin";
  if (wrong) throw new ServiceError("invalid_input", `${wrong}; pass only the resume arguments the quote returned.`, { retryable: false });
}

function withdrawRequest(input: WithdrawInput, ctx: PoolContext) {
  // confirmation is compared, not echoed: it must equal the pool brief anyway.
  const request: Partial<WithdrawInput> = { ...input, chain_id: CURVE_CHAIN_ID, pool: ctx.pool };
  delete request.confirmation;
  delete request.results;
  return request;
}

function withdrawQuoteReads(input: WithdrawInput, ctx: PoolContext, index: number | null): ReadCall[] {
  if (index !== null) {
    return [poolRead(ctx, "quoted_coin_amount", "calc_withdraw_one_coin", [BigInt(input.lp_amount), BigInt(index)])];
  }
  // lp_total_supply is already one of the pool identity reads.
  return ctx.coins.map((_, i) => poolRead(ctx, `quoted_balance_${i}`, "balances", [BigInt(i)]));
}

function withdrawResume(ctx: PoolContext, index: number | null): Record<string, unknown> {
  if (index !== null) return { quoted_coin_amount: decodedOf("quoted_coin_amount") };
  return {
    quoted_balances: ctx.coins.map((_, i) => decodedOf(`quoted_balance_${i}`)),
    quoted_lp_total_supply: decodedOf("lp_total_supply"),
  };
}

/**
 * Mirrors each pool's remove_liquidity: amount × balance / supply, rounded
 * down. For twocrypto-ng the share is taken from one wei less LP unless the
 * whole supply goes: v2.0.0 and v2.1.0 pay exactly that, and v2.1.0d and
 * v3.0.0 pay up to one wei more (simulated at block 26559079), so the expected
 * amount is never above what the pool pays.
 */
function balancedAmounts(input: WithdrawInput, ctx: PoolContext): bigint[] {
  const balances = input.quoted_balances!.map(BigInt);
  const supply = BigInt(input.quoted_lp_total_supply!);
  const burn = BigInt(input.lp_amount);
  if (balances.length !== ctx.coins.length || burn > supply) {
    throw new ServiceError(
      "invalid_quote",
      `quoted_balances needs ${ctx.coins.length} entries and lp_amount must not exceed quoted_lp_total_supply. Re-run the quote and copy its values unchanged.`,
      { retryable: false },
    );
  }
  const share = ctx.type === "twocrypto_ng" && burn !== supply ? burn - 1n : burn;
  return balances.map((balance) => (balance * share) / supply);
}

function withdrawMinimums(input: WithdrawInput, ctx: PoolContext, index: number | null) {
  const expected = index === null ? balancedAmounts(input, ctx) : [BigInt(input.quoted_coin_amount!)];
  const argument = (i: number) =>
    index === null ? `the share of quoted_balances[${i}] for lp_amount` : "quoted_coin_amount";
  return {
    expected,
    minimums: expected.map((amount, i) => guardedMinimum(amount, input.slippage_bps, argument(i))),
  };
}

function removeCall(input: WithdrawInput, ctx: PoolContext, index: number | null, minimums: bigint[]) {
  const burn = BigInt(input.lp_amount);
  const transaction =
    index === null
      ? poolCall(ctx, "remove_liquidity", [burn, minimums, input.sender])
      : poolCall(ctx, "remove_liquidity_one_coin", [burn, BigInt(index), minimums[0]!, input.sender]);
  return { kind: "execution" as const, transaction };
}

function withdrawPlan(input: WithdrawInput, ctx: PoolContext, index: number | null, gauge: Address | null) {
  requireConfirmed(ctx, input.confirmation);
  const { expected, minimums } = withdrawMinimums(input, ctx, index);
  const received = index === null ? ctx.coins : [ctx.coins[index]!];
  const identity = identityReads(ctx);
  const holding =
    gauge === null
      ? read("lp_balance", ctx.pool, CURVE_POOL_ABI, "balanceOf", [input.sender])
      : read("gauge_balance", gauge, CURVE_GAUGE_ABI, "balanceOf", [input.sender]);
  const plan = preparedUiAction({
    action: "curve_withdraw",
    chainId: CURVE_CHAIN_ID,
    sender: input.sender,
    request: withdrawRequest(input, ctx),
    steps: [
      ...(gauge === null ? [] : [execution(gauge, GAUGE_WRITE_ABI, "withdraw", [BigInt(input.lp_amount)])]),
      removeCall(input, ctx, index, minimums),
    ],
    atomicBatchRequired: gauge !== null,
    details: {
      protocol: "curve",
      pool: poolBrief(ctx),
      mode: index === null ? "balanced" : "one_coin",
      received_coins: received,
      quoted_amounts: expected.map(String),
      min_amounts: minimums.map(String),
      slippage_bps: input.slippage_bps,
      unstaked_first: gauge !== null,
      no_deadline: NO_DEADLINE,
    },
    onchainValidation: {
      status: "not_executed",
      read_calls: bundle([...identity.calls, holding, ...withdrawQuoteReads(input, ctx, index)], input.sender),
      checks: identity.checks,
      instruction: `${VALIDATE} ${CHECKS_RULE} ${holding.id} must cover lp_amount${gauge === null ? "; if it is short the LP is probably staked, so prepare again with unstake_first=true" : ""}. ${index === null ? requoteRule("quoted_balance_<i> values", "the quoted_balances passed") : requoteRule("quoted_coin_amount", "details.quoted_amounts")}`,
    },
  });
  return { ...plan, jurisdiction: curveJurisdiction(received, "buy") };
}

function withdrawQuoteReady(input: WithdrawInput, index: number | null): boolean {
  if (index !== null) return input.quoted_coin_amount !== undefined;
  return input.quoted_balances !== undefined && input.quoted_lp_total_supply !== undefined;
}

/** The legacy decoded arguments, filled from the wallet's results. */
function withdrawFromResults(input: WithdrawInput, ctx: PoolContext, index: number | null): WithdrawInput {
  const decoded = confirmedResults(ctx, input.results!, withdrawQuoteReads(input, ctx, index));
  const quote =
    index === null
      ? {
          quoted_balances: ctx.coins.map((_, i) => decodedString(decoded, `quoted_balance_${i}`)),
          quoted_lp_total_supply: decodedString(decoded, "lp_total_supply"),
        }
      : { quoted_coin_amount: decodedString(decoded, "quoted_coin_amount") };
  return { ...input, ...quote, confirmation: confirmationFrom(ctx, decoded) };
}

export async function prepareCurveWithdraw(raw: z.input<typeof prepareCurveWithdrawSchema>, fetcher: Fetcher = fetch) {
  const input = prepareCurveWithdrawSchema.parse(raw);
  const { quoted_coin_amount, quoted_balances, quoted_lp_total_supply, confirmation } = input;
  rejectMixedResume(input, { quoted_coin_amount, quoted_balances, quoted_lp_total_supply, confirmation });
  const ctx = await poolContext(input.pool, fetcher);
  const index = coinIndex(input, ctx);
  rejectMismatchedQuote(input, index);
  const gauge = input.unstake_first ? requireGauge(ctx, "unstake_first") : null;
  if (input.results !== undefined) return withdrawPlan(withdrawFromResults(input, ctx, index), ctx, index, gauge);
  if (withdrawQuoteReady(input, index)) return withdrawPlan(input, ctx, index, gauge);
  const received = index === null ? ctx.coins : [ctx.coins[index]!];
  return {
    ...quotePhase(
      "prepare_curve_withdraw",
      withdrawRequest(input, ctx),
      ctx,
      withdrawQuoteReads(input, ctx, index),
      withdrawResume(ctx, index),
    ),
    jurisdiction: curveJurisdiction(received, "buy"),
  };
}

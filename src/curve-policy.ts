import { zeroAddress, type Address } from "viem";
import { z } from "zod";
import { ServiceError } from "./core.js";
import { catalogSummary } from "./mcp-catalog.js";

/**
 * Suggested Cloud Wallet transaction-policy rules for farming one Curve pool
 * unattended. Each rule names the exact ABI signature a prepare_curve_* tool
 * encodes (see curve-prepare.ts); the signatures are written out here, not
 * derived, so the owner reviews plain text and test/curve-policy-endpoint.test.ts
 * fails if a plan's calldata stops matching them, instead of the wallet
 * silently sending every plan to owner review.
 *
 * This module imports nothing from curve.ts: curve.ts imports it, and the
 * deployment addresses arrive as arguments.
 */

const baseUnits = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/, "must be a decimal integer string in base units")
  .refine((value) => !/^\d+$/.test(value) || BigInt(value) < 1n << 256n, "must fit uint256");

export const policyCapsInput = catalogSummary(
  z.object({
    max_coin_amounts: z.array(baseUnits).min(2).max(8),
    max_lp_amount: baseUnits,
  }),
  "{max_coin_amounts: per-call cap per coin, base units, coins order; max_lp_amount: per-call LP cap, base units}",
)
  .optional()
  .describe("With results, also return suggested_policy_rules: Cloud Wallet allow rules for automated farming of this pool");

export type PolicyCaps = NonNullable<z.output<typeof policyCapsInput>>;

export type CurvePolicyPool = {
  type: "stable_ng" | "twocrypto_ng";
  pool: Address;
  coins: readonly Address[];
  gauge: Address | null;
};

export type CurvePolicyDeployment = { minter: Address; deposit_and_stake_zap: Address };

type Predicate = Record<string, unknown> | "any_value";
export type PolicyRule = {
  effect: "allow";
  label: string;
  to: Predicate;
  native_value: Predicate;
  calldata: Predicate;
};

/** Signatures as each pool type's encoder writes them; argument names are this module's own. */
const POOL_SIGNATURES = {
  stable_ng: {
    add_liquidity: "add_liquidity(uint256[] amounts,uint256 min_mint_amount,address receiver)",
    remove_liquidity: "remove_liquidity(uint256 burn_amount,uint256[] min_amounts,address receiver)",
    remove_liquidity_one_coin: "remove_liquidity_one_coin(uint256 burn_amount,int128 i,uint256 min_received,address receiver)",
  },
  twocrypto_ng: {
    add_liquidity: "add_liquidity(uint256[2] amounts,uint256 min_mint_amount,address receiver)",
    remove_liquidity: "remove_liquidity(uint256 burn_amount,uint256[2] min_amounts,address receiver)",
    remove_liquidity_one_coin: "remove_liquidity_one_coin(uint256 burn_amount,uint256 i,uint256 min_received,address receiver)",
  },
} as const;
const APPROVE = "approve(address spender,uint256 amount)";
const ZAP_DEPOSIT_AND_STAKE =
  "deposit_and_stake(address deposit,address lp_token,address gauge,uint256 n_coins,address[] coins,uint256[] amounts,uint256 min_mint_amount,bool use_underlying,bool use_dynarray,address pool)";
const GAUGE_DEPOSIT = "deposit(uint256 value)";
const GAUGE_WITHDRAW = "withdraw(uint256 value)";
const GAUGE_CLAIM = "claim_rewards()";
const MINTER_MINT = "mint(address gauge_addr)";

const POSITIVE = { gt: "0" };
const SELF = { eq: "$self" };

function rule(label: string, to: Address, abi: string, args: Record<string, Predicate> = {}): PolicyRule {
  return { effect: "allow", label, to: { eq: to }, native_value: { eq: "0" }, calldata: { selector: { abi, args } } };
}

export function requireCapsFit(caps: PolicyCaps | undefined, pool: Address, coins: readonly Address[]) {
  if (caps === undefined || caps.max_coin_amounts.length === coins.length) return;
  throw new ServiceError(
    "invalid_input",
    `policy_caps.max_coin_amounts has ${caps.max_coin_amounts.length} entries but pool ${pool} has ${coins.length} coins; pass one base-unit cap per coin in this order: ${coins.join(", ")}.`,
    { argument: "policy_caps.max_coin_amounts", coins, retryable: false },
  );
}

function maxOf(values: readonly string[]): string {
  return values.map(BigInt).reduce((a, b) => (a > b ? a : b)).toString();
}

function approvalRules(ctx: CurvePolicyPool, caps: PolicyCaps, zap: Address): PolicyRule[] {
  const spenders = ctx.gauge === null ? [ctx.pool] : [ctx.pool, zap];
  const coinRules = ctx.coins.map((coin, index) =>
    rule(`Curve ${ctx.pool}: approve coin ${index} to the pool${ctx.gauge === null ? "" : " or deposit-and-stake zap"}, capped`, coin, APPROVE, {
      spender: { in: spenders },
      amount: { lte: caps.max_coin_amounts[index]! },
    }),
  );
  if (ctx.gauge === null) return coinRules;
  const lp = rule(`Curve ${ctx.pool}: approve LP to its gauge, capped`, ctx.pool, APPROVE, {
    spender: { eq: ctx.gauge },
    amount: { lte: caps.max_lp_amount },
  });
  return [...coinRules, lp];
}

function poolRules(ctx: CurvePolicyPool, caps: PolicyCaps): PolicyRule[] {
  const signatures = POOL_SIGNATURES[ctx.type];
  const coinCap = { each: { lte: maxOf(caps.max_coin_amounts) } };
  const lpCap = { lte: caps.max_lp_amount };
  return [
    rule(`Curve ${ctx.pool}: add liquidity to self, capped, positive minimum`, ctx.pool, signatures.add_liquidity, {
      amounts: coinCap,
      min_mint_amount: POSITIVE,
      receiver: SELF,
    }),
    rule(`Curve ${ctx.pool}: withdraw all coins to self, capped LP, positive minimums`, ctx.pool, signatures.remove_liquidity, {
      burn_amount: lpCap,
      min_amounts: { each: POSITIVE },
      receiver: SELF,
    }),
    rule(`Curve ${ctx.pool}: withdraw one coin to self, capped LP, positive minimum`, ctx.pool, signatures.remove_liquidity_one_coin, {
      burn_amount: lpCap,
      i: { in: ctx.coins.map((_, index) => String(index)) },
      min_received: POSITIVE,
      receiver: SELF,
    }),
  ];
}

function gaugeRules(ctx: CurvePolicyPool, gauge: Address, caps: PolicyCaps, deployment: CurvePolicyDeployment): PolicyRule[] {
  const zap = deployment.deposit_and_stake_zap;
  return [
    rule(`Curve ${ctx.pool}: deposit and stake through Curve's zap, capped, positive minimum`, zap, ZAP_DEPOSIT_AND_STAKE, {
      deposit: { eq: ctx.pool },
      lp_token: { eq: ctx.pool },
      gauge: { eq: gauge },
      n_coins: { eq: String(ctx.coins.length) },
      coins: { all: [{ length: { eq: String(ctx.coins.length) } }, { each: { in: [...ctx.coins] } }] },
      amounts: { each: { lte: maxOf(caps.max_coin_amounts) } },
      min_mint_amount: POSITIVE,
      // No predicate on the bool arguments use_underlying and use_dynarray: the
      // wallet's policy schema rejected an eq on a bool when an owner proposed
      // one. Pinning deposit, lp_token, gauge, coins and pool already keeps the
      // zap to this pool; a wrong bool only makes the zap's pool call revert.
      pool: { eq: zeroAddress },
    }),
    rule(`Curve ${ctx.pool}: stake LP in its gauge, capped`, gauge, GAUGE_DEPOSIT, { value: { lte: caps.max_lp_amount } }),
    rule(`Curve ${ctx.pool}: unstake LP from its gauge to self`, gauge, GAUGE_WITHDRAW),
    rule(`Curve ${ctx.pool}: claim the gauge's extra rewards to self`, gauge, GAUGE_CLAIM),
    rule(`Curve ${ctx.pool}: mint the gauge's CRV to self through the Minter`, deployment.minter, MINTER_MINT, {
      gauge_addr: { eq: gauge },
    }),
  ];
}

const INSTRUCTION =
  "Not active until the owner saves it. Read the account's policy with wallet_get_transaction_policy, insert rules before any trailing catch-all review or deny rule (the first matching rule decides each call), keep every other rule and maxTxFee unchanged, and send the whole policy with wallet_propose_transaction_policy for the owner's passkey review. Show the owner the caps: they bound each call, not a total over time.";

const LIMITS =
  "The rules require positive minimums but cannot check them against a fresh quote: the prepare_curve_* tools set them from the wallet's quote less slippage_bps, so send only plans those tools return. Unstaking and claims are uncapped because they pay only this account. Merkl claims, swaps and other pools still go to owner review.";

/** The suggested rules for one factory-confirmed pool and its gauge. */
export function curvePolicyRules(ctx: CurvePolicyPool, caps: PolicyCaps, deployment: CurvePolicyDeployment) {
  const rules = [
    ...approvalRules(ctx, caps, deployment.deposit_and_stake_zap),
    ...poolRules(ctx, caps),
    ...(ctx.gauge === null ? [] : gaugeRules(ctx, ctx.gauge, caps, deployment)),
  ];
  return {
    target: "Cloud Wallet transaction policy (wallet_propose_transaction_policy), Ethereum mainnet account",
    caps: { ...caps, coins: ctx.coins },
    covers: [
      "prepare_curve_deposit (stake true or false)",
      ...(ctx.gauge === null ? [] : ["prepare_curve_gauge_stake", "prepare_curve_gauge_unstake", "prepare_curve_rewards_claim"]),
      "prepare_curve_withdraw (one coin or every coin, unstake_first true or false)",
    ],
    rules,
    instruction: INSTRUCTION,
    limits: LIMITS,
  };
}

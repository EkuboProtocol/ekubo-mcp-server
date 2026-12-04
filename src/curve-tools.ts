import { z } from "zod";
import {
  getCurveDeployment,
  getCurveDeploymentSchema,
  getCurvePool,
  getCurvePoolSchema,
  getCurvePools,
  getCurvePoolsSchema,
  getCurvePosition,
  getCurvePositionSchema,
} from "./curve.js";
import {
  prepareCurveDeposit,
  prepareCurveDepositSchema,
  prepareCurveGaugeSchema,
  prepareCurveGaugeStake,
  prepareCurveGaugeStakeSchema,
  prepareCurveGaugeUnstake,
  prepareCurveRewardsClaim,
  prepareCurveRewardsClaimSchema,
  prepareCurveWithdraw,
  prepareCurveWithdrawSchema,
} from "./curve-prepare.js";

function tool<S extends z.ZodObject>(
  name: string,
  title: string,
  description: string,
  schema: S,
  handler: (input: z.input<S>) => unknown,
) {
  return {
    name,
    title,
    description,
    schema,
    handler: (input: unknown) => handler(input as z.input<S>),
  };
}

const TWO_STEP =
  "Two calls: run the first result's quote_query.read_calls_reference with wallet_batch_eth_call, then call again adding results (the wallet's results array, undecoded) to get execution_plan_reference; no plan is built unless every on-chain check holds.";

export const curveTools = [
  tool(
    "get_curve_deployment",
    "Get the fixed Curve Ethereum deployment",
    "Locally return Curve's Ethereum contracts (CRV, Minter, GaugeController, stable-ng and twocrypto-ng factories and implementations), checked on chain, plus the units and rules an agent must respect. No API or RPC request.",
    getCurveDeploymentSchema,
    () => getCurveDeployment(),
  ),
  tool(
    "get_curve_pools",
    "Find Curve pools",
    "Search Ethereum Curve pools from Curve's public API (pools above $10k TVL): coins with balances in base units, LP token, gauge, TVL, base, CRV and reward APYs in percent, live Merkl campaigns (merkl: reward token, apr_pct, daily rewards, end, stake_in_gauge_required) and total_apr_pct. Sort by tvl or total_apr; filter by coin, pool address or min_total_apr_pct; page with offset and page.next_offset. supported marks the stable-ng and twocrypto-ng pools the other Curve tools accept.",
    getCurvePoolsSchema,
    (input) => getCurvePools(input),
  ),
  tool(
    "get_curve_pool",
    "Read one Curve pool, confirmed on chain",
    "Return one stable-ng or twocrypto-ng Ethereum pool from Curve's API (coins, LP token, gauge, APYs), its live Merkl campaigns and total_apr_pct, plus current_state_query.read_calls_reference: run it with wallet_batch_eth_call, then call again with results (the wallet's results array, undecoded) to have the server confirm the factory, implementation, coins and gauge on chain and return decoded live balances, fee, A and LP supply. With policy_caps, the confirmed result adds suggested_policy_rules: Cloud Wallet allow rules that let every Curve plan for this pool run unattended. Any other pool type is refused with unsupported_curve_pool_type.",
    getCurvePoolSchema,
    (input) => getCurvePool(input),
  ),
  tool(
    "get_curve_position",
    "Read an owner's Curve position",
    "Return a wallet read bundle (current_state_query.read_calls_reference, for wallet_batch_eth_call) for an owner in a stable-ng or twocrypto-ng Ethereum pool: unstaked LP balance, staked gauge balance, CRV claimable through the Minter, and claimable extra rewards per token, all in base units. Nothing about the owner is sent to Curve's API.",
    getCurvePositionSchema,
    (input) => getCurvePosition(input),
  ),
  tool(
    "prepare_curve_deposit",
    "Prepare a Curve deposit, optionally staked",
    `Prepare add_liquidity into a stable-ng or twocrypto-ng Ethereum pool, single- or multi-sided, with exact approvals and cleanup; min_mint_amount is the wallet's calc_token_amount quote less slippage_bps. stake=true deposits through Curve's deposit-and-stake zap, which stakes all the minted LP in the gauge; only staked LP earns CRV and incentives. ${TWO_STEP}`,
    prepareCurveDepositSchema,
    (input) => prepareCurveDeposit(input),
  ),
  tool(
    "prepare_curve_gauge_stake",
    "Prepare staking Curve LP in its gauge",
    `Prepare approve + gauge deposit of an LP amount (base units, or "all" for the wallet's whole unstaked LP) for a stable-ng or twocrypto-ng Ethereum pool's gauge, with allowance cleanup. Staked LP earns CRV and the gauge's extra rewards. ${TWO_STEP}`,
    prepareCurveGaugeStakeSchema,
    (input) => prepareCurveGaugeStake(input),
  ),
  tool(
    "prepare_curve_gauge_unstake",
    "Prepare unstaking Curve LP from its gauge",
    `Prepare a gauge withdraw of an LP amount (base units) back to the sender's wallet for a stable-ng or twocrypto-ng Ethereum pool. Rewards are not claimed; use prepare_curve_rewards_claim, and prepare_curve_withdraw to turn LP into coins. ${TWO_STEP}`,
    prepareCurveGaugeSchema,
    (input) => prepareCurveGaugeUnstake(input),
  ),
  tool(
    "prepare_curve_rewards_claim",
    "Prepare a Curve gauge reward claim",
    `Prepare claiming a stable-ng or twocrypto-ng Ethereum pool's gauge rewards: CRV emissions through Minter.mint(gauge) and the extra reward tokens the gauge itself lists, through claim_rewards. Merkl rewards stay with the merkl tools. ${TWO_STEP}`,
    prepareCurveRewardsClaimSchema,
    (input) => prepareCurveRewardsClaim(input),
  ),
  tool(
    "prepare_curve_withdraw",
    "Prepare a Curve withdrawal",
    `Prepare burning LP from a stable-ng or twocrypto-ng Ethereum pool for every coin in proportion (remove_liquidity) or one coin (remove_liquidity_one_coin), with minimums from the wallet's quote less slippage_bps; unstake_first unstakes from the gauge in the same plan. ${TWO_STEP}`,
    prepareCurveWithdrawSchema,
    (input) => prepareCurveWithdraw(input),
  ),
];

export const curveCatalog = curveTools.map(({ name, title, description, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema, { io: "input" }),
}));

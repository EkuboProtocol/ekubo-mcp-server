---
name: use-curve
description: Find Curve pools on Ethereum, confirm them on chain through the user's wallet, and prepare guarded deposit, gauge stake, gauge reward claim, unstake and withdraw plans through the Ekubo MCP. Use for Curve stable-ng and twocrypto-ng liquidity, staking LP in a gauge to earn CRV or Merkl incentives, claiming or exiting, and Cloud Wallet policy rules for automated farming. Merkl incentives are claimed with the merkl tools, not here.
---

# Use Curve

Curve is a stable and pegged-asset exchange. This server covers **Ethereum
mainnet only**, and only **stable-ng** (`plainstableng`) and **twocrypto-ng**
pools. Every other pool type is refused by name with
`unsupported_curve_pool_type`; do not try to work around it.

A stable-ng or twocrypto-ng pool is its own LP token (18 decimals), and each
pool may have one **gauge** where the LP token is staked.

## Workflow: find, deposit and stake, claim, withdraw

1. Read `references/discovery.md` before acting. `get_curve_deployment`
   returns the fixed contracts and rules without any request.
2. **Find the pool.** Call `get_curve_pools` with a `token` (coin address) or
   `pool` filter and `supported_only: true`. Results come from Curve's public
   API plus Merkl's live campaigns, sorted by TVL or, with
   `sort_by: "total_apr"`, by `total_apr_pct`, and page with `offset` /
   `page.next_offset`.
3. **Confirm it.** Call `get_curve_pool`, run its
   `current_state_query.read_calls_reference` through `wallet_batch_eth_call`,
   and call `get_curve_pool` again with `results` set to the wallet result's
   `results` array. The server decodes it, runs every check and returns
   `onchain_state`; on-chain values outrank Curve's API.
4. **Read the user's position** with `get_curve_position` and run its read
   bundle: `lp_balance` is unstaked LP, `gauge_balance` is staked LP, plus
   claimable CRV and extra rewards, all in base units. Report unstaked LP
   separately: it earns trading fees only.
Every `prepare_curve_*` tool takes **two calls**. The first returns
`quote_query.read_calls_reference`: run it through `wallet_batch_eth_call`,
then call the same tool again with the same arguments plus `results`: the
wallet result's `results` array, passed as a value without decoding it. The
server decodes every call itself (a raw `0x00…00` word is `false` or `0`, and
addresses, address arrays and uint256 values need ABI decoding), runs every
check, including the pinned factory's record of the pool, and applies
`slippage_bps`. A failed check returns `curve_check_failed` with each
`call_id`, `expected` and `actual`: stop, the pool is not what Curve's API
reports. A failed or missing call returns `curve_read_failed`. Never invent or
"fix" values. (The older form, passing the decoded values in
`quote_query.resume.decoded_arguments`, still works.)

5. **Deposit**, optionally staking in the same plan: `prepare_curve_deposit`
   with `amounts` in coin base units in `get_curve_pool` coin order (`0` skips
   a coin), `slippage_bps`, and `stake: true` to stake. The second call adds
   `results`. Pass the returned
   `execution_plan_reference` to the wallet.
6. **Stake LP already held** with `prepare_curve_gauge_stake` and
   `amount: "all"`, which stakes the wallet's whole unstaked `lp_balance` as
   the wallet reads it, or an LP `amount` in base units; the second call adds
   `results`. `get_curve_position` returns this call as
   `unstaked_lp.next_step` whenever there is a gauge.
7. **Claim** CRV and the gauge's extra reward tokens with
   `prepare_curve_rewards_claim`. With `extra_rewards`, the server reads the
   gauge's own `reward_token_0` up to `reward_token_(reward_count-1)` from
   `results`, which is what the gauge really pays.
8. **Exit** with `prepare_curve_withdraw`: omit `coin` for every coin in
   proportion or name one coin, and set `unstake_first: true` to unstake staked
   LP in the same plan. To unstake without withdrawing, use
   `prepare_curve_gauge_unstake`.

Pass every `read_calls_reference` and `execution_plan_reference` unchanged to
the wallet tools, run each plan's `onchain_validation` reads, simulate, and
send that same simulation. Never compute minimums or build calldata yourself.

## Automated farming with Cloud Wallet

Plans run unattended only when the wallet's transaction policy allows every
call in them; an unmatched call waits for the owner. Do not write Curve rules
by hand: a signature or argument that differs from the plans' calldata sends
every plan to review. Instead:

1. Ask the owner for per-call caps: one per coin in `get_curve_pool` coin
   order, in that coin's base units, and one for LP (18 decimals). They bound
   each call, not a total over time.
2. Call `get_curve_pool` with `policy_caps: { max_coin_amounts, max_lp_amount }`,
   run its read bundle, and call again with the same `policy_caps` plus
   `results`. Once every on-chain check holds, the result carries
   `suggested_policy_rules.rules`.
3. Read the account's policy with `wallet_get_transaction_policy`. Insert the
   rules unchanged before any trailing catch-all `review` or `deny` rule (the
   first matching rule decides), keep every other rule and `maxTxFee`, and send
   the whole policy with `wallet_propose_transaction_policy`. Nothing is
   automated until the owner saves it with their passkey.

The rules cover deposits (staked or not), gauge stake and unstake, CRV and
extra-reward claims, and balanced or one-coin withdrawals for that one pool:
approvals only to the pool, the deposit-and-stake zap and the gauge; every
receiver is the account itself; Minter `mint` only for this gauge. They check
that minimums are positive but cannot compare them with a fresh quote, so send
only plans the `prepare_curve_*` tools return. Merkl claims, swaps and other
pools still go to review. Re-run it after a gauge change.

## What earns what

Say this plainly to the user, because it is what agents get wrong:

- **Holding the LP token** earns trading fees only (`base_daily` /
  `base_weekly` APY).
- **Staking it in the gauge** keeps the trading fees and adds CRV emissions
  (`crv_min` unboosted to `crv_max` at the full 2.5x veCRV boost) plus any
  extra gauge reward tokens.
- **Merkl incentives** are a separate stream paid by a campaign through
  Merkl. Curve's API does not show them; the pool tools add them as
  `merkl.campaigns`, each with `stake_in_gauge_required`. Most Curve campaigns pay only LP
  **staked in the gauge**: holding the LP token alone does not qualify. The
  PYUSD/crvUSD pool (`0x625E92624Bc2D88619ACCc1788365A69767f6200`, gauge
  `0xf69Fb60B79E463384b40dbFDFB633AB5a863C9A2`) is the example: its crvUSD
  rewards come through Merkl.

So "stake my LP to earn the Merkl rewards" is `prepare_curve_gauge_stake` here
(or `prepare_curve_deposit` with `stake: true` for new liquidity), and the
rewards are later claimed with the merkl tools.

## Merkl rewards

Read `ekubo://skills/use-merkl`. `get_curve_pools` and `get_curve_pool` list
each pool's live campaigns under `merkl.campaigns`; read the user's rewards from
`https://api.merkl.xyz/v4/users/{address}/rewards/summary`, and claim with
`prepare_merkl_claim`. `prepare_curve_rewards_claim` does **not** claim Merkl
rewards, and `prepare_merkl_claim` does not claim CRV.

## Safety gates

- Stop if the chain is not Ethereum mainnet (`1`).
- Stop if any read-bundle check fails: the pool is not what Curve's API says.
- Stop before staking if `gauge_is_killed` is true, or say plainly that the
  gauge pays no CRV. A pool with no gauge (`curve_pool_has_no_gauge`) cannot
  be staked, so nothing there earns gauge-only Merkl campaigns.
- `slippage_bps` has no default and is capped at 1000. Use the user's number
  exactly; Curve pools take no deadline, so the minimum is the only bound.
  Zero quotes and minimums that round to zero are refused. Simulate
  immediately before authorizing, and re-quote if the fresh quote differs from
  the relayed one by more than `slippage_bps` in either direction or after any
  revert; never widen on your own.
- A one-coin withdrawal with `slippage_bps: 0` can revert on some
  twocrypto-ng builds, whose `calc_withdraw_one_coin` runs a few ppm above the
  real payout. That is a safe failure; allow a few bps.
- `stake: true` deposits through Curve's deposit-and-stake zap
  (`get_curve_deployment` `deposit_and_stake_zap`), which stakes every LP token
  the deposit mints, so none is left unstaked. The coins are approved to the
  zap rather than the pool. A pool that admits only listed depositors reverts
  through the zap: deposit with `stake: false`, then stake with `amount: "all"`.
- Unstaking does not claim. Tell the user about non-zero claimable CRV, extra
  rewards or Merkl rewards before they exit.
- Pools holding native ETH are refused; use one with WETH.
- Swaps do not belong here. Use `get_quotes_with_plans`. crvUSD minting,
  LlamaLend, veCRV locking and voting, and other chains are not supported.

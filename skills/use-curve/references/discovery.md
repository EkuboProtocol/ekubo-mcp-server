# Curve direct discovery

Canonical sources:

- Product documentation: <https://docs.curve.finance>
- Public API: <https://api.curve.finance/v1> (no key)
- TypeScript SDK, as a reference for ABIs only: <https://github.com/curvefi/curve-js>

## Where the data comes from

Unlike the other direct-discovery protocols, Curve pool discovery does go
through this server: `get_curve_pools` and `get_curve_pool` read Curve's public
API (`getPools/big/ethereum`, pools above $10k TVL, and `getBaseApys`). Treat
that as discovery input only. Everything that decides an action is read on
chain through the user's wallet:

- `get_curve_pool` returns a read bundle that confirms the factory,
  implementation, coins and gauge, and reads live balances, `fee`, `A` and LP
  supply.
- `get_curve_position` returns a read bundle for one owner. Nothing about the
  owner is sent to Curve's API.
- The deposit and withdraw quotes (`calc_token_amount`,
  `calc_withdraw_one_coin`, balances and supply) are wallet reads too.
- Every plan needs the wallet's raw `results` for the quote bundle back; the
  server decodes them and refuses a plan unless the factory record and every
  other check match, so a wrong API entry cannot reach a plan. Only pool-level
  reads are sent back this way; `get_curve_position` results, which carry the
  owner's balances, are never sent to this server. A pool is looked up by its own address only; an entry
  whose LP token differs from its address is refused as
  `invalid_upstream_response`.
- twocrypto-ng is several contract builds under one API label; `version()` is
  read on chain and only `v2.0.0`, `v2.1.0`, `v2.1.0d` and `v3.0.0` are
  accepted.

A pool absent from Curve's API listing cannot be looked up here.

`get_curve_deployment` returns the fixed Ethereum contracts (CRV, Minter,
GaugeController, both factories and their implementations), checked on chain.
Prefer it over addresses copied from the SDK.

## Reading the results

- `supported` marks stable-ng and twocrypto-ng pools; only those are accepted
  by the other Curve tools.
- `coins[].balance` is in each coin's base units; coin order is the order
  `prepare_curve_deposit` `amounts` and the withdraw minimums use.
- `apy_pct` values are percentages. `base_daily` / `base_weekly` are trading
  fees; `crv_min` / `crv_max` are gauge CRV at no boost and full boost;
  `rewards` are extra gauge tokens. Merkl campaigns are reported separately
  under `merkl`.
- `merkl.campaigns` are Merkl's live campaigns on the pool, its LP token or
  its gauge: `reward_token`, `apr_pct`, `daily_rewards_usd`, `daily_rewards`
  (reward-token base units per day), `ends_at`, and
  `stake_in_gauge_required`. A campaign on the LP token can fund a child
  campaign on the gauge; both are listed, but only the one with
  `counted_in_apr: true` adds to `merkl.apr_pct`, so rewards are not counted
  twice. `merkl` is `null` when `merkl_source.status` is `unavailable`.
- `total_apr_pct` adds fee (weekly), unboosted CRV, gauge reward APYs and
  Merkl APR. It mixes APY and APR, so use it to rank pools, not to quote a
  return. `get_curve_pools` takes `sort_by: "total_apr"` and
  `min_total_apr_pct`.
- `fee()` on chain is scaled by 1e10: `1000000` is 0.01%.
- LP amounts are 18-decimal base units; `lp_balance / lp_total_supply` is the
  owner's share of the pool's balances.

## Merkl incentives on Curve pools

Curve's API does not list Merkl campaigns; `get_curve_pools` and
`get_curve_pool` add them from Merkl's API (`mainProtocolId=curve`). To check
one directly:

- `GET https://api.merkl.xyz/v4/opportunities?chainId=1&identifier=<pool>`
  for campaigns on the pool, and again with the gauge address, since some
  campaigns are keyed by the gauge. `search=<symbol>&mainProtocolId=curve`
  also works.
- Read each opportunity's `howToSteps`: for gauge-only campaigns, holding the
  LP token alone does not qualify, so the LP must be staked.
- Treat Merkl's `apr` as a projection over current TVL, not realized yield.

Claim with `prepare_merkl_claim`, following `ekubo://skills/use-merkl`.

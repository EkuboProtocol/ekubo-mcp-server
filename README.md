# Ekubo MCP server

The official agent interface for Ekubo Protocol transactions. This repository
deploys a stateless, public MCP server on Cloudflare Workers. It discovers
tokens, compares Ekubo and 0x liquidity for same-chain EVM swaps, prepares and
tracks Across, LayerZero, and LI.FI any-to-any bridges, and enumerates
indexed LP positions by owner, reproduces the interface's indexed/API/USD/RPC
position-data pipeline, discovers pair-level position candidates, prepares
unsigned LP deposits, withdrawals, and earnings claims, and exposes exact pool
state and liquidity data. It prepares interface-equivalent TokenDataFetcher
reads across each chain's canonical token list for wallet balances and selected
contract allowances. It also ranks boosted-fee and active-incentive
liquidity opportunities. STONX staking, voting, voter-fee actions, allocation
reads, and projected emissions are not exposed by this MCP server. Leftover
positions in the canonical Ve33 LP manager are withdraw-only: they are listed
and readable, and `prepare_lp_position_withdraw` returns their principal
without claiming STONX LP rewards; no other LP action accepts them. This does
not remove general token discovery or swap routing for STONX.
It additionally exposes fixed, locally maintained Aave V3, Morpho Vault V2,
Sky Savings, Lido, Merkl, and Aerodrome deployments with signer-neutral action
plans, prepares proof-verified Merkl reward claims for campaigns on any
protocol, and prepares Aerodrome v2 liquidity, gauge, veAERO lock, vote, and
reward-claim actions on Base alongside the Sugar lens reads that feed them. Agents
discover live protocol data from official public APIs or the user's wallet/RPC
directly for those protocols. Curve support finds stable-ng and twocrypto-ng pools
on Ethereum from Curve's public API, confirms them through the user's wallet, and
prepares deposit, gauge stake and unstake, gauge reward claim, and withdraw plans. Uniswap V2/V3/V4 support additionally fetches indexed pool discovery, price/volume charts, and liquidity-depth ticks from the official Uniswap interface API, and prepares pool/position reads and liquidity transactions on six EVM chains. See [Uniswap coverage](docs/uniswap.md).

The MCP server owns agent-facing transaction construction. `prod-api` remains
a data API and the quoter remains a route-data service.

## Public endpoints

- `POST/GET /mcp` — MCP Streamable HTTP endpoint serving bundled protocols (excludes Safe)
- `POST/GET /mcp/{ekubo,aave,aerodrome,curve,lido,merkl,morpho,sky,uniswap}` — the same MCP
  contract narrowed to one protocol
- `POST/GET /mcp/ekubo-advanced` — Ekubo's operator tools, kept off `/mcp/ekubo`
  (see below)
- `POST/GET /mcp?protocols=<slug>+<slug>` — one connection serving the named
  protocols (any of the above except Safe); see below
- `POST/GET /mcp/safe` — dedicated Safe signer preparation; see [Safe coverage](docs/safe.md)
- `GET /` — service metadata, per-protocol endpoints, and canonical
  documentation links
- `GET /tools` — deterministic tool catalog for non-MCP discovery, filterable
  with `?protocol=<slug>` or `?protocols=<slug>+<slug>`; `catalog_digest`
  changes whenever that endpoint's tools or instructions do (not its resources)
- `GET /openapi.json` — OpenAPI 3.1 discovery contract
- `GET /llms.txt` — concise agent workflow
- `GET /skills/{use-morpho,use-sky,use-lido,use-merkl,use-aerodrome,use-curve}/SKILL.md` — reusable direct-data
  agent instructions, with each skill's discovery reference beneath
  `references/discovery.md`

### One endpoint per protocol

`src/protocols.ts` partitions the catalog: every tool belongs to exactly one
protocol, `/mcp/<slug>` registers that protocol's tools and its own skill
resources, and `/mcp` registers the bundled protocols only. Safe is explicitly
excluded from that bundle. The partition is checked against
`hostedToolCatalog` in `test/protocols.test.ts`, so a tool added to the catalog
without a protocol fails the build rather than quietly appearing on no
per-protocol endpoint.

`/mcp` remains the endpoint for the bundled catalog. Safe clients must add `/mcp/safe`.

Ekubo itself is split in two. `/mcp/ekubo` carries the core tools most
sessions use: tokens, quotes and swaps, limit orders, pools, LP positions and deposits,
withdrawals and claims, liquidity opportunities, transfers, wrap/unwrap,
and rewards. `/mcp/ekubo-advanced` carries the rarely used
operator tools: auctions, TWAMM orders, pool initialization and price fixes,
oracle capacity, manual boosts, revenue buybacks, approval revocations, and
pool-key enumeration and derivation. Each one's
instructions name the other, so an agent that needs a tool from the other half
tells the user which server to add. `/mcp` serves both halves.
`/tools?protocol=safe` publishes the Safe catalog; unfiltered `/tools` describes `/mcp`.

### Combined endpoints

`/mcp?protocols=ekubo+ekubo-advanced` serves the union of the named protocols'
tools and resources on one connection. The shared paragraphs (catalog revision,
scope, jurisdiction notice, handoff) are stated once rather than once per
connection, and an endpoint-scope paragraph names the protocols served. Slugs
may be separated by `+`, `,` or repeated parameters and appear in any order, but
`facetMcpUrl()` writes them in `PROTOCOL_SLUGS` order: a client or MCP gateway
treats every distinct URL as a separate server with its own cached catalog, so
one selection should have one URL. A facet naming every bundled protocol is
`/mcp`, and one naming a single protocol is `/mcp/<slug>`. An unknown slug, an
empty list or `safe` gets HTTP 400 before any MCP handling. `safe` is never a
`protocols=` value: its error, the endpoint-scope paragraph, `/`, `/llms.txt`
and `openapi.json` all say to connect `/mcp/safe` as a separate MCP server, and
`test/protocols.test.ts` checks each of them.

Filtering happens at the two registration choke points in `createEkuboServer`
rather than at the call sites, and the instructions are composed from
protocol-scoped paragraphs, so a single-protocol server never tells an agent to
call a tool it does not serve.

`/` and `/llms.txt` link the two public documentation pages:
[the server](https://ekubo.org/docs/products/mcp-server/) and
[protocol coverage and the wallet producer contract](https://ekubo.org/docs/wallet/protocols/).
The latter is where a third party building its own wallet-compatible MCP server
is sent, so keep it in sync when the protocol list or the handoff contract
mirrored in `src/wallet-compatibility.ts` changes.

MCP-native discovery remains authoritative: clients use `tools/list` and
`resources/list`/`resources/templates/list`. The HTTP discovery endpoints are
additive and help crawlers, OpenAPI clients, and humans find the same
capabilities. `GET /tools` is deliberately uncached and includes both the
server version and a tool-catalog revision so integrations can detect stale
schemas after a Git-triggered deployment.

MCP `2026-07-28` clients can use `server/discover` and standalone requests
without an initialization handshake. Browser preflights allow `Mcp-Method`
and `Mcp-Name` alongside the protocol-version header. Discovery and catalogs
carry a five-minute public cache hint; bundled documentation and ABI resource
reads carry a one-hour hint. Cache entries belong to the exact endpoint and
resource URI (the protocol-specific endpoints have different catalogs). The
externally fetched API OpenAPI document remains uncached. HTTP RPC envelopes
remain `no-store`: clients cache MCP result payloads, not another request's ID.
Legacy clients retain their existing result shapes. All tools publish output
schemas; informational schemas describe stable envelopes while preserving
additional upstream fields.

## Tools

- `list_tokens` — list the canonical token list, ordered by descending
  `visibility_priority`, with optional symbol `search`, `chain_id`,
  `min_visibility_priority`, `page_size`, and `after_token` filters
- `export_tokens` — hand a wallet the canonical list without reading it:
  returns only a `token_list_reference` envelope and a count, never entries.
  Scoped by `chain_id`, capped by `max_tokens` (default 1,000, the wallet's
  per-import limit), fixed at the interface's visibility threshold, and stored
  with only the five fields a wallet acts on
- `get_token` — fetch token metadata by chain and address
- `get_tokens` — fetch metadata for 1–1,000 exact token identifiers,
  across chains, through one `prod-api` batch request
- `get_quotes_with_plans` — compare Ekubo and 0x for same-chain
  exact-input or exact-output swaps, or compare Across, LayerZero, and LI.FI
  when `destination_chain_id` differs, and return each option's firm unsigned
  approval and execution calldata alongside its quote; an Ekubo or 0x failure
  marks the comparison incomplete and tells the user to retry
- `get_value_transfer_status` — track an executed LayerZero or LI.FI
  cross-chain transfer from origin submission to destination delivery, by the
  `provider_quote_id` its quote carried for LayerZero and by the origin
  transaction hash for LI.FI; a bridge is the one plan whose successful origin
  receipt does not mean the user has their funds
- `get_positions_by_owner` — enumerate indexed position NFTs with their
  pool keys, bounds, liquidity, current pool state, rewards, pagination,
  canonical token USD metadata, and exact pending position-state `eth_call`
- `get_position` — hydrate one owner position with NFT metadata, history, the
  all-time fee APR worked out from that history with no read of a past block
  (`fee_apr`), campaigns, earned rewards, token USD prices, and an atomic
  Multicall3 query for current principal, fees, and ownership
- `get_position_pool_candidates` — list existing pools for a pair with
  verified exact PoolKeys, v2/v3 Core generation, extension classification,
  token prices, pool statistics, and the correct position manager
- `get_liquidity_opportunities` — rank current boosted-fee and active-incentive
  opportunities; returns canonical tokens, exact actionable pools or a pair-level
  candidate lookup, APR components and denominators, freshness, and risk
  context. Starknet incentives remain
  visible but are marked discovery-only because the current pool-candidate and
  deposit preparation tools are EVM-specific.
- `prepare_lp_position_deposit` — prepare a new v3 position mint or add
  liquidity, including exact PoolKey derivation and `maybeInitializePool` for
  a new pool atomically before the deployed `mintAndDeposit` call in one
  batch, on-chain price checks that hold the pool price within `slippage_bps`
  both ways, a nonzero liquidity floor, exact approvals/refunds/cleanup, decoded intent, wallet-policy requirements, and a
  signer-neutral execution plan; no Cast encoding is required. See
  [LP deposit bounds](docs/lp-deposit-bounds.md)
- `prepare_lp_position_deposit_any_ratio` — deposit any amounts of a pool's two
  tokens, including only one, into any tick range of an initialized v3 pool. The
  server works out how much to swap, quotes Ekubo and 0x, and returns approvals,
  swap, price checks, deposit, refund and cleanup as one atomic plan, with the terms to show
  the user. The wallet must support atomic batches; one that can batch the deposit but
  not this swap gets a separate-swap route. See
  [Deposits from any amounts](docs/any-ratio-deposits.md)
- `prepare_pool_initialization` — prepare a standalone, idempotent
  `maybeInitializePool` transaction for an exact v3 PoolKey and initial tick
  when initialization should not be bundled with the first position mint
- `prepare_lp_position_earnings_claim` — resolve an owned position and
  prepare collection of standard LP fees without removing
  liquidity or touching the NFT, including pending ownership/earnings reads,
  decoded calldata, wallet-policy requirements, and a wallet execution plan
- `prepare_lp_position_withdraw` — prepare a partial or full position
  withdrawal from an exact liquidity amount, or pass up to 100 withdrawals for
  one atomic wallet-batch-capable plan; each withdrawal automatically collects
  standard LP fees and includes its own pending validation
- `get_pool` — resolve an exact chain/core/pool ID to a verified PoolKey,
  decoded config, the latest indexed state snapshot, and a `current_state_query`
  read bundle whose `read_calls_reference` the wallet executes for fresh
  on-chain sqrtRatio, tick, and liquidity
- `get_pool_liquidity` — return tick-level net liquidity deltas for one
  exact pool
- `list_pool_keys` — enumerate a Core deployment's initialized pools
  with keyset pagination (`after_pool_id`, ascending pool_id) and
  token/pair/extension filters; every pool_id is re-derived locally from its
  PoolKey before it is reported
- `derive_pool_id` — pack a PoolKey and derive its exact Keccak pool ID
- `decode_pool_config` — decode the extension, exact uint64 Q64 fee,
  v3 discriminator, and concentrated, stableswap or full-range parameters.
  Returns `{ "decoded_config": { ... } }`, matching `derive_pool_id`'s
  `decoded_config`; `fee` is a decimal string and `fee_hex` is exact uint64 hex.

### EVM limit orders

Use the core Ekubo endpoint for limit orders. The book, manager and depth
lens are available on chains 1, 10, 56, 100, 130, 137, 143, 480, 4663, 8453,
42161, 57073 and 99901. On 99901 use a compatible wallet with Elysium
support. All amounts are decimal strings in raw token base units. Use
`get_token` to resolve decimals and share multipliers first.

1. Use `quote_limit_order` with a pair and two of `sell_amount`,
   `min_buy_amount` and `level`. A level in [−887228, 887228] prices the
   lower-address token in the higher-address token. Deriving a level rounds
   toward the requested minimum. Check the returned full-fill proceeds.
   A resting order has no guaranteed fill or expiry.
2. Pass the full `get_limit_order_book` read reference to
   `wallet_batch_eth_call`. Combine the successful windows in the returned
   order. For a token0 sale take the highest bid. For a token1 sale take
   the lowest ask. Pass that level as `best_opposing_level` or use null
   for an empty opposite side. A failed or partial scan cannot show that
   a book is empty.
3. If the order crosses, run `quote_limit_order_fill` using that
   `start_level`. Pass just the four decoded fields of the wallet quote in
   snake case as `quote_result`. With a positive fill use
   `prepare_limit_order_fill` with the same terms. The Yul router must
   trade the quoted input to the sender or revert. The executable minimum
   accounts for rounding at one worse level, capped at the quote, with an
   explicit proportional minimum rounded up. The default deadline is 30
   minutes. After confirmation, recheck the book for the remainder at the
   same level and use the returned remaining minimum when present.
4. For an uncrossed order or a zero/zero quote, use `prepare_limit_order`
   to mint the order NFT. Read its ID from the manager's Transfer event
   in the confirmed receipt. A simulated ID may differ. If submission is
   uncertain, reconcile the receipt before attempting another placement.
5. Use `list_limit_orders` to find indexed keys owned by a wallet and
   `get_limit_order` to check a specific NFT, pair and side even if the
   index lags. Verify owner, unfilled amount and proceeds through the
   returned read reference. Each NFT may have multiple keys.
6. `prepare_limit_order_collection` pays proceeds to the sender. Any
   unfilled amount goes to the back of its level and separate collections
   can lose rounding dust. `prepare_limit_order_cancel` returns proceeds
   and remaining size, including withdrawal after a full fill. Neither
   operation burns the NFT.

Pass each reference unchanged to the wallet. Each preparation is one
separately simulated and authorized step. The server never signs or submits.

### Aave V3

- `get_aave_v3_markets` — return a local, versioned catalog of fixed
  Aave V3 Pools and major reserves on Ethereum, Base, Arbitrum, Optimism,
  Polygon, and Avalanche
- `prepare_aave_v3_supply`, `prepare_aave_v3_withdraw`,
  `prepare_aave_v3_borrow`, and `prepare_aave_v3_repay` — prepare
  complete signer-neutral Pool calls, including temporary exact ERC-20
  approvals and allowance cleanup where needed
- `prepare_aave_v3_collateral` and `prepare_aave_v3_emode` —
  prepare collateral-toggle and eMode-category calls against a fixed Pool

The agent—not this MCP—queries Aave's public GraphQL endpoint at
`https://api.v3.aave.com/graphql` for live market/user data. API results select
explicit fixed identifiers for the preparation tools; wallet simulation
remains authoritative.

### Morpho Vault V2

- `get_morpho_vaults` returns a local, pinned catalog and direct-discovery
  guidance.
- `prepare_morpho_vault_deposit` uses the official Morpho SDK's guarded
  VaultBundlesV1 route with a caller-supplied fresh
  `max_share_price_ray`, exact asset approval, and atomic cleanup. Shares are
  minted to the sender only.
- `prepare_morpho_vault_withdraw` and `prepare_morpho_vault_redeem` construct
  direct fixed-vault exits.

Read `ekubo://skills/use-morpho`. The agent queries
`https://api.morpho.org/graphql` itself, then uses fresh wallet/RPC state and
the official SDK to derive the share-price bound. The server never proxies the
API or RPC.

### Sky Savings

- `get_sky_savings_deployment` returns fixed Ethereum USDS/sUSDS addresses.
- `prepare_sky_savings_deposit`, `prepare_sky_savings_withdraw`, and
  `prepare_sky_savings_redeem` construct canonical ERC-4626 calls.

Read `ekubo://skills/use-sky`. Current previews, conversions, limits, balances,
and allowances come directly from the user's wallet/RPC. The direct ERC-4626
methods have no deadline or minimum-output argument, so fresh preview and exact
wallet simulation are required.

### Lido

- `get_lido_deployment` returns fixed Ethereum stETH, wstETH, and withdrawal
  queue addresses.
- `prepare_lido_stake`, `prepare_lido_wrap`, and `prepare_lido_unwrap` build
  liquid-staking and token-conversion plans.
- `prepare_lido_withdrawal_request` creates bounded asynchronous unstETH NFT
  requests; `prepare_lido_withdrawal_claim` claims one finalized request.

Read `ekubo://skills/use-lido`. Pause/limit, conversion, balance, ownership,
queue, and finalization state is read directly through the user's wallet/RPC.
Withdrawal requests are irreversible, stop rewards while queued, and may
settle below 1:1 after extraordinary protocol losses.

### Merkl

- `get_merkl_deployment` returns the reward Distributor address and the chains
  it was verified on.
- `prepare_merkl_claim` builds one `claim()` covering every reward token the
  sender holds on a chain.

Read `ekubo://skills/use-merkl`. Amounts and Merkle proofs come from
`https://api.merkl.xyz/v4/users/{address}/rewards/summary`, which the agent
queries directly — it is public and needs no key.

This is the one preparation whose inputs arrive from an outside API and still
need not be trusted. Every proof is folded here into the root it implies, a
batch spanning two roots is refused, and the returned read bundle asks the
wallet for the root the chain is enforcing. A mismatch means the tree rotated
or is inside its dispute period, so the plan simply fails simulation instead of
being signed. The Distributor is pinned per chain rather than assumed: ZKsync
Era has no code at the address the other chains share.

Merkl's `amount` is cumulative and the contract transfers it minus what was
already claimed, so the claimable figure is `amount - claimed`; its `pending`
field is not claimable at all. `prepare_merkl_claim` covers Merkl campaigns on
any protocol, while `prepare_rewards_claim` covers Ekubo's own incentive drops.

### Aerodrome

- `get_aerodrome_deployment` returns the Base contracts and the protocol
  behaviour that decides what an action can do.
- `prepare_aerodrome_sugar_reads` builds the eth_call bundle for one Sugar
  dataset: pools, an account's positions, veNFTs, epochs, or a veNFT's
  claimable rewards.
- `prepare_aerodrome_liquidity_deposit` / `_withdraw` — v2 add and remove
  through the Router, with per-side approvals and allowance cleanup.
- `prepare_aerodrome_gauge_deposit` / `_withdraw` / `_claim` — stake, unstake,
  and collect AERO emissions.
- `prepare_aerodrome_lock` — create, add to, extend, permanently lock, unlock,
  or withdraw a veAERO position.
- `prepare_aerodrome_vote` — cast or reset one veNFT's gauge vote.
- `prepare_aerodrome_incentive_claim` — a voter's fees, bribes, and rebase.

Read `ekubo://skills/use-aerodrome`. Aerodrome is Base-only and publishes no
data API: the **Sugar** lens contracts are its data pipeline and answer
`eth_call`, so discovery is a read against the user's own RPC and the no-proxy
boundary costs nothing. Each prepared read ships a decode plan matching the
deployed struct layout.

Every address was derived on chain from the Voter outward rather than copied
from Velodrome's SDKs, which is not pedantry: `sdk.js` publishes Optimism
addresses, and its `Position` struct has drifted from the deployed Base lens by
two fields, so decoding a live response with it silently misreads everything
after `sqrt_ratio_upper` instead of failing.

The fee and bribe contracts a claim needs are per pool and come only from a
Sugar rewards read; a claim naming the wrong one succeeds and transfers
nothing, so a green simulation is not by itself evidence the inputs were right.
Swaps are deliberately absent — `get_quotes_with_plans` remains the single swap
path — and Slipstream positions are readable but not yet mintable here.

### Curve

- `get_curve_deployment` returns the fixed Ethereum contracts (CRV, Minter,
  GaugeController, stable-ng and twocrypto-ng factories, deposit-and-stake
  zap), checked on chain.
- `get_curve_pools` searches Curve's public API (pools above $10k TVL) by coin
  or pool, sorted by TVL or total APR, with coins, gauge, TVL, fee, CRV and
  reward APYs, and live Merkl campaigns matched by pool, LP token or gauge
  (reward token, APR, daily rewards, end, gauge-stake requirement).
  `get_curve_pool` carries the same Merkl campaigns.
- `get_curve_pool` and `get_curve_position` return wallet read bundles that
  confirm a pool on chain and read an owner's unstaked LP, staked gauge
  balance and claimable rewards; `get_curve_position` names the stake call for
  any unstaked LP as `unstaked_lp.next_step`. With `policy_caps`, the confirmed
  `get_curve_pool` result adds `suggested_policy_rules`: Cloud Wallet allow
  rules matching every Curve plan for that pool and gauge, for automated
  farming once the owner saves them.
- `prepare_curve_deposit` — single- or multi-sided `add_liquidity`; with
  `stake: true` it goes through Curve's deposit-and-stake zap, which stakes
  every minted LP token in the gauge in the same call.
- `prepare_curve_gauge_stake` / `_unstake` — stake or unstake an LP amount;
  staking also takes `amount: "all"`, the wallet's whole unstaked LP balance.
- `prepare_curve_rewards_claim` — CRV through the Minter and the gauge's extra
  reward tokens.
- `prepare_curve_withdraw` — balanced or one-coin `remove_liquidity`,
  optionally unstaking first.

Read `ekubo://skills/use-curve`. Curve is Ethereum-only here, and only
stable-ng and twocrypto-ng pools are accepted; other pool types are refused by
name. It is the one protocol whose discovery passes through this server:
Curve's API is discovery input, and every read bundle check must hold before a
pool or quote is trusted. The server has no RPC, so every Curve preparation
tool takes two calls: the first returns a read bundle with the pinned
factory's record of the pool (coins, gauge, stable-ng implementation or
twocrypto-ng version) and any quote; the second takes the wallet's raw
`results` array back unchanged. The server decodes every call itself, so an
agent never ABI-decodes a word, refuses with `curve_check_failed` (each failed
`call_id` with `expected` and `actual`) or `curve_read_failed` unless every
check holds, and applies `slippage_bps` (at most 1,000) exactly. The older
form, wallet-decoded values as `confirmation` plus the quote, still works.
`get_curve_pool` takes `results` the same way and returns the decoded
`onchain_state`; `get_curve_position` results carry the owner's balances and
are never sent here. Zero quotes and minimums that round to zero are refused.

Only LP staked in a gauge earns CRV and most Merkl incentives, such as the
crvUSD rewards on the PYUSD/crvUSD pool. Curve's API does not show Merkl
campaigns, and their rewards are claimed with `prepare_merkl_claim`, not
`prepare_curve_rewards_claim`.

The remaining EVM interface transaction paths also have first-class tools:

- `prepare_transfers` — prepare 1–4,096 ordered native, ERC-20, ERC-721,
  and ERC-1155 transfers on one chain; kinds may be mixed in one atomic batch;
- wrap/unwrap and LP NFT transfer;
- standalone pool initialization and phased pool price correction, including
  exact reads, quote, approval, and execution route;
- TWAMM/DCA creation, collection, stop, and virtual-order execution;
- auction creation, completion/graduation initialization, and creator proceeds;
- manual boosts, oracle capacity, and ERC-20 revocations;
- incentive rewards, Recovery Fund claims, and revenue buyback maintenance.

Each `prepare_*` result supplies the exact ordered transaction list. The
wallet validates, signs, and submits it; it does not encode calls, select
overloads, build multicalls, append approvals, or determine ordering.

## Resources

- `ekubo://skills/use-morpho`, `ekubo://skills/use-sky`,
  `ekubo://skills/use-lido`, `ekubo://skills/use-merkl`,
  `ekubo://skills/use-aerodrome`, and `ekubo://skills/use-curve` — reusable
  no-proxy protocol workflows, with a
  `references/discovery.md` child resource for official endpoints and reads
- `ekubo://docs/lp-position-workflow` — interface-equivalent indexed/API/USD/
  RPC joins, atomic TWAMM read semantics, decoding, and the fee APR
- `ekubo://contracts/evm` — supported chain IDs and contract-resource links
- `ekubo://contracts/evm/{chain_id}` — address-to-contract map for one chain
- `ekubo://contracts/evm/{chain_id}/{address}` — the exact deployment metadata
  and, when present in the current contracts checkout, ABI for one contract

Contract resources provide provenance and read-only ABI context. Transaction
calldata and complete transaction lists come from first-class preparation
tools, not from a wallet, agent, or ad hoc `cast` encoding. The client must
still verify deployed code and
permissions and simulate the exact calldata before requesting a signature.

The checked-in snapshot merges the latest `../evm-contracts` GitHub release
deployment tables with all non-dry-run Foundry broadcasts and current
artifacts. Contracts deployed without a Foundry broadcast, by replaying the
CREATE2 input of an existing broadcast, are listed with their transaction in
`script/evm-contracts-direct-deployments.json`. Every contract resource includes the source release, source commit,
nearest tag, snapshot worktree state, and per-ABI hash. A release or broadcast
address remains discoverable when a legacy contract no longer has an artifact
in the current checkout; its address resource explicitly marks the ABI as
unavailable. The Yul router address and public quote ABI come from
`@ekubo/yul-router-sdk`, so the MCP server follows the SDK version it ships.
Refresh the contract snapshot after contract deployments or ABI changes with
`bun run contracts:generate` from this repository.

`get_quotes_with_plans` has no provider-selection input and does not
select a quote. Same-chain requests return every Ekubo and 0x option in
`quotes` with its source URL and normalized amounts, so the agent or user can
choose. Supply `sender` and `slippage_bps` together and each option also
carries the `execution_plan_reference` that executes it, so a chosen plan goes
straight to a wallet with no second round trip and the compared quote is the
executed one. When the user has not specified a tolerance, an optional heuristic is to
size the maximum value exposed to slippage near one estimated gas fee
(`10_000 * gas cost / swap notional`, with both values in the same currency),
This is not a server default or a required strategy. After a slippage failure, re-quote without autonomously widening the bound.
Honor explicit initial or revised numeric tolerance exactly over gas-sized defaults.
If the user delegates choosing an increase, choose and disclose a reasonable finite
bound, not unlimited slippage. Changed terms require a fresh quote/plan, validated
minimum output and new wallet simulation/authorization. Never edit a plan or reuse
reverted/expired calldata or old simulation/authorization. Price impact is not
execution slippage. Omit both for an indicative comparison, and set `include_raw_quotes` to
add the untouched provider responses, which are otherwise left out as the
largest and least useful part of a response.
If a configured provider fails, the response reports it in
`unavailable_sources` without invalidating successful quote options, and an
option that could not be made executable reports its own
`execution_unavailable` while the rest stand.
Cross-chain requests are quoted by Across, by LayerZero's Value Transfer API,
and by LI.FI, each included where its credentials are configured, and are
compared the same way as same-chain options. LayerZero prices an exact source
amount only, so an exact-output bridge request reports `unsupported_quote_type`
for it and is served by Across and LI.FI. After executing a LayerZero or LI.FI
option, poll `get_value_transfer_status` with that option's `source` until
`settled` is true — LayerZero by the quote's `provider_quote_id`, LI.FI by the
origin transaction hash. Token
arguments accept raw EVM addresses or
`eip155:<chain_id>:<address>` identifiers. The output token's EIP-155 chain
must match `destination_chain_id`.

Some integrations do not cover every chain Ekubo is deployed on, and
`src/chain-support.ts` records the known gaps so a tool states them instead of
relaying a provider error. On Elysium (`99901`) the core protocol, API,
quoter and Yul swap router are live, so Ekubo quotes there carry swap plans.
Across does not support Elysium and reports `unsupported_chain` without an upstream
call. 0x does cover Elysium, so a same-chain quote there asks both the Ekubo
quoter and 0x. Cloud Wallet does not support it: a result whose plans or read
bundles target Elysium carries a root `wallet_support` notice, and the
references themselves stay valid for any other wallet that implements the same
handoff. An Ekubo `insufficient_liquidity` answer is definitive and is reported
with `retry_recommended: false`. So is a 0x `INPUT_INVALID` rejection, which is
reported as `invalid_request` with 0x's field reason; for example, 0x refuses
any `taker` at or below `0x000000000000000000000000000000000000ffff`, such as
`0x…dEaD`, on every chain.

The catalog explicitly contains read tools and unsigned preparation tools. All
server operations are non-custodial and idempotent: the Worker has no wallet,
key material, signing function, or broadcast function. Preparation tools return
an exact unsigned transaction plan for the agent to pass to the user's wallet.
The agent does not ask for a separate confirmation first: wallet tooling is
responsible for current-state simulation, presenting the simulated result,
collecting authorization or signature, signing, and submission.

The Worker stores prepared execution plans, validated read-call bundles,
exported token lists and typed-data signature requests in D1. Each payload is
committed once on its regional primary before an `artifact_reference` is returned.
A nearby D1 replica can serve `/artifact/<id>` because each link's bytes are
immutable. The Worker checks a replica miss on the primary in case the write
is still propagating. Each link expires independently after one hour.
A 404 calls for fresh preparation. On a 503, retry the same link
after the indicated delay.

The link contains the decryption key. Treat it as a bearer credential and
keep it out of logs. The envelope's `integrity.value` (keccak256) and `bytes`
bind the exact JSON bytes served. Pass the whole envelope unchanged as the
wallet tool's `reference` argument — as a value carried in a variable from the
producer result (`const ref = r.current_state_reads[0].read_calls_reference`),
in the same code block when the harness runs tool calls as code, never retyped
from `url`/`bytes`/`integrity` shown in an earlier turn, which is the observed
way smaller models end up with a parse, digest or 404 failure. A read bundle's
call ids (`state_call_id` on a position) come back as `results[].id` from the
wallet, which is the join key from result to row. No other tool
result is stored or replayed, and `/mcp` responses use
`Cache-Control: no-store`. No fixed request quota is guaranteed; clients must
honor HTTP 429 and the `Retry-After` header it carries. Owner positions use upstream `no-cache`
semantics. Indexed pool-state snapshots may be cached upstream for 180 seconds,
while PoolKeys and tick-liquidity data may be cached for 1,800 seconds. Polling
more frequently than those freshness windows does not produce fresher pool
data.

The token-list reference exists because a list is the largest thing an agent
is ever asked to carry between two servers, and the cost is not in fetching it
but in re-emitting it. The canonical list is 483 KB: about 146,000 tokens of
context to read, and roughly 49,000 output tokens — minutes of generation — to
write back out as a wallet's `propose_tokens` arguments.

`export_tokens` is the tool for that trip, and it is a separate tool
rather than a flag on `list_tokens` because it does a different job.
Listing answers a question the model reasons about — which address is the USDC
the user meant — so it returns entries and offers search, paging, and full
metadata to serve that. Exporting answers no question: it hands a wallet a
list to hold. So it returns a `token_list_reference` and a count and nothing
else, its stored body carries only the five fields a wallet acts on, and its
whole input surface is which chain and how many at most.

Scope an export by chain, but do not assume that fits it under a consumer's
limit. At the interface visibility threshold Ethereum carries roughly 5,600
tokens, BNB Chain 3,600, Base 2,600, and Arbitrum and Polygon about 1,000
each, against the 1,000 entries a wallet accepts in a single import. An export
past the importer's limit is refused whole rather than truncated, so a larger
`max_tokens` is not a safer one.

Every export therefore reports `complete`. False means more tokens exist at
that visibility than `max_tokens` allowed, and the stored list is a prefix
rather than the chain's list — a distinction nothing downstream could
otherwise draw, because the agent never sees an entry to miss.

Position-state plans use one Multicall3 `eth_call` at `pending`. TWAMM virtual
orders, when required, are simulated immediately
before the position read in that same call. Splitting them into separate calls
would discard the simulated state; the aggregate payload is read-only workflow
data and must never be broadcast. Each query carries a complete declarative
Multicall3 and child-result decode plan for local wallet execution. The wallet
returns raw bytes by default, decodes them on the user's device, and never
installs or executes codec code named by the remote plan.

Decode plans distinguish Solidity ABI decoding from protocol semantics.
Standard results use `function_result`; atomic position queries use
`multicall3` with an ABI and required child-result specification, or
`function_result_bytes_array` for a function returning nested `bytes[]`. A semantic
codec attached to an ABI output preserves the ABI-decoded value and adds the
interpreted value. A custom payload with no ABI envelope may instead use
`semantic_value`, which consumes the raw return bytes while the wallet retains
those bytes in the result. Codec IDs are
platform-neutral. Implementations explicitly identify their ecosystem; for
example, Ekubo's compact `SqrtRatio` codec names the pinned npm package URL,
export, version, and integrity for `@ekubo/sdk`. Wallets must run only a locally
installed, allowlisted implementation and must never fetch or execute code from
a decode plan.

For a new LP position, start with `get_position_pool_candidates`; do not
browse `prod-api` or infer a manager from an ABI resource. Its default
`min_tvl_usd=0` keeps initialized pools with negligible liquidity visible.
After the user selects an existing v3 pool, range, token maxima, and slippage,
call `prepare_lp_position_deposit`. Pass its exact
`execution_plan_reference` (URL plus digest) to the wallet MCP for policy
checking and exact-plan simulation. The wallet—not this
server—controls target, spender, selector, native-value, signing, and submission
authorization.

**Important:** See [`docs/lp-position-bounds.md`](docs/lp-position-bounds.md) for
how to calculate correct tick bounds. Ticks encode prices that must account for
token decimal differences. For example, an ETH/USDC pair with ETH at 18 decimals
and USDC at 6 decimals requires adjusting the price ratio by a factor of 10^(6-18)
before converting to ticks, resulting in tick values around -20M, not +76K. Incorrect
tick calculations cause deposits to fail or create positions at unintended prices.

If the wallet holds only one side, or amounts that do not fit the range, call
`prepare_lp_position_deposit_any_ratio` instead: it swaps and deposits in one
atomic plan sized on the swap's guaranteed minimum.

Every LP deposit needs a wallet with atomic batches. Without them, stop before any
swap, as no deposit can follow. Otherwise, for example from a third token or in a wallet
that can batch the deposit but not this swap with it, prepare and execute the swap as a
separate wallet plan. Wait for its successful receipt, measure the actual token balance,
reserve native gas, and only then size and prepare the LP deposit. Never use an
unconfirmed quote output as though it were a settled wallet balance.

Finish every swap before minting, and re-read the pool tick with
`current_state_query` afterwards — a position's token ratio follows the range
and the current price, not the amounts deposited, so a swap made after the mint
moves the tick and re-skews the position it was meant to balance.

For an existing position, call `prepare_lp_position_earnings_claim` with
the connected owner, chain, manager, and token ID from the owner-position list.
Run its pending current-state query with the supplied local decode plan, verify the
decoded owner against `expected_owner`, and include the current claim with its
unchanged execution plan in the wallet MCP handoff. The prepared call does not
remove liquidity, burn the NFT, or transfer it.

For partial or full withdrawals, execute and decode every position's pending
current-state query and choose an exact positive liquidity amount no greater
than its decoded liquidity. Call `prepare_lp_position_withdraw` with the
legacy single-position fields or a `withdrawals` array of up to 100 positions.
It resolves every PoolKey, bounds, manager overload, recipient, and fee/reward
behavior. A multi-position request returns one atomic wallet plan; the wallet
may batch these unrelated position calls into one EIP-7702 transaction. Wallet
tooling must not construct or alter calls. Each position NFT is preserved.

Every chain input accepts a JSON integer, decimal string, or hexadecimal
string. Responses use canonical decimal chain-ID strings. Pool fees are uint64
Q64 values and must always be passed and consumed as decimal or hexadecimal
strings, never JSON numbers.

Every executable preparation also includes a signer-neutral
`execution_plan_reference` handoff: an `artifact_reference` envelope naming
where the plan body is stored and an `integrity` block (keccak256 plus byte
count) over its exact bytes. The envelope describes none of the plan's
contents; the integrity-verified body is the only source of truth. The agent
relays only the envelope, unchanged; the
wallet fetches the body itself, recomputes the digest, refuses a mismatch, and
validates the plan as if it had been supplied inline. No timestamps travel in
the envelope: plan validity is enforced by the wallet's simulation against
current chain state, and storage expiry surfaces as a fetch 404. The stored
body's `ordered_steps` place approvals before the main execution and any
exact-output allowance cleanup after it, each as a decimal transaction object.
The `plan_id` commits to the chain, sender, destination, calldata, and native
value of every approval, execution, and cleanup transaction in the sequence.

Bind the actual wallet address as `sender` before preparation. Prefer the
connected account and call/simulate/submit abstractions exposed by wallet
tooling; the wallet refuses a fetched plan whose chain or sender disagrees
with its connected chain and account. Pass the whole envelope unchanged as the
wallet MCP's `reference` argument for it to fetch, verify, and execute in
order. The
wallet executes multi-step plans as one atomic batch; a plan that lists a
capability in `required_capabilities` the wallet does not implement must be
rejected, not adapted. Use Cast only when the
user selected it or no compatible wallet abstraction is available; the
execution-plan resource retains its exact fallback syntax without making Cast
the default.

`execution_plan_ready` means the quote, bounds, and unsigned calldata are
complete enough to hand to the wallet. `agent_confirmation_required` is false:
the wallet presents its simulated result and owns authorization. ERC20 plans
include the required unsigned approval
transaction(s) in addition to the unsigned swap or bridge transaction.
Exact-output Ekubo and 0x plans that create an allowance also include a
post-execution allowance reset.
The client should check current allowance before handing any still-required
approval step to the wallet.
`wallet_validation_required` remains true for every prepared plan.

The boundary mirrors the Ekubo interface: the public services provide token
data and route quotes, transaction construction applies the user's slippage,
and the user's connected wallet or provider handles balances, allowances,
current-state validation, gas estimation, signing, submission, and receipts.
The Recovery Fund's initial EIP-712 agreement is the one explicit exception to
the Ekubo wallet MCP handoff: that wallet intentionally exposes no arbitrary
typed-data signing tool. Its preparation result marks the incompatibility and
requires a separately selected connected wallet with `eth_signTypedData_v4`;
the resulting execution plan remains compatible with the Ekubo wallet MCP.

## Configuration

`wrangler.jsonc` configures the two fixed public Ekubo upstreams:

- `EKUBO_API_URL=https://prod-api.ekubo.org`
- `EKUBO_QUOTER_URL=https://prod-api-quoter.ekubo.org`

Never make an upstream URL a tool argument. Keeping upstreams
operator-controlled prevents the MCP server from becoming an arbitrary proxy.
The deployment also uses four Worker secrets:

- `ZERO_X_API_KEY`
- `ACROSS_API_KEY`
- `LAYER_ZERO_API_KEY`
- `LI_FI_API_KEY`

They are declared as required runtime secrets in `wrangler.jsonc`, so a deploy
fails rather than silently publishing disabled provider tools when a binding is
missing. Bind them to the production `mcp` Worker under **Settings > Variables
& Secrets**; Cloudflare build variables are not available at runtime.

0x requests use Swap API v2's AllowanceHolder endpoints. Across requests use
the Across API's `POST https://api.across.to/v1/quotes` with bearer
authentication; the API key identifies the integrator. LayerZero requests use the Value Transfer API at
`https://transfer.layerzero-api.com/v1` with `x-api-key` authentication:
`POST /quotes` for a transfer and `GET /status/{quoteId}` for its progress,
plus the unauthenticated `GET /chains` that maps EIP-155 chain IDs onto the
chain keys that API addresses. That catalog is cached for ten minutes per
isolate, because re-reading effectively static data would spend part of a
quote's own lifetime on it. LI.FI requests use `https://li.quest/v1` with
`x-lifi-api-key` authentication: `GET /quote` for an exact-input transfer,
`GET /quote/toAmount` for an exact-output one, and `GET /status` for its
progress. These credentials remain server-side and are never returned by a
tool. The Worker never receives wallet credentials.

LayerZero returns several routes per transfer (OFT, Stargate taxi and bus,
CCTP, Aori). The executable route with the largest destination amount is taken.
A route whose `userSteps` include an EIP-712 signature step is skipped: it needs
a `/submit-signature` round trip in the middle of execution, which an execution
plan — a fixed ordered set of transactions a wallet signs — cannot perform. The
approval spender is decoded out of the step LayerZero itself built and re-issued
for the exact transfer amount, which is what keeps the allowance on the
TransferDelegate rather than the LZMulticall wrapper the API documents as the
wrong spender.

LI.FI addresses chains by EIP-155 id and native currency by the zero address,
so neither needs translating, and it selects the route itself rather than
returning a set to choose between. Its `estimate.approvalAddress` is re-issued
as an exact-amount approval, and the `transactionRequest`'s chain is checked
against the transfer's origin rather than trusted. `GET /status` resolves a
LI.FI transfer by origin transaction hash only — a quote id is rejected — and
answers a hash it has not yet observed with a 404, which is reported as status
`NOT_FOUND` rather than raised so that a poll loop survives the window before
the origin transaction is indexed. A LI.FI transfer reports `REFUNDED` and
`PARTIAL` as substatuses of status `DONE`, so `substatus` rather than `status`
decides whether the funds arrived.

`mcp.ekubo.org` is the only name this server is published under. The default
`mcp.<subdomain>.workers.dev` hostname is unrouted in `wrangler.jsonc`
(`"workers_dev": false`), so a request on it never reaches the Worker.

To be precise about what that does: the account subdomain is a wildcard, so the
name still resolves and Cloudflare answers **404** at the edge — the same 404
returned for a name that was never a Worker at all. The DNS record does not
disappear; the routing does.

It is an unrouting rather than a redirect on purpose. An edge rule is scoped to
a zone, and `workers.dev` belongs to Cloudflare rather than to this account, so
there is no zone to attach a redirect rule to, and bouncing the name would mean
running the Worker on every request that arrives on it. Since the hostname was
never published, not answering is preferred to spending an invocation on it.

`preview_urls` defaults to whatever `workers_dev` is set to, so it is stated
separately above rather than left to follow this setting.

Set optional comma-separated `ALLOWED_HOSTNAMES` and `ALLOWED_ORIGINS`
variables if the deployment needs a stricter host list or cross-origin browser
MCP clients. The request's own hostname is always accepted as a browser origin;
non-browser MCP clients normally omit `Origin`.

## Jurisdiction restrictions

Policy `ekubo-token-jurisdictions-v2` implements the CLO decision of 2026-10-06
(EKU-853). It is an internal conservative product policy, not a legal opinion.

### Policy data

`src/jurisdiction-policy.json` is vendored byte-for-byte from
`EkuboProtocol/default-tokens` (`jurisdiction-policy/ekubo-token-jurisdictions-v2.json`),
where `scripts/jurisdiction-policy.ts` generates it and a daily workflow checks
it against the issuer registry. The interface vendors the same file as
`src/util/common/jurisdictionPolicy.json`. All three repositories pin its
SHA-256 in a test (`test/token-restrictions.test.ts` here), and metadata
reports it as `policy_digest`, so a change has to land everywhere with the same
digest. The country lists are a minimum product-policy floor, not a legal
determination.

The rule is a class rule, scoped by chain ID and exact contract address — never
by ticker, name, or mere presence on the chain:

- **`rhj_stock_token`** — Robinhood Assets (Jersey) Limited Stock Tokens
  (tokenised debt securities tracking equities and ETFs) on Robinhood chain
  (`4663`). Members come from the issuer's on-chain asset registry
  (`https://api.robinhood.com/rhj/assets`), the curated token list, and the v1
  list; each entry records its `provenance` (`source`, `ref`, `observed_at`).
  Membership is monotone: regeneration never drops an address because a source
  stopped listing it.
- **`non_class`** — exact addresses verified not to be Stock Tokens: native
  ETH, WETH (issuer token-contracts page and on-chain verification) and USDG
  (issuer token-contracts page), and STONX (Ekubo-issued). Being outside this
  class is not being outside all law.
- **`unknown`** — any other token on a covered chain. It is labeled, not
  refused: quotes and plans are still returned, with `coverage: "unknown"`,
  `execution_hold: true`, and `null` restriction lists, so a new issuer listing
  is never presented as an authoritative empty list.
- **`out_of_scope`** — a chain the policy does not cover.

A Stock Token is restricted on **both** sides — acquisition and sale — for
`AE`, `CA`, `CH`, `GB`, `SG`, `US` (offering exclusions) and `BY`, `CU`,
`IR`, `KP`, `MM`, `RU`, `SD`, `SS`, `SY`, `UA`, `VE` (issuer Prohibited
Investor jurisdictions). v2 has no disposal exemption.

### Quote metadata

Swap quotes (`get_quotes_with_plans`) are never refused on this metadata. Each quote and execution envelope
returns `jurisdiction` metadata: `policy_version`, `policy_digest`, `coverage`
(`complete` or `unknown`), `execution_hold`, the union of restricted ISO
alpha-2 jurisdictions with their ISO short names (`jurisdiction_names`), and
one entry per asset with its `side`, `classification`, `provenance`,
`restricted_jurisdictions`, `offering_exclusions`, `issuer_prohibited_investor`
and `execution_hold`. Every asset is listed, so an empty list is explicit
rather than missing. This applies to every quote provider, including
cross-chain outputs. An empty list means this policy lists no restriction, not
that the API certified eligibility. `coverage: "unknown"` (with `null` lists)
means the metadata is not authoritative for that asset and it must not be
executed until classified.

The agent/wallet must read `execution_notice` before signing or submitting any
approval or swap. It requires establishing the actual investor's relevant
jurisdiction and eligibility facts (location, residence or entity
incorporation, Regulation S US-person status, account/benefit, issuer
Prohibited Investor status); an agent/server IP is not evidence of any of
them, and an agent must not attest on the user's behalf. The API/MCP does not
receive, verify, store, or publish attestations or the user's declared
country. Metadata accompanies plan references and is preserved in the fetched
plan as `extensions["ekubo.jurisdiction"]`, so this is agent/client policy, not
automatic wallet or on-chain enforcement.

### This server only informs

Board direction (EKU-862, EKU-873, 2026-10-06): the server does not know,
infer or check the user's jurisdiction, never reads the connection's country,
and never refuses a request on jurisdiction grounds; the cloud wallet does not
check it either. The agent must know the user's jurisdiction before preparing
or executing anything that touches an asset with a nonempty or unknown
`restricted_jurisdictions` list, ask the user if it is not already known, never
infer it from an IP address, the environment or the wallet, and not proceed for
a user in a listed jurisdiction.

The same `jurisdiction` object is attached to the results of
`prepare_twamm_order`, `prepare_auction_create`, `prepare_lp_position_deposit`,
`prepare_lp_position_deposit_any_ratio`,
`prepare_fix_pool_price`, `prepare_oracle_capacity_expansion`, and
`prepare_transfers` when it sends a Stock Token (labeled `sell`) or an
unclassified ERC-20. Discovery is untouched: `list_tokens`, `get_token`, and
the opportunity tools list and price every asset.

## Abuse protection

The endpoint is public and unauthenticated, so there is no account to bill or
suspend. A caller is an IPv4 address or an IPv6 /64 — a single v6 address is
not an identity, since the smallest allocation a residential or cloud customer
receives is a /64 — taken from `cf-connecting-ip`, which Cloudflare sets on the
way in. `x-forwarded-for` is client-supplied and deliberately never consulted.

### Worker budgets

Four [Rate Limiting
bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
are declared in `wrangler.jsonc`. They exist separately because the failure
modes have different shapes and one requests-per-minute number cannot express
any two of them at once. `src/rate-limit.ts` holds the cost table.

| Binding | Window | Default | Bounds |
| --- | --- | --- | --- |
| `RATE_LIMITER_BURST` | 10s | 120 requests | A flood, visible within ten seconds rather than after a minute of it |
| `RATE_LIMITER` | 60s | 300 requests | Sustained request volume across every route |
| `RATE_LIMITER_TOOLS` | 60s | 120 units | Weighted tool cost: scraping and upstream load |
| `RATE_LIMITER_METERED` | 60s | 20 calls | Calls that spend 0x, Across, LayerZero, or LI.FI credit |

The unit scale is anchored at 1 = one ordinary `prod-api` read. A bulk or
fan-out read costs 3–4, a preparation that writes an artifact costs 3, a quote
comparison costs 10; `derive_pool_id`
and `decode_pool_config` touch nothing and cost nothing. A tool with no
entry in the table is charged 3 if it is a preparation and 2 otherwise, so a
tool added later without a deliberate price is over-charged rather than free.
At the defaults a caller gets roughly ten complete swap flows or a hundred
catalog reads a minute, and a catalog scrape stalls within seconds.

The two request budgets are sized for a client that opens *seven* sessions,
not one. A harness configured with the per-protocol endpoints connects to
`ekubo` and to each satellite protocol, and every one of those opens with a
stream GET, `initialize`, `notifications/initialized`, `tools/list`,
`resources/list`, and `prompts/list` — around forty requests from one caller
in a couple of seconds. They were 30 and 120, sized when a client opened one
session, and the first harness start after the split overran the burst budget
and took 429s on an arbitrary subset of the servers. None of that traffic
reaches a third party or costs a tool unit, which is why the two cost budgets
below did not move with them.

`RATE_LIMITER_METERED` is separate from `RATE_LIMITER_TOOLS` on purpose: it is
the budget that maps to an invoice, and no volume of cheap local calls should
be able to buy headroom in it. Tune any of these by editing `simple.limit` in
`wrangler.jsonc`; changing a `namespace_id` resets that budget's counters.

Every binding is optional at runtime. An unbound limiter admits everything,
which is what makes `wrangler dev` and an unprovisioned preview deployment
usable, and a limiter that throws also admits and logs
`rate_limiter_unavailable`: losing a counter must not lose the endpoint. The
counters are per-colo rather than globally consistent, which is the right trade
for a per-caller limit — one caller's requests land in one colo — and leaves
the distributed case to the edge rule below.

They are also eventually consistent *within* a colo, which matters the moment
anyone tries to verify this by hand. Measured against production when the
burst budget was 30: 60 requests issued back to back over one keep-alive
connection, 1.3 seconds total, returned 31 × 200 and then 429 from request 32
with `Retry-After: 10` — the budget behaving exactly as configured. The same
60 requests fired 25-at-a-time all returned 200, because concurrent requests
read the counter before any of their increments land. A burst test that passes
proves nothing; test sequentially, and issue more than the budget now allows.

Verifying `RATE_LIMITER_TOOLS` does not require spending anything upstream.
Cost is charged from the tool name before dispatch, so calling an expensive
tool with arguments that fail schema validation draws its full price and never
reaches a provider. For example, 31 invalid calls to `get_tokens` (4 units
each) exceed the 120-unit budget without making an upstream request. Do not
burst-test `RATE_LIMITER_METERED` the same way: those calls spend real 0x,
Across, LayerZero, and LI.FI credit.

Requests are also capped at 262,144 bytes (HTTP 413), 20 JSON-RPC messages, and
40 tool units (both HTTP 400), so one request cannot carry an unbounded number
of billable calls. The unit ceiling refuses rather than clamps: charging a
160-unit batch 40 units and serving it is precisely the hole a cost model is
supposed to close. No single tool reaches 40, so the ceiling only ever asks a
client to split a batch — and JSON-RPC batching was removed from the protocol
in revision 2025-06-18 anyway.

A rejection is an HTTP 429 with `Retry-After` in seconds. When the request was
a single identified JSON-RPC call it also carries a JSON-RPC error with code
`-32029` and a `data.scope` of `burst`, `sustained`, `tool_units`, or
`metered_providers`, so the agent driving the client reads why it was refused
and what to do differently rather than only that it was refused.

### Edge rule

The Worker budgets run per request, which means a volumetric flood still pays
for a Worker invocation each time. Put a zone-level [WAF rate limiting
rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) on
`ekubo.org` in front of them so the flood is dropped before it reaches this
code, and so a distributed attack — which per-colo counters see only a slice of
— is handled where the aggregate is visible:

- **When incoming requests match:** `(http.host eq "mcp.ekubo.org")`
- **Characteristics:** IP with NAT support
- **Rate:** 600 requests per 60 seconds
- **Action:** Block, for 60 seconds, with a custom JSON response carrying
  `Retry-After: 60`

Set it well above the Worker budgets. It is a circuit breaker for traffic that
is not worth a Worker invocation, not the limit that shapes normal use; the
Worker budgets are what actually bound cost and scraping, because only they
know what a request is asking for.

One caveat: **`workers_dev` is currently `true`**, so the Worker is also
reachable at its `*.workers.dev` hostname, and a zone rule on `mcp.ekubo.org`
does not apply there. Anything that must not be bypassed belongs in the Worker.
Set `workers_dev: false` once `mcp.ekubo.org` is the only intended entry point.

## Development

```sh
bun install
bun run contracts:generate # when ../evm-contracts deployments or ABIs change
bun run build
bun run test
bun run check
# Before first use and after schema changes, initialize both local databases.
bun -e 'for (const db of Bun.JSONC.parse(await Bun.file("wrangler.jsonc").text()).d1_databases) console.log(db.database_id)' |
  while read -r database_id; do
    cf d1 migrations apply "$database_id" --local --persist-to .wrangler/state || exit 1
  done
bun run dev
```

Connect MCP Inspector to `http://localhost:8787/mcp`, or to
`http://localhost:8787/mcp/<protocol>` for one protocol's tools.

`test/tool-acceptance.test.ts` drives representative journeys through the real
MCP boundary with mocked upstreams: catalog discoverability (descriptions,
required arguments, chain and amount units, read-only hints), an owner-positions
read with paging and its read-call reference, a position's fee APR from its
events and the reasons it can be unavailable, a transfers preparation through
reference fetch, integrity, retry and expiry, input validation, and upstream
timeouts, gateway errors and credential redaction. `AGENTS.md` lists what a
user-facing tool change must add there.

`bun run test:mcp-acceptance -- --cf` sends the scenarios in
`test/mcp-acceptance/` to small Workers AI models with the live `/mcp/ekubo`
catalog (plus the Cloud Wallet catalog, for handoffs) and checks the first tool
call of each. It runs the Cloud Wallet harness from a sibling checkout
(`CLOUD_WALLET_DIR`, default `../cloud-wallet`); `MCP_URL` selects another
endpoint, such as a local `wrangler dev`. The scenario format and options are in
cloud-wallet `docs/MCP-CONTEXT.md`. A full five-model run costs about 42,000
neurons, more than the 10,000-neuron free daily allowance, so it is not part of
CI.

## Wallet artifact storage

The [D1 schema](migrations/0001_artifacts.sql) uses one ordered primary key.
Its prefix is the expiry in milliseconds. Its suffix is the SHA-256 digest
of the link token. D1 holds encrypted bodies, including in its recovery
history. A wallet fetch rejects expired links before querying D1. Issuance
replaces the oldest expired row when possible, keeping the cost at one row
write. Every five minutes the same Worker deletes up to 20,000 rows per database in
batches of 100 if they expired more than 15 minutes ago. This leaves time
for reuse without extending any link's lifetime.

The Worker compresses bodies larger than 8 KiB when that saves bytes.
It rejects inputs over 16 MiB and encoded bodies over 1,900,000 bytes to
stay within D1's 2 MB row limit. Position reads are grouped by chain, with
at most 128 calls and 512 KiB per group. Consume every group for a chain.

The hosted Worker uses Cloudflare's request continent to choose a writer.
North and South America use `ARTIFACT_STORE_ENAM` (eastern North America).
Other locations, missing metadata and single-database deployments use
`ARTIFACT_STORE` (western Europe). The opaque ID identifies the issuing
database, so a wallet can fetch from any region. Existing links continue
to resolve in Europe. Treat IDs as opaque and pass URLs unchanged.

Apply the same migrations to both databases before deploying. Both use
automatic D1 read replication. The scheduled handler sweeps both, even if
one fails. To stop issuing in a region, keep its read binding and ID parser
available for at least the one-hour lifetime of outstanding links.

## Deployment

Production deployment is automatic through Cloudflare Workers Builds and its Git
integration. Merging or pushing a commit to `main` starts the Cloudflare build
and publishes the resulting deployment; there is no manual release command.

Do not run `wrangler deploy`, `bun run deploy`, or a separate CI deployment
after pushing. Those bypass the automatic release path and can produce a live
version that does not correspond to the Cloudflare Workers build for
`main`. GitHub Actions checks the source and bundle; Cloudflare Workers Builds
owns the deployment.

After the Cloudflare deployment completes, smoke-test the canonical production
origin:

```sh
curl https://mcp.ekubo.org/
curl https://mcp.ekubo.org/tools
MCP_ORIGIN=https://mcp.ekubo.org bun run smoke
npx @modelcontextprotocol/inspector@latest
```

`bun run smoke` checks root discovery, OpenAPI, the HTTP tool catalog, MCP
initialization, protocol-native tools, the contract resource templates, and
that each `/mcp/<protocol>` endpoint serves exactly the tools the deployed root
document says it does — against the deployment rather than against a list in
the script, so a deployment routing every slug back to the full catalog fails
rather than passing a check that only asked whether some tools came back.

Connect MCP Inspector to
`https://mcp.ekubo.org/mcp`, initialize the server,
list tools, list tokens, request same-chain and cross-chain quotes, and
prepare unsigned execution plans. Connect it to
`https://mcp.ekubo.org/mcp/<protocol>` as well: a narrower endpoint should
list only that protocol's tools, offer only its own skill resource, and open
with instructions that name no tool it does not serve. Validate every plan through the user's
connected wallet or provider before signing.

The implementation uses the recommended stateless `createMcpHandler` path and
does not require Durable Objects. Authorization is intentionally omitted
because all tools operate on public data and cannot mutate protocol or user
state. Signing and submission remain client-side.

## License

MIT, © 2026 Ekubo, Inc. See [LICENSE](LICENSE).

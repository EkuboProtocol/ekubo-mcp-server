# EVM interface transaction parity

Audited against `ekubo/interface` commit `a5e285a0b` on 2026-08-02. The MCP
server is EVM-only; this matrix covers every EVM transaction submission path in
the interface. The limit order rows were checked separately against EVM interface commit `0f959f8cc` on 2026-12-20. Starknet interface transactions are outside this server's chain
model and are not claimed here.

The invariant for every prepare tool is the same: the response supplies exact
calldata, native value, approvals, multicalls, and the complete ordered list of
top-level transactions. A wallet may validate, simulate, sign, and submit that
list, but must not construct calls or decide what transactions belong in it.

| Interface source                                                              | Action                                                         | MCP coverage                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- |
| `useEvmSwapMainAction.ts`                                                     | Ekubo/0x/Across swap or bridge                                 | `get_quotes_with_plans`                                                 |
| `useEvmSwapMainAction.ts`                                                     | Direct WETH wrap/unwrap                                        | `prepare_wrap_unwrap`                                          |
| `EvmCreatePosition.tsx`, `useDepositLiquidity.ts`                             | Initialize pool, mint position, deposit, refund native token (price checks per [LP deposit bounds](lp-deposit-bounds.md); interface side pending in #1787) | `prepare_lp_position_deposit`                                  |
| `useZap.ts`, `zap.ts` ("Any ratio", interface PRs #1779 and #1787, unmerged on 2026-12-28) | Swap part of the amounts, then mint or add liquidity | `prepare_lp_position_deposit_any_ratio` |
| `EvmManagePosition.tsx`                                                       | Add liquidity                                                  | `prepare_lp_position_deposit`                                  |
| `EvmManagePosition.tsx`, `useWithdrawLiquidityWrite.ts`                       | Partial/full withdrawal plus fees                      | `prepare_lp_position_withdraw`                                 |
| `EvmManagePosition.tsx`                                                       | Transfer LP NFT                                                | `prepare_lp_position_transfer`                                 |
| Position earnings controls                                                    | Collect standard LP fees                                | `prepare_lp_position_earnings_claim`                           |
| `EvmFixPrice.tsx`                                                             | Read current price, quote, approve, execute target-price route | `prepare_fix_pool_price`                                       |
| `limitOrderReads.ts`, `limitTicket.ts` | Discover keys, check live state and depth, derive limit terms | `list_limit_orders`, `get_limit_order`, `get_limit_order_book`, `quote_limit_order` |
| `useEvmLimitTicket.ts` | Fill a crossing order through the Yul router, then re-check the remainder after confirmation | `quote_limit_order_fill`, `prepare_limit_order_fill` |
| `useEvmLimitTicket.ts` | Mint an NFT and place resting size | `prepare_limit_order` |
| `LimitOrdersTable.tsx` | Collect and requeue, cancel, or withdraw a full fill | `prepare_limit_order_collection`, `prepare_limit_order_cancel` |
| `useEvmDcaCreateOrderData.ts`, `useCreateTwammOrderCall.ts`, `EvmAuction.tsx` | Create DCA/TWAMM order or join auction                         | `prepare_twamm_order`                                          |
| `useWithdrawProceeds.ts`                                                      | Collect TWAMM proceeds                                         | `prepare_twamm_order_collection`                               |
| `useStopTwammOrder.ts`                                                        | Collect proceeds and stop active TWAMM sale rates              | `prepare_twamm_order_stop`                                     |
| `useExecuteTwammVirtualOrders.ts`                                             | Permissionless virtual-order execution                         | `prepare_twamm_virtual_orders`                                 |
| `EvmCreateAuction.tsx`, `useCreateAuctionCall.ts`                             | Create auction                                                 | `prepare_auction_create`                                       |
| `EvmAuction.tsx`                                                              | Complete auction and optionally initialize graduation pool     | `prepare_auction_complete`                                     |
| `EvmAuction.tsx`                                                              | Collect creator proceeds                                       | `prepare_auction_creator_proceeds`                             |
| `EvmManualBoost.tsx`                                                          | Approve and boost a pool                                       | `prepare_manual_pool_boost`                                    |
| `EvmOracleCapacity.tsx`                                                       | Expand oracle capacity                                         | `prepare_oracle_capacity_expansion`                            |
| `EvmRevokeApprovals.tsx`                                                      | Revoke one or many ERC-20 approvals                            | `prepare_approval_revocations`                                 |
| `UnwrapOldGekubo.tsx`                                                         | Approve and route old gEKUBO unwrap                            | Not exposed: it routes through the retired HyperRouter        |
| `useEvmRewardsClaims.ts`                                                      | Claim one reward or aggregate independent claims               | `prepare_rewards_claim`                                        |
| `EvmRevenueBuybacks.tsx`                                                      | Collect ended orders, withdraw protocol fees, and roll tokens  | `prepare_revenue_buybacks`                                     |

STONX staking, voting, and voter-fee workflows are not exposed by MCP. The LP
rows exclude the canonical Ve33 position manager except for withdrawal:
`prepare_lp_position_withdraw` prepares `Ve33Positions.withdraw` (principal
only, no STONX reward claim) for leftover positions.

`useApprovalStatus.ts` is a shared transaction helper rather than a separate
business action. Every preparer that spends an ERC-20 includes its exact
approval transaction in the returned execution plan. The dedicated revocation
page is covered separately above.

## Jurisdiction restrictions

Audited against `ekubo/interface` `src/util/common/tokenRestrictions.ts` and its
`useTokenCountryRestriction` call sites on 2026-08-17. The interface disables the
action button; this server refuses to produce the plan. `src/token-restrictions.ts`
carries the same restriction data and the same evaluation order.

**One deliberate divergence, added 2026-09-05.** The interface gates on the token
alone, so it blocks both directions and a holder in a restricted region cannot
use it to sell an asset they already own. This server gates on the token *and*
the direction: where the restriction is offering-based rather than a sanctions
program, the disposal is prepared and only the acquisition is refused. The
column below therefore records which side of each call site is gated. Until
`useTokenCountryRestriction` grows the same distinction, the interface is
stricter than this server on exactly one case — selling a restricted asset for
an unrestricted one from `US`, `GB`, `CA`, `SG`, `AE`, or `CH`.

| Interface source                                       | Gated tokens          | MCP coverage                                                  | Side gated here                          |
| ------------------------------------------------------ | --------------------- | ------------------------------------------------------------- | ---------------------------------------- |
| `SwapMainActionButton.tsx`                             | input and output      | `get_quotes_with_plans`                                        | `token_out` only (`token_in` is a sell)  |
| `DcaMainActionButton.tsx`                              | input and output      | `prepare_twamm_order`                                          | `buy_token` only                         |
| `EvmCreatePosition.tsx`, `EvmManagePosition.tsx`       | base and quote        | `prepare_lp_position_deposit`                                  | both — adding liquidity acquires both    |
| `EvmCreateAuction.tsx`                                 | sell and buy          | `prepare_auction_create`                                       | `buy_token` only                         |
| `EvmOracleCapacity.tsx`                                | the selected token    | `prepare_oracle_capacity_expansion`                            | both — not a disposal                    |
| no interface equivalent                                | the pool pair         | `prepare_fix_pool_price`                                       | both — direction is set by target price  |

`useTokenCountryRestriction` is called in `EvmManagePosition.tsx` from
`AddLiquidityModal` only. Withdrawal, fee and proceeds collection, position
transfer, and approval revocation are ungated there and are ungated here: a
restriction prevents acquiring an asset, never exiting a position already held.

Three further tools were examined and are deliberately left ungated.
`prepare_pool_initialization` sets a starting price and moves no tokens.
`prepare_wrap_unwrap` is Ethereum mainnet only, where no restriction is
configured, and wraps the native token, which is exempt from a chain-wide rule
in any case. `prepare_manual_pool_boost` does spend both pool tokens, but it
funds an incentive rather than trading the asset, and its interface counterpart
`EvmManualBoost.tsx` is likewise not a `useTokenCountryRestriction` call site.

The pool price fix has no interface token-restriction call site. Its MCP tool
still surfaces jurisdiction metadata because it can emit a swap execution plan
for a caller-chosen pair.

The Starknet call sites (`StarknetCreatePosition.tsx`,
`StarknetManagePosition.tsx`) are outside this server's chain model, as
elsewhere in this document.

Plans matching interface submissions made with `forceAtomic` list
`atomic_batch` in `required_capabilities`. This currently includes swaps with
an approval or allowance cleanup. A wallet that does not implement a required capability must reject
such a plan rather than adapt it.

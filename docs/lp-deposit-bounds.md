# LP deposit bounds

How `prepare_lp_position_deposit` (`slippage_bps`) and
`prepare_lp_position_deposit_any_ratio` (`deposit_slippage_bps`) bound a deposit.
Both use `src/deposit-bounds.ts`: the same maxima and expected price give the same
calls. The any-ratio tool first trims what is left after its swap to the range's ratio. The
interface follows the same rule on EVM chains (`src/util/evm/depositBounds.ts`) and has
the same vectors (`test/fixtures/deposit-bounds.vectors.json`), except that its floor
without price checks is still one unit lower (see below) and the reported losses are
rounded up here.

These bounds cap what front-running a deposit can take. They do not prevent it,
and they assume the expected price was the market's in the first place.

## The problem

`Positions` checks only that the deposit gives at least `minLiquidity`. For fixed
maximum amounts, liquidity peaks at the price they fit and falls on both sides, at
different speeds when the range is off-center. A floor low enough for one edge of
the tolerance can be met far past the other. Until 0.69.0 the floor was the smaller
liquidity of the two edges. For a range of -25%/+5% at 1%, that accepted any
upward move.

## Choosing the tolerance

The caller always gives it, from 1 to 5000 bps, and it is used as given. The server
has no default and suggests no value from a pool's tick spacing. The interface
starts at 1% for a full-range pool ("Low"; about 5% and 10% for the next levels) and
allows at most 50%, the same maximum as here. A full-range pool's single tick step
says nothing about how far its price moves, so it is no reason for a wide tolerance.

## The rule

`s` is the expected square-root price: the indexed one, the one the plan's own swap
is expected to leave, or `initial_tick`'s for a new pool.

```
low  = isqrt(s² · 10000 / (10000 + bps))
high = isqrt(s² · (10000 + bps) / 10000)     both rounded to Core's compact format
```

That format has 62 significant bits or more and rounds down, so `low` can be under the
exact quotient by less than 10⁻¹⁴ bps. It is left so, as the interface checks the same
limits.

Liquidity is computed exactly as the contract does, which floors
`lower · upper / 2^128` before dividing for token0. The SDK's
`maxLiquidityForTokenAmounts` floors later and can be one unit higher; as a floor,
that would revert a one-sided deposit at an unchanged price.

**With price checks.** Two calls right before the deposit, in the same atomic
batch, revert unless the pool's price is within `[low, high]`. `minLiquidity` is
the smallest nonzero liquidity the maxima give at `s`, `low` and `high`, so it
accepts nearly every price within the tolerance that the amounts can fund. It can refuse
one between those three where they give less, such as near the end of the range or, with a
few base units, a unit less. A single
token still needs the price on its side of the range.

Each check is `quote(bytes)` on the Yul router, swapping one base unit with its
price limit at an edge: token0 for `low`, token1 for `high`. Core reverts with
`SqrtRatioLimitWrongDirection()` (`0xa574a6b4`) when the pool is already past the
limit, and the router passes that on. `quote` always undoes its swap, so nothing
moves, no approval is needed and a pool without liquidity keeps its price.
Extensions run first as they do in a swap, so TWAMM pools are checked after their
due orders. The two calls cost about 50,000 gas.

**TWAMM pools.** Positions sizes the deposit at the stored price, and only then does the
extension settle the orders due since the last block. Any move they make puts one side
over its maximum and reverts the deposit (`DepositFailedDueToPriceMovement`). So the plan
calls the extension's `lockAndExecuteVirtualOrders` right before the checks. Anyone may
make that call. It is not undone, so the checks and the deposit meet the same price.

**One-sided ranges.** When the expected price is at or past an end of the range, only
one token is used. The other is never sent or approved, whatever the caller gave:
with it, the deposit could go through once the price is inside the range. The plan
then reverts as soon as the price enters it. `maximum_amount0` and `maximum_amount1`
in the result are what the plan can take.

**Without price checks.** The check is used for pools with no extension, TWAMM,
Oracle, BoostedFees and MEVCapture, on chains with the router. On
MegaETH the router has code but every swap and quote reverts, as the chain lacks an
opcode Core's swaps use, so it counts as a chain without one. Extensions that need
a signature for every swap, such as Fynd, would make it always revert, and unknown
ones might. There the maxima are trimmed to the ratio at `s` and `minLiquidity` is
the *larger* liquidity of the two edges plus one unit, ignoring an edge past the end of
the range. The unit is there because the contract rounds liquidity down: with a few
base units, a price far past the edge can still give what the edge gives. Amounts too
small to tell the tolerance from the expected price are refused.
It accepts no harmful price past the tolerance, but leaves less room on one side:
-0.18%/+1% for -25%/+5% at 1%, and -0.07%/+1% for -25%/+2%. Past the end of the
range the position no longer changes, so a further move costs no more.
`price_check` is null and `accepted_pool_price_move_bps` gives the real room.

This holds only if the amounts sent are the trimmed ones: with more of one token the
same liquidity could be had at a price further off. The maxima are fixed in the
calldata and in the approvals, so both tools send exactly the amounts the floor was
computed from. That is why `prepare_lp_position_deposit_any_ratio` takes these pools
too: what its swap delivers above the minimum stays in the wallet, out of the
deposit's reach. (The interface refuses this on Starknet, where the positions
contract deposits whatever arrived. This server prepares no Starknet deposits.)

Neither tool prepares a deposit on a chain where Positions is not known to be deployed.
Some chains have two v3 Positions managers. A position can only be added to through the
one that minted it, so pass its `positions_address` with `add_liquidity`. Without it the
plan goes to the manager new positions are minted through, and the owner check fails for
a position of the other one.

## Worst-case loss

`worst_case_loss_bps` is what is lost when someone moves the price to the accepted
edge, the deposit runs, and the price returns: the value put in, less what the same
position is worth at `s`, as a share of the value put in. At 1%:

| Range | Smaller-edge floor | Price checks |
| --- | --- | --- |
| ±10% | 3.0 bps | 2.5 bps |
| -25%/+5% | 37.5 bps | 1.6 bps |
| -25%/+2% | 6.8 bps | 1.7 bps |
| -5%/+25% | 32.2 bps | 1.9 bps |
| ±0.5% | 12.5 bps | 12.5 bps |
| 0.3% above the price, both tokens given | 248 bps | 0 (token1 is not sent) |

Rounding to whole base units is not included: up to a unit of each token, which shows
with small amounts. It grows with the square of the tolerance and as the range narrows, and never
exceeds the tolerance.

## Atomic batches

The checks mean nothing in a separate transaction. Every deposit plan has more than
one step and requires `atomic_batch`; a wallet must not send the steps one by one.

A wallet policy that lists allowed calls must allow `quote(bytes)` (`0xedfa3568`) on
the Yul router, `0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6`, with no value. For TWAMM
pools it must also allow `lockAndExecuteVirtualOrders` on the pool's extension.

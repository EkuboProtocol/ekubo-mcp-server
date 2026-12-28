# LP deposit bounds

How `prepare_lp_position_deposit` (`slippage_bps`) and
`prepare_lp_position_deposit_any_ratio` (`deposit_slippage_bps`) bound a deposit.
Both use `src/deposit-bounds.ts`, and the same inputs give the same calls. The
interface is meant to follow the same rule; `test/fixtures/deposit-bounds.vectors.json`
holds the shared vectors.

These bounds cap what front-running a deposit can take. They do not prevent it,
and they assume the expected price was the market's in the first place.

## The problem

`Positions` checks only that the deposit gives at least `minLiquidity`. For fixed
maximum amounts, liquidity peaks at the price they fit and falls on both sides, at
different speeds when the range is off-center. A floor low enough for one edge of
the tolerance can be met far past the other. Until 0.69.0 the floor was the smaller
liquidity of the two edges. For a range of -25%/+5% at 1%, that accepted any
upward move.

## The rule

`s` is the expected square-root price: the indexed one, the one the plan's own swap
is expected to leave, or `initial_tick`'s for a new pool.

```
low  = isqrt(s² · 10000 / (10000 + bps))
high = isqrt(s² · (10000 + bps) / 10000)     both rounded to Core's compact format
```

Liquidity is computed exactly as the contract does, which floors
`lower · upper / 2^128` before dividing for token0. The SDK's
`maxLiquidityForTokenAmounts` floors later and can be one unit higher; as a floor,
that would revert a one-sided deposit at an unchanged price.

**With price checks.** Two calls right before the deposit, in the same atomic
batch, revert unless the pool's price is within `[low, high]`. `minLiquidity` is
the smallest nonzero liquidity the maxima give at `s`, `low` and `high`, so it
never rejects a price within the tolerance that the amounts can fund. A single
token still needs the price on its side of the range.

Each check is `quote(bytes)` on the Yul router, swapping one base unit with its
price limit at an edge: token0 for `low`, token1 for `high`. Core reverts with
`SqrtRatioLimitWrongDirection()` (`0xa574a6b4`) when the pool is already past the
limit, and the router passes that on. `quote` always undoes its swap, so nothing
moves, no approval is needed and a pool without liquidity keeps its price.
Extensions run first as they do in a swap, so TWAMM pools are checked after their
due orders. The two calls cost about 50,000 gas.

**Without price checks.** The check is used for pools with no extension, TWAMM,
Oracle, BoostedFees and MEVCapture, on chains with the router. Extensions that need
a signature for every swap, such as Fynd, would make it always revert, and unknown
ones might. There the maxima are trimmed to the ratio at `s` and `minLiquidity` is
the *larger* liquidity of the two edges, ignoring an edge past the end of the range.
It accepts no harmful price past the tolerance, but leaves less room on one side:
-0.18%/+1% for -25%/+5% at 1%, and -0.07%/+1% for -25%/+2%. Past the end of the
range the position no longer changes, so a further move costs no more.
`price_check` is null and `accepted_pool_price_move_bps` gives the real room.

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
| 0.3% above the price, both tokens given | 248 bps | 9.7 bps |

It grows with the square of the tolerance and as the range narrows, and never
exceeds the tolerance.

## Atomic batches

The checks mean nothing in a separate transaction. Every deposit plan has more than
one step and requires `atomic_batch`; a wallet must not send the steps one by one.

A wallet policy that lists allowed calls must allow `quote(bytes)` (`0xedfa3568`) on
the Yul router, `0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6`, with no value.

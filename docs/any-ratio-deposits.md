# Deposits from any amounts

`prepare_lp_position_deposit_any_ratio` takes any amounts of a pool's two tokens,
including only one, and any tick range. It works out how much to swap and returns
one atomic plan: approvals, swap, deposit, native refund, allowance cleanup.

It is a separate tool from `prepare_lp_position_deposit` because the two need
different inputs and opposite guidance. The existing tool takes maxima, never
swaps, and tells the agent to swap first and measure. This one needs two
tolerances, calls paid quote providers, and must not be run step by step.

## Example

```json
{
  "chain_id": "1",
  "sender": "0x1111111111111111111111111111111111111111",
  "core_address": "0x00000000000014aA86C5d3c41765bb24e11bd701",
  "pool_id": "0xde39735c66c6f51669c80e1fde362e42a1b1b927d49dee8d6577765a4e4d38c6",
  "tick_lower": -20390944,
  "tick_upper": -20191424,
  "amount0": "1000000000000000000",
  "amount1": "0",
  "swap_slippage_bps": 50,
  "deposit_slippage_bps": 100
}
```

## How the swap is sized

1. Take the amounts one unit of liquidity needs at the pool's indexed price. The
   swap is what brings the caller's amounts to that ratio (the formula behind the
   interface's `planZapSwap`, in exact integers). Below 0.1% of its side it is
   skipped.
2. Get an indicative quote for that size from Ekubo and 0x. It shows the real
   price after fees and impact, and what an Ekubo route puts through the target
   pool.
3. Size the swap again with both, then get firm quotes at that size.
4. Take the firm quote with the highest **minimum** output. Size the deposit on
   that minimum. Whatever arrives above it stays with the sender, except that 0x
   keeps output above its own quote.

There are never more than two quote rounds. What the second does not balance
exactly is left with the sender and reported in `terms.expected_left_with_sender`.

## The two bounds

Both are required, have no server default and are never widened.

| Argument | Bounds | Enforced by |
| --- | --- | --- |
| `swap_slippage_bps` | Swap output below its quote | The router's minimum output |
| `deposit_slippage_bps` | Pool price away from the expected price when the deposit runs | The deposit's `minLiquidity` |

The Positions contract checks liquidity, not price, so the price bound is turned
into the liquidity the amounts give at both of its edges, and the larger one is
used. That makes the bound hold in both directions. `prepare_lp_position_deposit`
uses the smaller, which can accept a move well past its tolerance towards the
nearer end of an off-center range. An edge past the end of the range binds
nothing, since every price beyond it gives the same position.

The cost is less room on one side when the price is close to the end of the
range. `accepted_pool_price_move_bps` gives the real room and a warning says when
it is under 10 bps.

`worst_case_loss_bps` is the share of the deposit a third party could take by
moving the price as far as is accepted and back. At 100 bps it is about 2.3 bps
for a range of ±10%, and it grows with the square of the tolerance and as the
range narrows. It assumes the expected pool price is the market's;
`above_swap_price_bps` shows whether it is.

## When the swap uses the same pool

An Ekubo quote states what each hop puts in and its fees. The server walks the
pool's indexed ticks with that to estimate the price the swap leaves, sizes the
deposit there, and centers the deposit bound on it. The move is reported and
warned about from 1%. The bound is not widened for it: if the estimate is wrong by
more than the bound, the plan reverts.

0x names the venues it fills from but not the pools. If Ekubo is among them the
result says the pool may be used and that the move is unknown.

## Checks on 0x transactions

The deposit relies on the swap's minimum, and a sender who holds more of a token
than they offered would not notice a short swap. So the 0x calldata is decoded
and refused unless it goes to AllowanceHolder, approves only AllowanceHolder,
sells exactly the token and amount asked for, sends exactly the native value,
names the sender as recipient, and carries the bought token and stated minimum.
The Settler address and the actions inside are not checked: Settler rotates, and
AllowanceHolder limits it to the amount sold. A refused quote is reported in
`unavailable_sources` and the other provider is used.

## Not supported

- **Uninitialized pools.** There is no pool price to size against, and whoever
  initializes first sets it. Use `prepare_lp_position_deposit` with
  `initial_tick`.
- **Prices instead of ticks.** See [LP position bounds](lp-position-bounds.md)
  for the conversion.
- **Wallets without atomic batches.** `atomicity.without_atomic_batch` gives the
  swap call and the deposit call to make after measuring what arrived.
- **Tokens that take a fee on transfer.** Less than the minimum arrives, so the
  deposit reverts or draws on the sender's other balance of that token.

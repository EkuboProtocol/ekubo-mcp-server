# Deposits from any amounts

`prepare_lp_position_deposit_any_ratio` takes any amounts of a pool's two tokens,
including only one, and any tick range the pool allows (full-range and stableswap
pools have only one). It works out how much to swap and returns
one atomic plan: approvals, swap, price checks, deposit, native refund, allowance
cleanup.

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
   interface's `planZapSwap`, in exact integers). It is skipped when less than 0.1%
   of the value would be left over without it.
2. Get an indicative quote for that size from Ekubo and 0x. It shows the real
   price after fees and impact, and what an Ekubo route puts through the target
   pool.
3. Size the swap again with both, then get firm quotes at that size.
4. Take the firm quote with the highest **minimum** output among those that leave
   something to deposit at the price their swap moves the pool to. Size the deposit on
   that minimum. Whatever arrives above it stays with the sender, except that 0x
   keeps output above its own quote.

There are never more than two quote rounds. What the second does not balance
exactly is left with the sender and reported in `terms.expected_left_with_sender`.
For a range on one side of the price, leftovers of the token it does not use are
never sent to the deposit.

## The two bounds

Both are required, have no server default and are never widened.

| Argument | Bounds | Enforced by |
| --- | --- | --- |
| `swap_slippage_bps` | Swap output below its quote, to the base unit. 0x rounds its minimum down, so it is asked for about a unit less than the tolerance | The router's minimum output |
| `deposit_slippage_bps` | Pool price away from the expected price when the deposit runs, up or down | On-chain price checks, see [LP deposit bounds](lp-deposit-bounds.md) |

For a full-range pool, whose single tick step says nothing about how far its price
moves, the interface starts at 1%. Take the user's own number all the same.

The deposit bound is the one `prepare_lp_position_deposit` uses: the same maxima and
expected price give the same calls. It assumes the expected pool price is the market's;
`above_swap_price_bps` is a warning sign, not proof: it compares the pool with the
swap's own price, which includes the swap's fees and impact.

Front-running the swap can cost up to `swap_slippage_bps` of its output, in
addition to the deposit's `worst_case_loss_bps`.

## When the swap uses the same pool

An Ekubo quote states what each hop puts in and its fees. The server walks the
pool's indexed ticks with that to estimate the price the swap leaves, sizes the
deposit there, and centers the deposit bound on it. The move is reported and
warned about from 1%, with what the deposit loses if trading brings the price
back. That loss and the swap's own price impact happen without any attacker, so
`worst_case_loss_bps` leaves them out. The bound is not widened for it: if the estimate is wrong by
more than the bound, the plan reverts.

The estimate rounds each step as Core does, but leaves out Core's stops at boundaries
of its tick bitmap, each of which can cost a base unit or two of the input. That is
nothing for ordinary amounts. For a swap of a few dozen units it can be more than the
deposit tolerance, so swaps under 100,000 base units through the target pool carry a
warning.

0x names the venues it fills from but not the pools or how far it moves them. On
a fork, a 1 ETH swap for EKUBO through 0x moved the target pool past a 1%
tolerance by itself, so the plan reverted with nobody attacking. So 0x is asked to
leave Ekubo's v3 pools out (`excludedSources=Ekubo_V3`), and Ekubo's own quotes
cover them. If an answer still names Ekubo, the result says that the pool may be
used and that the move is unknown.

## Checks on 0x transactions

The deposit relies on the swap's minimum, and a sender who holds more of a token
than they offered would not notice a short swap. So the 0x calldata is decoded
and refused unless it goes to AllowanceHolder, approves only AllowanceHolder,
sells the token asked for and at most the amount, sends exactly the native value,
names the sender as recipient, and carries the bought token and stated minimum.
The contract behind AllowanceHolder must be a Settler, since only a Settler is known
to enforce that minimum. Settlers are replaced every few weeks, so their addresses are
derived from 0x's deployer (`src/zero-x-settler.ts`), which no one else can deploy
from. That does not show that 0x still uses it: only its registry's `ownerOf(2)` and
`prev(2)` do, and the server reads no chain state, so 0x's API is trusted to name a
current one. The actions inside are not checked; the Settler reverts if they miss the
minimum. It may take less than the amount, so the plan clears the approval
it made for the swap. An allowance the sender already had is left as
it was if it is large enough, as the plan then makes none. A smaller one is replaced and
cleared.

Also refused: a quote that sells less than was asked or may fill in part, one whose
minimum is not within `swap_slippage_bps`, and an Ekubo quote on a chain where the
router cannot swap. A refused quote is reported in `unavailable_sources` and the other provider is
used.

## Not supported

- **Uninitialized pools.** There is no pool price to size against, and whoever
  initializes first sets it. Use `prepare_lp_position_deposit` with
  `initial_tick`.
- **Prices instead of ticks.** See [LP position bounds](lp-position-bounds.md)
  for the conversion.
- **Wallets without atomic batches.** They must not swap either, as no deposit can
  follow: sent one by one, its price checks protect nothing and anyone could take the
  native refund. `atomicity.separate_swap` is for a wallet that can batch the deposit
  but not this swap with it: the swap call, and the deposit call to make after
  measuring what arrived.
- **Tokens that take a fee on transfer.** Less than the minimum arrives, so the
  deposit reverts or draws on the sender's other balance of that token. The pair is
  refused when 0x reports a transfer tax for either token.

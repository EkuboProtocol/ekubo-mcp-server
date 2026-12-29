# MCP context budget

Everything a client loads at session start is paid for on every turn of every
agent session: the `initialize` instructions, the whole `tools/list` and
`resources/list`. The rule is tighter language that is at least as precise, and
nothing in the initial context that is not needed to pick the right tool and
fill its arguments. The method is shared with the cloud wallet
(`cloud-wallet/docs/MCP-CONTEXT.md`).

## What is measured

`test/context-budget.test.ts` drives `initialize`, `tools/list` and
`resources/list` through the worker for `/mcp` and every `/mcp/<protocol>`
endpoint and enforces JSON-character budgets per endpoint and for the largest
single tool. `MCP_CONTEXT_DUMP=<dir> bun test test/context-budget.test.ts`
writes each endpoint's payloads for token counting.

o200k tokens, instructions + tools/list + resources/list:

| Endpoint     | Tools | Original | EKU-971 | EKU-991 | tools/list (EKU-991) | Largest tool |
| ------------ | ----: | -------: | ------: | ------: | -------------------: | -----------: |
| `/mcp`       |   100 |   72,327 |  40,505 |  31,494 |               29,010 |        1,105 |
| `/mcp/ekubo` |    51 |   44,788 |  23,963 |  17,440 |               16,132 |        1,105 |
| `/mcp/safe`  |     6 |    6,322 |   3,195 |   2,622 |                2,294 |          497 |

EKU-994 then split Ekubo's 51 tools across two endpoints; `/mcp` is unchanged:

| Endpoint               | Tools | Total  | tools/list | Instructions | Resources |
| ---------------------- | ----: | -----: | ---------: | -----------: | --------: |
| `/mcp/ekubo`           |    34 | 13,187 |     11,816 |          960 |       411 |
| `/mcp/ekubo-advanced`  |    17 |  5,321 |      4,312 |          826 |       183 |

EKU-1123 added combined endpoints, which state the shared paragraphs once per
connection instead of once per protocol (0.50.0 measurements):

| Selection                                   | Separate connections | `/mcp?protocols=` | Saved |
| ------------------------------------------- | -------------------: | ----------------: | ----: |
| Cloud Wallet default (8 bundled, no advanced) |               34,249 |            27,624 | 6,625 |
| `ekubo+ekubo-advanced`                      |               19,026 |            17,818 | 1,208 |
| `ekubo+uniswap`                             |               18,914 |            17,941 |   973 |

Every endpoint except `/mcp/safe` carries the CLO jurisdiction notice and the
jurisdiction-metadata paragraph verbatim, about 480 tokens, and
`get_quotes_with_plans` carries the notice again in its description. Raise a
budget only with a reason the extra tokens buy. The bundled tools budget grew
from 139,500 to 142,500 characters for nine limit order tools. Keeping the
order key, both sides of the quote and all four decoded fields in the schemas
lets clients distinguish an immediate fill from a resting order and preserve
the original minimum. The Ekubo and combined endpoint budgets are unchanged. One such raise: every non-Safe
instructions budget grew by 550 characters (about 115 tokens) for the opening
scope sentence, after agents read the handoff rules as a ban on the user's own
cast/sncast work outside this server. Restrictive rules in this text are scoped
to this server's tools and plans; do not write one as a blanket prohibition.
Another: the `/mcp/ekubo` tools budget grew by 500 characters (about 85 tokens) so
`get_token` and the token output schemas can say that amounts and `usd_price` are per
raw token and how `multiplier` converts them to shares; without it an agent quotes a
stock-split token's price or amount wrong by the split ratio.
And: the `/mcp/curve` tools budget grew from 5,000 to 12,000 characters (largest tool
2,200) for the five Curve preparation tools (deposit, gauge stake and unstake, reward
claim, withdraw), whose two-call quote/resume arguments must be named in the schema
so an agent never computes a minimum itself. The `use-curve` skill then grew `/mcp`
instructions from 9,000 to 9,200 characters and resources from 4,200 to 4,400, and
`/mcp/curve` resources from 300 to 850: the Curve line names the skill and says that
only gauge-staked LP earns CRV and most Merkl incentives, claimed with
`prepare_merkl_claim`, so "stake my LP for the Merkl rewards" reaches the gauge stake
rather than a claim tool, and the skill is listed like every other protocol's.
The security review of those tools (EKU-3311) then grew the `/mcp/curve` tools budget
from 12,000 to 15,500 characters (largest tool 2,800): every Curve preparation tool now
takes a `confirmation` object carrying the wallet-decoded factory record of the pool
(coins, gauge, stable-ng implementation or twocrypto-ng version, and for claims the
gauge's own reward list), and the server refuses to build a plan unless it matches.
Without it a wrong or spoofed Curve API entry reaches an execution plan and only an
agent reading a `checks` list stands between it and the user's funds.
EKU-3319 then grew it from 15,500 to 16,000 characters for `get_curve_pool`'s
`policy_caps` argument and the sentence naming `suggested_policy_rules`: without
them an agent setting up automated farming writes Cloud Wallet rules by hand,
and a signature or argument that does not match the plans' calldata silently
sends every plan to owner review.
The `/mcp` tools budget then grew from 142,500 to 145,000 characters (it had 432 left)
for `prepare_lp_position_deposit_any_ratio`, about 2,300 characters. It names two
separate slippage bounds, what each protects, and that a wallet without
atomic batches must stop before any swap; without them an agent treats the deposit's price tolerance as
ordinary swap slippage or sends the steps one by one. The Ekubo and combined
endpoints fit their existing budgets.

## How the catalog is kept small

- **Published versus enforced schemas.** `src/mcp-catalog.ts` replaces the
  SDK's `tools/list`. Handlers still validate against the registered zod
  schemas; the published copy drops the draft marker, default
  `additionalProperties`, `.safe()` integer bounds and string `propertyNames`,
  merges `anyOf` branches that differ only in type (lossless, because
  type-specific keywords apply only to their own type), names shared formats
  (`address`, `decimal integer`, `bytes32 hex`) instead of spelling the regex,
  and sends only annotations that differ from the MCP defaults.
- **Output schemas** are a reading guide: they list the fields an agent
  reads to decide its next call and drop `required`, `additionalProperties`
  and `pattern`. Every `artifact_reference` envelope is named rather than
  spelled out: the agent passes it on without reading inside it.
- **Repeated nested objects are named once.** `catalogSummary()` publishes a
  schema such as a PoolKey argument or the `jurisdiction` result block as `{ type, description }` with a one-line
  description of its fields, wherever it appears. The handler still parses
  the full zod shape.
- **Server limits are not published.** Bounds no sensible argument reaches
  (tick ranges, fee ceilings, uint32 durations, 78-digit strings, array
  maxima) are enforced by the handler and reported in its error.
- **Argument descriptions say what the name and format do not.** A format
  label is not repeated when the description already names it; a tool's
  description is not restated in its arguments; multi-step detail lives in
  the `ekubo://docs/*` resource that already covers it.
- **Say each rule once.** The instructions carry what an agent needs before
  its first call: routing, the swap call shape, the jurisdiction notice, the
  reference pass-through rule, where workflows live, and endpoint scope.
  Tool-family workflow lives in that tool's description, or in
  `ekubo://docs/agent-workflow`, `ekubo://docs/lp-position-workflow`,
  and `ekubo://docs/execution-plan`, read on
  demand.
- Tool and argument names never change for size: gateways and clients cache
  the catalog by name.

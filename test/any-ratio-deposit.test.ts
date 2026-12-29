import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { EVM_MAX_SQRT_RATIO, toSqrtRatio } from "@ekubo/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, parseAbi, stringToHex, toFunctionSelector } from "viem";
import {
  amountsAfterSwap,
  liquidityFor,
  type PairAmounts,
  planRatioSwap,
  poolPrice,
  priceDifferenceBps,
  type RangePrices,
  settleRatioSwap,
  sqrtPriceAfterInputs,
} from "../src/any-ratio-math.js";
import { ARTIFACT_TTL_SECONDS } from "../src/artifact-store.js";
import { depositBounds, trimToRatio } from "../src/deposit-bounds.js";
import { POSITIONS_V3_ADDRESSES } from "../src/contracts.js";
import worker from "../src/index.js";
import { POSITIONS_DEPOSIT_ABI } from "../src/liquidity.js";
import { derivePoolId } from "../src/pools.js";
import { YUL_ROUTER_ABI, YUL_ROUTER_ADDRESS } from "../src/yul-router.js";
import { fakeArtifactStore } from "./fake-d1.js";

const E18 = 10n ** 18n;
const at = (tick: number) => toSqrtRatio(tick, "evm");
const range = (tick: number, lower: number, upper: number): RangePrices => ({
  sqrtPrice: at(tick), sqrtPriceLower: at(lower), sqrtPriceUpper: at(upper),
});
const swapAtPoolPrice = (amounts: PairAmounts, prices: RangePrices) => {
  const swap = planRatioSwap(amounts, prices);
  if (swap === null) return amounts;
  const { numerator, denominator } = poolPrice(prices.sqrtPrice);
  const bought = swap.sellToken0
    ? (swap.amount * numerator) / denominator
    : (swap.amount * denominator) / numerator;
  return amountsAfterSwap(amounts, { sellToken0: swap.sellToken0, sold: swap.amount, bought });
};

/** The bounds of a pool whose price a plan cannot check on chain. */
const depositTerms = (maximum: PairAmounts, prices: RangePrices, toleranceBps: number) =>
  depositBounds({ maximum, range: prices, toleranceBps, checksPrice: false });

describe("any-ratio maths", () => {
  const cases: [string, PairAmounts, RangePrices][] = [
    ["only token0", { amount0: E18, amount1: 0n }, range(0, -100_000, 100_000)],
    ["only token1", { amount0: 0n, amount1: E18 }, range(0, -100_000, 100_000)],
    ["both, lopsided", { amount0: E18, amount1: E18 / 5n }, range(3_000, -250_000, 20_000)],
    ["a price far from 1", { amount0: E18, amount1: 0n }, range(-20_290_474, -20_390_000, -20_190_000)],
  ];
  for (const [name, amounts, prices] of cases) {
    it(`leaves next to nothing over: ${name}`, () => {
      const after = swapAtPoolPrice(amounts, prices);
      const terms = depositTerms(after, prices, 100)!;
      expect(after.amount0 - terms.expected.amount0).toBeLessThan(after.amount0 / 100_000n + 2n);
      expect(after.amount1 - terms.expected.amount1).toBeLessThan(after.amount1 / 100_000n + 2n);
    });
  }

  it("sells everything the range does not take when the price is outside it", () => {
    const amounts = { amount0: 5n * E18, amount1: 3n * E18 };
    expect(planRatioSwap(amounts, range(0, 10_000, 20_000))).toEqual({ sellToken0: false, amount: 3n * E18 });
    expect(planRatioSwap(amounts, range(0, -20_000, -10_000))).toEqual({ sellToken0: true, amount: 5n * E18 });
    expect(planRatioSwap({ amount0: E18, amount1: 0n }, range(0, 10_000, 20_000))).toBeNull();
  });

  it("skips a swap below 0.1% of its side, unless nothing could be deposited without it", () => {
    const prices = range(0, -100_000, 100_000);
    const fits = swapAtPoolPrice({ amount0: E18, amount1: 0n }, prices);
    expect(planRatioSwap({ ...fits, amount0: fits.amount0 + E18 / 1_000_000n }, prices)).toBeNull();
    // Right at the top of the range almost no token0 is needed, but some is.
    const edge = range(99_990, -100_000, 100_000);
    const swap = planRatioSwap({ amount0: 0n, amount1: E18 }, edge)!;
    expect(swap.sellToken0).toBe(false);
    expect(swap.amount * 1_000n).toBeLessThan(E18);
  });

  it("estimates a small swap through a full-range pool", () => {
    const ends = [{ tick: -88_722_835, delta: 1_000n * E18 }, { tick: 88_722_835, delta: -1_000n * E18 }];
    const pool = { sqrtPrice: at(0), tick: 0, liquidity: 1_000n * E18, ticks: ends, fee: 0n, tickSpacing: null };
    // The capacity up to the end of the pool does not fit in uint128.
    const up = sqrtPriceAfterInputs(pool, [{ isToken1: true, amount: E18, skipAhead: 0 }])!;
    const down = sqrtPriceAfterInputs(pool, [{ isToken1: false, amount: E18, skipAhead: 0 }])!;
    expect(priceDifferenceBps(poolPrice(up), poolPrice(at(0)))).toBeCloseTo(20.01, 1);
    expect(priceDifferenceBps(poolPrice(down), poolPrice(at(0)))).toBeCloseTo(-19.97, 1);
  });

  it("finishes sizing a swap of a few thousand units", () => {
    const prices = range(0, -100_000, 100_000);
    const first = planRatioSwap({ amount0: 0n, amount1: 10_000n }, prices)!;
    // The size bisects to neighbours that can get no closer.
    for (const bought of [102n, 101n, 99n, 50n, 1n]) {
      const settled = settleRatioSwap({ amount0: 0n, amount1: 10_000n }, prices, { numerator: 100n, denominator: bought }, first, () => prices.sqrtPrice);
      expect(settled!.amount).toBeGreaterThan(0n);
      expect(settled!.amount).toBeLessThan(10_000n);
    }
    for (let amount = 1n; amount < 60n; amount++) {
      settleRatioSwap({ amount0: amount, amount1: 0n }, prices, { numerator: 98n, denominator: 100n }, { sellToken0: true, amount }, () => prices.sqrtPrice);
    }
  });

  it("swaps when next to nothing could be deposited without it", () => {
    const edge = range(99_990, -100_000, 100_000);
    expect(planRatioSwap({ amount0: 1n, amount1: E18 }, edge)?.sellToken0).toBe(false);
  });

  it("rejects amounts too small to deposit", () => {
    expect(depositTerms({ amount0: 0n, amount1: 1n }, range(0, -100_000, 100_000), 100)).toBeNull();
  });

  for (const [name, prices] of [
    ["centered", range(0, -100_000, 100_000)],
    ["close to the upper end", range(0, -250_000, 15_000)],
    ["close to the lower end", range(0, -15_000, 250_000)],
    ["narrower than the tolerance", range(0, -5_000, 5_000)],
    ["upper end inside the tolerance", range(0, -200_000, 2_000)],
  ] as const) {
    for (const tolerance of [10, 100, 1_000]) {
      it(`never accepts a price past the tolerance: ${name}, ${tolerance} bps`, () => {
        const after = swapAtPoolPrice({ amount0: E18, amount1: 0n }, prices);
        const terms = depositTerms(after, prices, tolerance)!;
        const accepts = (sqrtPrice: bigint) =>
          liquidityFor(terms.maximum, { ...prices, sqrtPrice }) >= terms.minimumLiquidity;
        expect(accepts(prices.sqrtPrice)).toBe(true);
        const width = Math.log(1 + tolerance / 10_000) * 1e6;
        for (const side of [-1, 1]) {
          const edge = Math.trunc(side * (width + 20));
          const isPastRange = edge > 0 ? at(edge) >= prices.sqrtPriceUpper : at(edge) <= prices.sqrtPriceLower;
          // Beyond the range every price gives the same position as its end.
          if (!isPastRange) expect(accepts(at(edge))).toBe(false);
        }
        for (const [move, sign] of [[terms.acceptedMoveBps.down, -1], [terms.acceptedMoveBps.up, 1]] as const) {
          if (move === null) continue;
          expect(Math.abs(move)).toBeLessThanOrEqual(tolerance + 0.01);
          const tick = Math.log(1 + move / 10_000) * 1e6;
          expect(accepts(at(Math.trunc(tick - sign * 3)))).toBe(true);
          expect(accepts(at(Math.trunc(tick + sign * 3)))).toBe(false);
        }
      });
    }
  }

  it("puts the worst loss at what moving the price there and back would take", () => {
    const prices = range(0, -100_000, 100_000);
    const after = swapAtPoolPrice({ amount0: E18, amount1: 0n }, prices);
    const terms = depositTerms(after, prices, 100)!;
    const [a, b] = [Math.exp(-0.05), Math.exp(0.05)];
    const losses = [terms.acceptedMoveBps.down!, terms.acceptedMoveBps.up!].map((bps) => {
      const s = Math.sqrt(1 + bps / 10_000);
      const paid = 1 / s - 1 / b + (s - a);
      const worth = 1 - 1 / b + (1 - a);
      return ((paid - worth) / paid) * 10_000;
    });
    expect(terms.worstCaseLossBps).toBeCloseTo(Math.max(...losses), 1);
    expect(terms.worstCaseLossBps).toBeGreaterThan(0);
  });

  it("walks initialized ticks to find where a swap leaves the pool", () => {
    const pool = {
      sqrtPrice: at(0), tick: 0, liquidity: 3n * E18,
      ticks: [{ tick: -10_000, delta: E18 }, { tick: -1_000, delta: 2n * E18 }, { tick: 1_000, delta: -2n * E18 }, { tick: 10_000, delta: -E18 }], fee: 0n, tickSpacing: 1_000,
    };
    const X = 1n << 128n;
    const toFirst = (3n * E18 * (at(1_000) - at(0))) / X;
    const beyond = (E18 * (at(5_000) - at(1_000))) / X;
    const up = sqrtPriceAfterInputs(pool, [{ isToken1: true, amount: toFirst + beyond, skipAhead: 0 }])!;
    expect(Number(up) / Number(at(5_000))).toBeCloseTo(1, 9);
    expect(pool.sqrtPrice).toBe(at(0));
    const down = sqrtPriceAfterInputs(pool, [{ isToken1: false, amount: toFirst + beyond, skipAhead: 0 }])!;
    expect(Number(down) / Number(at(-5_000))).toBeCloseTo(1, 4);
    expect(sqrtPriceAfterInputs(pool, [{ isToken1: true, amount: 100n * E18, skipAhead: 0 }])).toBeNull();
  });

  // Start and end as the contracts give them: evm-contracts v3.4.0's
  // tickToSqrtRatio and nextSqrtRatioFromAmount0/1, run on a local chain.
  for (const [tick, liquidity, amount, isToken1, start, end] of [
    [9296979, 500090n, 81n, false, 35534628106251605368384181734297382682624n, 34950053167691952391374969299745938341888n],
    [88722835, 1000000000000000000n, 50n, false, 6276949602062853172742588666607187473671941430179807625216n, 6805647338418769269267492148635364229120000000000000000n],
    [88722835, 1000000000000000000n, 1n, false, 6276949602062853172742588666607187473671941430179807625216n, 340282366920938463463374607431768211456000000000000000000n],
    [0, 1000000000000000000000n, 1000000000000000000n, false, 340282366920938463463374607431768211456n, 339942424496442021441932674765214973952n],
    [0, 1000000000000000000000n, 1000000000000000000n, true, 340282366920938463463374607431768211456n, 340622649287859401860134555468666241024n],
    [-27515856, 15531423637441441n, 1000000000000000n, false, 360454307388982698385257286074368n, 360454282805143929703273844441088n],
    [-27515856, 15531423637441441n, 10000n, true, 360454307388982698385257286074368n, 360454526481819816434945864237056n],
    [9210336, 777n, 3n, false, 34028083954295334406885653487002268467200n, 26439939909756918611118964392707357671424n],
    [9210336, 777n, 3n, true, 34028083954295334406885653487002268467200n, 34029397785827847682763342835214280818688n],
    [30000000, 12345678901n, 7n, false, 1112380626130057095316030365093917402054262784n, 1110498767559653799497526698053936410890600448n],
    [-60000000, 12345678901n, 1000000000000000000n, false, 31842818564284480009867576n, 31842577204288147368359408n],
    [60000000, 12345678901n, 100000000000000000000n, true, 3636364318804078416073959355452193123354854303989760n, 3639120606000996971856776095971679121630972505751552n],
  ] as const) {
    it(`moves the price as Core does: ${amount} of token${isToken1 ? 1 : 0} into ${liquidity} at tick ${tick}`, () => {
      expect(at(tick)).toBe(start);
      const ticks = [{ tick: -88_722_835, delta: liquidity }, { tick: 88_722_835, delta: -liquidity }];
      const pool = { sqrtPrice: start, tick: tick === 88_722_835 ? tick - 1 : tick, liquidity, ticks, fee: 0n, tickSpacing: null };
      expect(sqrtPriceAfterInputs(pool, [{ isToken1, amount, skipAhead: 0 }])).toBe(end);
    });
  }

  // Four swaps in a row on a mainnet fork, in a pool made for it.
  it("follows the deployed Core across ticks and a change of liquidity", () => {
    const L = 11_987_063_915_849n;
    const ticks = [
      { tick: 2_165_000, delta: L }, { tick: 2_168_000, delta: 148_104_712n }, { tick: 2_169_000, delta: -145_580_311n },
      { tick: 2_170_000, delta: -L }, { tick: 2_171_000, delta: -2_524_401n },
    ];
    for (const [sqrtPrice, tick, liquidity, isToken1, amount, after] of [
      [1006097457146042068095002254234076839936n, 2_168_118, L + 148_104_712n, true, 33_383_121_984n, 1007044639959246115784710979457885667328n],
      [1007044639959246115784710979457885667328n, 2_170_000, 2_524_401n, false, 9_542_668_461n, 1004678855402007818361751704953373589504n],
      [1004678855402036205761058831403002626048n, 2_165_295, L, true, 83_380_971_378n, 1007548242565494737155014400108465750016n],
      [1007548242565494737155014400108465750016n, 2_170_999, 2_524_401n, false, 4_054_529_534n, 1006038099177818198789533238844167553024n],
    ] as const) {
      const pool = { sqrtPrice, tick, liquidity, ticks, fee: 9223372036938460n, tickSpacing: 1_000 };
      expect(sqrtPriceAfterInputs(pool, [{ isToken1, amount, skipAhead: 0 }])).toBe(after);
    }
  });

  // Core's results, from a test of v3.4.0 by the reviewer of this code. Between
  // its ticks the bitmap has a boundary at -13,952,000, where Core rounds.
  it("stops where Core's search of the tick bitmap does", () => {
    const pool = {
      sqrtPrice: at(-13_960_000), tick: -13_960_000, liquidity: 2_200_000n, fee: (1n << 64n) / 2_000n, tickSpacing: 1_000,
      ticks: [{ tick: -14_000_000, delta: 2_200_000n }, { tick: -13_956_000, delta: -100_000n }, { tick: -13_954_000, delta: -100_000n }, { tick: -13_000_000, delta: -2_000_000n }],
    };
    for (const [skipAhead, tick] of [[0, -13_912_775], [1, -13_911_586]] as const) {
      const price = sqrtPriceAfterInputs(pool, [{ isToken1: true, amount: 50n, skipAhead }])!;
      expect(price).toBeGreaterThanOrEqual(at(tick));
      expect(price).toBeLessThan(at(tick + 1));
    }
  });

  it("does not cross a gap in the liquidity that a unit of rounding keeps Core from", () => {
    const L = 1_247_981_600_000_000n;
    const pool = {
      sqrtPrice: at(-26_688_500), tick: -26_688_500, liquidity: L, fee: (1n << 64n) / 10_000n, tickSpacing: 100,
      ticks: [{ tick: -26_698_500, delta: L }, { tick: -26_687_500, delta: -L }, { tick: -26_685_500, delta: L }, { tick: -26_585_500, delta: -L }],
    };
    const move = (amount: bigint, skipAhead: number) => priceDifferenceBps(poolPrice(sqrtPriceAfterInputs(pool, [{ isToken1: true, amount, skipAhead }])!), poolPrice(pool.sqrtPrice));
    expect(move(1_000_000n, 0)).toBeCloseTo(10, 1);
    expect(move(1_000_000n, 1)).toBeCloseTo(30.04, 1);
    // Far past the edge both are the same.
    expect(move(1_100_000n, 0)).toBeCloseTo(move(1_100_000n, 1), 1);
  });

  // Core's results, from the reviewer's test of v3.4.0: 4,003 and then 10,000.
  it("starts each split's search from the tick the split before it ended at", () => {
    const L = 1_000_000_000_000n;
    const D = 1_000_000n;
    const flips = [1_000, 2_000, ...Array.from({ length: 58 }, (_, i) => 4_300 + 10 * i)];
    const pool = {
      sqrtPrice: at(0), tick: 0, liquidity: L, fee: (1n << 64n) / 10_000n, tickSpacing: 10,
      ticks: [{ tick: -10_000, delta: L }, ...flips.map((tick, i) => ({ tick, delta: i % 2 ? -D : D })), { tick: 8_000, delta: -L }, { tick: 10_000, delta: L }, { tick: 20_000, delta: -L }],
    };
    const splits = [1, 0].map((skipAhead) => ({ isToken1: true, amount: 2_004_205_118n, skipAhead }));
    const first = sqrtPriceAfterInputs(pool, splits.slice(0, 1))!;
    expect(first).toBeGreaterThanOrEqual(at(4_003));
    expect(first).toBeLessThan(at(4_004));
    const both = sqrtPriceAfterInputs(pool, splits)!;
    expect(both).toBeGreaterThanOrEqual(at(10_000));
    expect(both).toBeLessThan(at(10_001));
  });

  it("settles on a size that fits the price the swap itself leaves", () => {
    const prices = range(0, -100_000, 100_000);
    const amounts = { amount0: E18, amount1: 0n };
    const first = planRatioSwap(amounts, prices)!;
    // Swapping the first size would push the price out of the range.
    const after = (amount: bigint) => at(-Number((amount * 200_000n) / first.amount));
    const swap = settleRatioSwap(amounts, prices, poolPrice(at(0)), first, after)!;
    expect(swap.amount).toBeLessThan(first.amount);
    const wanted = planRatioSwap(amounts, { ...prices, sqrtPrice: after(swap.amount) }, poolPrice(at(0)))!;
    expect(Number(wanted.amount) / Number(swap.amount)).toBeCloseTo(1, 2);
  });
});

const TOOL = "prepare_lp_position_deposit_any_ratio";
const PATH = "/mcp/ekubo";
const NATIVE = "0x0000000000000000000000000000000000000000";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DAI = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb";
const CORE = "0x00000000000014aA86C5d3c41765bb24e11bd701";
const OWNER = getAddress("0x1111111111111111111111111111111111111111");
const OTHER = getAddress("0x2222222222222222222222222222222222222222");
// 0x's current Settlers on Base and Ethereum, read from its registry on 2026-12-28.
const SETTLER = "0x7130a552999C7e2cae6B38F9336e90c457ABD47d";
const MAINNET_SETTLER = "0xD2666EF1f105e504034cf87af517a121C59f46f4";
const HOLDER = getAddress("0x0000000000001fF3684f28c67538d4D072C22734");
const ZERO_X_NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const SECRET = "zero-x-secret-for-redaction-test";
const HOLDER_ABI = parseAbi(["function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)"]);
const SETTLER_ABI = parseAbi(["function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)"]);

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: SECRET,
  ACROSS_API_KEY: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
  ALLOWED_ORIGINS: "https://client.test",
};
type Json = Record<string, any>;

async function rpc(method: string, params: Json) {
  const response = await worker.fetch(
    new Request(`https://mcp.ekubo.org${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    {} as ExecutionContext,
  );
  const text = await response.text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5)).result as Json;
}
const call = (args: Json) => rpc("tools/call", { name: TOOL, arguments: args });
const fetchArtifact = (url: string) => worker.fetch(new Request(url), env, {} as ExecutionContext);

/** Both result channels must carry the same thing. */
function content(result: Json): Json {
  const value = JSON.parse(result.content[0].text);
  expect(result.structuredContent).toEqual(value);
  return value;
}
async function success(args: Json) {
  const result = await call(args);
  expect(result.isError, JSON.stringify(result)).toBeUndefined();
  const value = content(result);
  const body = await (await fetchArtifact(value.execution_plan_reference.url)).text();
  expect(keccak256(stringToHex(body))).toBe(value.execution_plan_reference.integrity.value);
  return { value, plan: JSON.parse(body) as Json };
}
async function failure(args: Json) {
  const result = await call(args);
  expect(result.isError, JSON.stringify(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(JSON.stringify(result)).not.toContain("execution_plan_reference");
  return result;
}

const keyFor = (token0: string, token1: string, extension = NATIVE) =>
  derivePoolId({ token0, token1, extension, fee: "0", tickSpacing: 1_000 });
const TARGET = keyFor(NATIVE, USDC);
// The Fynd extension takes signed swaps only, so a plan cannot check its price.
const SIGNED = keyFor(NATIVE, USDC, "0x550CFe1292d0D9c0d28f232b3F42Edb4439B1D09");
const ELSEWHERE = derivePoolId({ token0: NATIVE, token1: USDC, extension: NATIVE, fee: "0", tickSpacing: 2_000 });

interface World {
  pool?: ReturnType<typeof keyFor>;
  state?: Json | null;
  /** Output per million of input. */
  ekubo?: number | (() => Response);
  zeroX?: number | (() => Response);
  /** Whether Ekubo's route uses the target pool, and says how much it puts in. */
  route?: "target" | "target-unaccounted" | "elsewhere" | ((quotes: number) => "target" | "elsewhere");
  /** Changes what the 0x transaction encodes. */
  tamper?: (terms: Json) => Json;
  zeroXExtra?: Json;
  /** The share of what is asked for that Ekubo's route can sell. */
  ekuboFills?: number;
  /** Where the pool's liquidity ends on both sides. */
  poolEnd?: number;
  ekuboPartial?: unknown;
  /** Added to the only node of Ekubo's route. */
  ekuboNode?: Json;
  /** Replaces parts of the only split of Ekubo's route. */
  ekuboSplit?: Json;
  tokens?: () => Response;
  /** The answer about the pool's liquidity by tick. */
  liquidity?: () => Response;
}

const STATE = { sqrt_ratio: at(0).toString(), tick: 0, liquidity: (1_000n * E18).toString() };

function mockWorld(world: World = {}) {
  const pool = world.pool ?? TARGET;
  const requested: URL[] = [];
  let quotes = 0;
  const route = () => typeof world.route === "function" ? world.route(++quotes) : world.route ?? "target";
  const handlers: Record<string, (url: URL) => Response> = {
    "quoter.test": (url) => answer(world.ekubo ?? 999_000, (rate) => ekuboQuote(url, rate, route(), pool, world.ekuboFills, world.ekuboPartial, world.ekuboNode, world.ekuboSplit)),
    "api.0x.org": (url) => answer(world.zeroX ?? 998_000, (rate) => zeroXQuote(url, rate, world)),
    "api.test": (url) => {
      if (url.pathname.startsWith("/tokens/batch")) return world.tokens?.() ?? Response.json([]);
      if (url.pathname.endsWith("/liquidity")) {
        if (world.liquidity) return world.liquidity();
        return Response.json({ data: [
          { tick: -(world.poolEnd ?? 900_000), net_liquidity_delta_diff: STATE.liquidity },
          { tick: world.poolEnd ?? 900_000, net_liquidity_delta_diff: `-${STATE.liquidity}` },
        ] });
      }
      return Response.json({
        pool_id: pool.pool_id,
        pool_key: { ...pool.pool_key, config: undefined, extension: pool.decoded_config.extension, fee: "0x0", ...(pool.decoded_config.pool_type === "concentrated" ? { tick_spacing: "0x3e8", stableswap_params: null } : { tick_spacing: null, stableswap_params: pool.decoded_config.stableswap_params }) },
        state: world.state === undefined ? STATE : world.state,
      });
    },
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = new URL(input.toString());
    requested.push(url);
    return handlers[url.hostname]!(url);
  }) as typeof fetch);
  return { spy, requested, quotes: () => requested.filter((url) => url.hostname !== "api.test") };
}

function answer(source: number | (() => Response), quote: (rate: number) => Response) {
  return typeof source === "function" ? source() : quote(source);
}

function ekuboQuote(url: URL, rate: number, route: string, pool: ReturnType<typeof keyFor>, fills = 1, partial: unknown = fills < 1, extra: Json = {}, split: Json = {}) {
  const [, , asked, tokenIn, tokenOut] = url.pathname.split("/") as [string, string, string, string, string];
  const amount = ((BigInt(asked!) * BigInt(fills * 100)) / 100n).toString();
  const out = ((BigInt(amount) * BigInt(rate)) / 1_000_000n).toString();
  // Another pool of the same pair.
  const key = route === "elsewhere" ? { ...pool.pool_key, config: ELSEWHERE.pool_key.config } : pool.pool_key;
  return Response.json({
    block_number: 1, block_hash: "0x01", total_calculated: out, estimated_gas_cost: 25_000, price_impact: 0.001,
    splits: [{
      amount_specified: amount, amount_calculated: out,
      route: [{ swap: { type: "core", pool_key: key, sqrt_ratio_limit: "0x0", skip_ahead: 0, ...(partial ? { allow_partial: partial } : {}) }, ...extra }],
      ...(route === "target-unaccounted" ? {} : { hop_accounting: [{
        token_in: tokenIn, token_out: tokenOut, amount_in: amount, amount_out: out,
        components: [{ kind: "core_fee", token: tokenIn, amount: (BigInt(amount) / 1_000n).toString() }, { kind: "core_fee", token: tokenOut, amount: "0" }],
      }] }),
      ...split,
    }],
  });
}

function zeroXQuote(url: URL, rate: number, world: World) {
  const query = (name: string) => url.searchParams.get(name)!;
  const amount = BigInt(query("sellAmount"));
  const out = (amount * BigInt(rate)) / 1_000_000n;
  const minimum = (out * BigInt(1_000_000 - Number(query("slippagePpm") ?? 0))) / 1_000_000n;
  const isNative = query("sellToken") === ZERO_X_NATIVE;
  const quote = {
    liquidityAvailable: true, sellAmount: amount.toString(), buyAmount: out.toString(), minBuyAmount: minimum.toString(),
    allowanceTarget: HOLDER, issues: { allowance: isNative ? null : { actual: "0", spender: HOLDER } },
    fees: { zeroExFee: { token: query("buyToken"), amount: "7", type: "volume" }, integratorFee: null },
    route: { fills: [{ source: "Uniswap_V3" }] }, ...world.zeroXExtra,
  };
  if (!url.searchParams.has("taker")) return Response.json(quote);
  const terms = {
    to: HOLDER, value: isNative ? amount : 0n, token: isNative ? NATIVE : query("sellToken"), amount,
    recipient: query("taker"), buyToken: query("buyToken"), minimum, operator: SETTLER, target: SETTLER, ...world.tamper?.({ minimum, amount }),
  };
  const inner = encodeFunctionData({ abi: SETTLER_ABI, functionName: "execute", args: [
    { recipient: terms.recipient as `0x${string}`, buyToken: terms.buyToken as `0x${string}`, minAmountOut: terms.minimum }, [], `0x${"00".repeat(32)}`,
  ] });
  const data = encodeFunctionData({ abi: HOLDER_ABI, functionName: "exec", args: [terms.operator as `0x${string}`, terms.token as `0x${string}`, terms.amount, terms.target as `0x${string}`, inner] });
  return Response.json({ ...quote, transaction: { to: terms.to, data, value: terms.value.toString(), gas: "500000" } });
}

const fail = (body: Json, status = 502) => () => Response.json(body, { status });
const NO_ROUTE = fail({ code: "insufficient_liquidity", message: "Insufficient liquidity" }, 404);
const ZERO_X_EMPTY = () => Response.json({ liquidityAvailable: false });
const TIMEOUT = () => { throw new DOMException(SECRET, "TimeoutError"); };

const args = {
  chain_id: "8453", sender: OWNER, core_address: CORE, pool_id: TARGET.pool_id, mode: "mint_new",
  tick_lower: -100_000, tick_upper: 100_000, amount0: E18.toString(), amount1: "0",
  swap_slippage_bps: 50, deposit_slippage_bps: 100,
};
const POSITIONS_CALLS = ["mintAndDeposit", "deposit", "refundNativeToken"];

const SETTLE_ORDERS = toFunctionSelector("lockAndExecuteVirtualOrders((address,address,bytes32))");
const isPriceCheck = (data: string) => data.startsWith(encodeFunctionData({ abi: YUL_ROUTER_ABI, functionName: "quote", args: ["0x"] }).slice(0, 10));

function describeSteps(plan: Json) {
  return plan.ordered_steps.map((step: Json) => {
    const { to, data } = step.transaction;
    if (to === YUL_ROUTER_ADDRESS && isPriceCheck(data)) return "check price";
    if (data.startsWith(SETTLE_ORDERS)) return `settle orders ${to}`;
    const swappers = [YUL_ROUTER_ADDRESS, HOLDER];
    if (swappers.includes(to)) return "swap";
    const { functionName, args: [spender, amount] = [] } = decodeFunctionData({ abi: [...erc20Abi, ...POSITIONS_DEPOSIT_ABI], data }) as unknown as { functionName: string; args?: any[] };
    return functionName === "approve" ? `approve ${swappers.includes(spender) ? "swap" : "positions"}${amount === 0n ? " 0" : ""}` : functionName;
  });
}
function depositArgs(plan: Json) {
  const step = plan.ordered_steps.find((entry: Json) =>
    ![YUL_ROUTER_ADDRESS, HOLDER, getAddress(USDC)].includes(entry.transaction.to));
  const decoded = decodeFunctionData({ abi: POSITIONS_DEPOSIT_ABI, data: step.transaction.data });
  expect(POSITIONS_CALLS).toContain(decoded.functionName);
  const list = decoded.args as readonly unknown[];
  const [max0, max1, minimum] = list.slice(-3) as bigint[];
  return { functionName: decoded.functionName, list, max0: max0!, max1: max1!, minimum: minimum!, value: BigInt(step.transaction.value) };
}

afterEach(() => {
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe("any-ratio deposit through MCP", () => {
  it("can be chosen and called from its catalog entry", async () => {
    const { tools } = await rpc("tools/list", {});
    const tool = tools.find((entry: Json) => entry.name === TOOL);
    for (const phrase of ["including only one", "initialized v3 pool", "minimum output", "Keep native gas out", "No server default", "atomicity.separate_swap"]) {
      expect(tool.description).toContain(phrase);
    }
    expect(tool.inputSchema.required.sort()).toEqual(
      ["amount0", "amount1", "chain_id", "core_address", "deposit_slippage_bps", "pool_id", "sender", "swap_slippage_bps", "tick_lower", "tick_upper"],
    );
    expect(tool.inputSchema.properties.deposit_slippage_bps.description).toContain("main loss risk");
    const existing = tools.find((entry: Json) => entry.name === "prepare_lp_position_deposit");
    expect(existing.description).toContain(TOOL);
    const { contents } = await rpc("resources/read", { uri: "ekubo://docs/lp-position-workflow" });
    expect(contents[0].text).toContain(TOOL);
    expect(contents[0].text).toContain("terms.expected_left_with_sender");
  });

  it("mints from the native token alone in one atomic plan", async () => {
    const world = mockWorld();
    const { value, plan } = await success(args);
    expect(describeSteps(plan)).toEqual(["swap", "approve positions", "check price", "check price", "mintAndDeposit", "refundNativeToken", "approve positions 0"]);
    expect(plan.required_capabilities).toEqual(["atomic_batch"]);
    expect(value.atomicity.required).toBe(true);
    const { swap, deposit } = value.terms;
    expect(swap).toMatchObject({ source: "ekubo", sell_token: NATIVE, buy_token: USDC, slippage_bps: 50 });
    expect(BigInt(swap.minimum_received)).toBe((BigInt(swap.expected_received) * 10_000n) / 10_050n);
    // The deposit never relies on more than the swap guarantees.
    const encoded = depositArgs(plan);
    expect(encoded.functionName).toBe("mintAndDeposit");
    expect(encoded.max1).toBeLessThanOrEqual(BigInt(swap.minimum_received));
    expect(encoded.max0 + BigInt(swap.amount_sold)).toBeLessThanOrEqual(E18);
    expect(encoded.value).toBe(encoded.max0);
    expect(encoded.minimum.toString()).toBe(deposit.minimum_liquidity);
    // Every base unit is accounted for.
    const left = value.terms.expected_left_with_sender;
    expect(BigInt(swap.amount_sold) + BigInt(deposit.expected_amount0) + BigInt(left.amount0)).toBe(E18);
    expect(BigInt(deposit.expected_amount1) + BigInt(left.amount1)).toBe(BigInt(swap.expected_received));
    expect(Number(BigInt(left.amount0) + BigInt(left.amount1)) / 1e18).toBeLessThan(0.006);
    // One indicative round, then one firm round.
    expect(world.quotes().map((url) => url.hostname).sort()).toEqual(["api.0x.org", "api.0x.org", "quoter.test", "quoter.test"]);
    expect(world.quotes().filter((url) => url.searchParams.has("taker"))).toHaveLength(1);
    // 0x cannot say how far it would move the target pool, so it is kept out of Ekubo's.
    expect(world.quotes().filter((url) => url.hostname === "api.0x.org").map((url) => url.searchParams.get("excludedSources"))).toEqual(["Ekubo_V3", "Ekubo_V3"]);
  });

  it("keeps the two tolerances apart", async () => {
    mockWorld();
    const base = (await success(args)).value.terms;
    const looseSwap = (await success({ ...args, swap_slippage_bps: 500 })).value.terms;
    const looseDeposit = (await success({ ...args, deposit_slippage_bps: 500 })).value.terms;
    expect(looseSwap.swap.slippage_bps).toBe(500);
    expect(looseSwap.deposit.slippage_bps).toBe(100);
    expect(looseSwap.deposit.accepted_pool_price_move_bps.up).toBeLessThanOrEqual(100);
    expect(looseDeposit.swap.minimum_received).toBe(base.swap.minimum_received);
    expect(BigInt(looseDeposit.deposit.minimum_liquidity)).toBeLessThan(BigInt(base.deposit.minimum_liquidity));
    expect(looseDeposit.deposit.worst_case_loss_bps).toBeGreaterThan(base.deposit.worst_case_loss_bps);
  });

  it("adds to an existing position from the ERC-20 alone, with an owner check", async () => {
    mockWorld();
    const { value, plan } = await success({ ...args, mode: "add_liquidity", token_id: "42", amount0: "0", amount1: E18.toString() });
    expect(describeSteps(plan)).toEqual(["approve swap", "swap", "approve positions", "check price", "check price", "deposit", "refundNativeToken", "approve positions 0"]);
    expect(depositArgs(plan).list[0]).toBe(42n);
    expect(value.action).toBe("ekubo_any_ratio_add_lp_liquidity");
    expect(value.onchain_validation.owner.expected_owner).toBe(OWNER);
    // Selling a token is a disposal as well as the deposit's acquisition.
    expect(value.jurisdiction.assets.map((asset: Json) => asset.side)).toContain("sell");
  });

  it("swaps everything for a range on one side of the price", async () => {
    mockWorld({ route: "elsewhere" });
    const above = await success({ ...args, tick_lower: 50_000, tick_upper: 90_000, amount0: "0", amount1: E18.toString() });
    expect(above.value.terms.swap.amount_sold).toBe(E18.toString());
    expect(depositArgs(above.plan).max1).toBe(0n);
    expect(describeSteps(above.plan)).toEqual(["approve swap", "swap", "check price", "check price", "mintAndDeposit", "refundNativeToken"]);
    const below = await success({ ...args, tick_lower: -90_000, tick_upper: -50_000 });
    expect(depositArgs(below.plan).max0).toBe(0n);
    expect(describeSteps(below.plan)).toEqual(["swap", "approve positions", "check price", "check price", "mintAndDeposit", "approve positions 0"]);
  });

  it("asks for no quote when the amounts already fit", async () => {
    const world = mockWorld();
    const { value, plan } = await success({ ...args, amount1: E18.toString() });
    expect(world.quotes()).toHaveLength(0);
    expect(value.terms.swap).toBeNull();
    expect(value.terms.pool_price).toMatchObject({ swap_uses_target_pool: "no", expected_move_from_swap_bps: 0, above_swap_price_bps: null });
    expect(value.atomicity.separate_swap).toBeNull();
    expect(describeSteps(plan)).toEqual(["approve positions", "check price", "check price", "mintAndDeposit", "refundNativeToken", "approve positions 0"]);
  });

  it("bounds a deposit exactly as prepare_lp_position_deposit does", async () => {
    for (const [pool, isChecked] of [[TARGET, true], [SIGNED, false]] as const) {
      for (const mode of [{}, { mode: "add_liquidity", token_id: "42" }]) {
        const { spy } = mockWorld({ pool });
        const shared = { ...args, ...mode, pool_id: pool.pool_id, tick_lower: -290_000, tick_upper: 50_000 };
        const fits = trimToRatio({ amount0: E18, amount1: 10n * E18 }, range(0, -290_000, 50_000));
        const anyRatio = await success({ ...shared, amount0: fits.amount0.toString(), amount1: fits.amount1.toString() });
        expect(anyRatio.value.terms.swap).toBeNull();
        const encoded = depositArgs(anyRatio.plan);
        const { amount0: _0, amount1: _1, swap_slippage_bps: _s, deposit_slippage_bps: slippage, ...rest } = shared;
        const result = await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: {
          ...rest, max_amount0: encoded.max0.toString(), max_amount1: encoded.max1.toString(), slippage_bps: slippage,
        } });
        expect(result.isError, JSON.stringify(result)).toBeUndefined();
        const exact = content(result);
        const plan = await (await fetchArtifact(exact.execution_plan_reference.url)).json() as Json;
        const calls = (value: Json) => value.ordered_steps.map(({ transaction }: Json) => [transaction.to, transaction.data, transaction.value]);
        expect(calls(plan)).toEqual(calls(anyRatio.plan));
        expect(describeSteps(plan).includes("check price")).toBe(isChecked);
        const { deposit, notes } = anyRatio.value.terms;
        const { accepted_pool_price_move_bps: room, worst_case_loss_bps: loss, price_check: check, minimum_liquidity: minimum } = deposit;
        expect(exact.liquidity_protection).toMatchObject({ accepted_pool_price_move_bps: room, worst_case_loss_bps: loss, price_check: check, minimum_liquidity: minimum });
        expect(notes.join(" ")).toContain("does not prevent it");
        expect(room.up).toBeCloseTo(100, 0);
        if (isChecked) expect(room.down).toBeCloseTo(-99, 0);
        else expect(room.down).toBeGreaterThan(-30);
        spy.mockRestore();
      }
    }
  });

  // The deposit's maxima are in the calldata, so what a swap delivers above its
  // minimum cannot widen what an unchecked pool accepts. That is why the tool
  // does not refuse these pools.
  it("keeps an unchecked deposit within its tolerance whatever the swap delivers", async () => {
    for (const [tick_lower, tick_upper] of [[-88_722_000, 88_722_000], [-290_000, 50_000], [-100_000, 100_000]] as const) {
      for (const amounts of [{ amount0: E18, amount1: 0n }, { amount0: 0n, amount1: E18 }, { amount0: E18, amount1: 9n * E18 }]) {
        const { spy } = mockWorld({ pool: SIGNED, route: "elsewhere" });
        // A minimum far below the quote leaves the largest surplus.
        const { value, plan } = await success({ ...args, pool_id: SIGNED.pool_id, tick_lower, tick_upper, swap_slippage_bps: 5_000, amount0: amounts.amount0.toString(), amount1: amounts.amount1.toString() });
        const { swap, deposit } = value.terms;
        expect(deposit.price_check).toBeNull();
        const { max0, max1, minimum, value: native } = depositArgs(plan);
        // What is sent, approved and used for the minimum is one set of amounts.
        expect([max0.toString(), max1.toString()]).toEqual([deposit.maximum_amount0, deposit.maximum_amount1]);
        expect(native).toBe(max0);
        const approved = plan.ordered_steps.filter((step: Json) => step.transaction.to === getAddress(USDC))
          .map((step: Json) => decodeFunctionData({ abi: erc20Abi, data: step.transaction.data }).args as unknown as [string, bigint])
          .filter(([spender, amount]: [string, bigint]) => spender !== YUL_ROUTER_ADDRESS && spender !== HOLDER && amount > 0n);
        expect(approved.map(([, amount]: [string, bigint]) => amount)).toEqual([max1]);
        const guaranteed = amountsAfterSwap(amounts, { sellToken0: swap.sell_token === NATIVE, sold: BigInt(swap.amount_sold), bought: BigInt(swap.minimum_received) });
        expect(BigInt(swap.expected_received)).toBeGreaterThan((BigInt(swap.minimum_received) * 14n) / 10n);
        const prices = range(0, tick_lower, tick_upper);
        expect({ amount0: max0, amount1: max1 }).toEqual(trimToRatio(guaranteed, prices));
        const accepts = (tick: number) => liquidityFor({ amount0: max0, amount1: max1 }, { ...prices, sqrtPrice: at(tick) }) >= minimum;
        expect(accepts(0)).toBe(true);
        for (const past of [9_960, 20_000, 49_000]) for (const tick of [past, -past]) expect(accepts(tick)).toBe(false);
        spy.mockRestore();
      }
    }
  });

  it("never sends the token a one-sided range does not use", async () => {
    // Below, exactly at the lower edge, exactly at the upper edge, and above.
    for (const [tick_lower, tick_upper, used] of [[50_000, 90_000, 0], [0, 90_000, 0], [-90_000, 0, 1], [-90_000, -50_000, 1]] as const) {
      for (const pool of [TARGET, SIGNED]) {
        const { spy } = mockWorld({ pool, route: "elsewhere" });
        const shared = { ...args, pool_id: pool.pool_id, tick_lower, tick_upper };
        const { amount0: _0, amount1: _1, swap_slippage_bps: _s, deposit_slippage_bps: slippage_bps, ...rest } = shared;
        const exact = await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: { ...rest, max_amount0: E18.toString(), max_amount1: E18.toString(), slippage_bps } });
        expect(exact.isError, JSON.stringify(exact)).toBeUndefined();
        const exactPlan = await (await fetchArtifact(content(exact).execution_plan_reference.url)).json() as Json;
        const { liquidity_protection: protection, request } = content(exact);
        expect([protection.maximum_amount0, protection.maximum_amount1][1 - used]).toBe("0");
        expect(request.max_amount0).toBe(E18.toString());
        // Too little of the unused token to be worth a swap stays in the wallet.
        const small = (E18 / 10_000n).toString();
        const leftover = await success({ ...shared, ...(used === 0 ? { amount1: small } : { amount0: small, amount1: E18.toString() }) });
        expect(leftover.value.terms.swap).toBeNull();
        expect(leftover.value.terms.expected_left_with_sender[used === 0 ? "amount1" : "amount0"]).toBe(small);
        const plans = [exactPlan, (await success({ ...shared, amount1: E18.toString() })).plan, leftover.plan];
        for (const plan of plans) {
          const encoded = depositArgs(plan);
          expect([encoded.max0, encoded.max1][1 - used]).toBe(0n);
          expect([encoded.max0, encoded.max1][used]).toBeGreaterThan(0n);
          expect(encoded.value).toBe(encoded.max0);
          expect(describeSteps(plan).includes("approve positions")).toBe(used === 1);
          expect(describeSteps(plan).includes("refundNativeToken")).toBe(used === 0);
        }
        spy.mockRestore();
      }
    }
  });

  it("takes the highest guaranteed output and itemizes its fees", async () => {
    mockWorld({ zeroX: 999_900 });
    const { value, plan } = await success(args);
    expect(value.terms.swap).toMatchObject({ source: "0x", fees_included_in_amounts: [{ kind: "zeroExFee", amount: "7" }] });
    expect(value.terms.notes.join(" ")).toContain("0x keeps output above its quote");
    const holder = plan.ordered_steps[0].transaction;
    expect(holder.to).toBe(HOLDER);
    const outer = decodeFunctionData({ abi: HOLDER_ABI, data: holder.data });
    const inner = decodeFunctionData({ abi: SETTLER_ABI, data: outer.args[4] });
    expect(inner.args[0].minAmountOut).toBe(BigInt(value.terms.swap.minimum_received));
    expect(depositArgs(plan).max1).toBeLessThanOrEqual(inner.args[0].minAmountOut);
    mockWorld();
    const { swap: ekubo, notes } = (await success(args)).value.terms;
    expect(notes.join(" ")).not.toContain("0x");
    expect(ekubo.fees_included_in_amounts).toMatchObject([{ kind: "core_fee", token: NATIVE }]);
  });

  for (const [name, tamper] of Object.entries<(terms: Json) => Json>({
    "another target": () => ({ to: OTHER }),
    // Only 0x's own Settler is known to enforce the minimum in its calldata.
    "an unknown contract behind AllowanceHolder": () => ({ operator: OTHER, target: OTHER }),
    "a Settler of another chain": () => ({ operator: MAINNET_SETTLER, target: MAINNET_SETTLER }),
    "another spender than the Settler": () => ({ operator: OTHER }),
    "less of the sold token": ({ amount }) => ({ amount: amount - 1n }),
    "another recipient": () => ({ recipient: OTHER }),
    "another bought token": () => ({ buyToken: DAI }),
    "a lower minimum than stated": ({ minimum }) => ({ minimum: minimum - 1n }),
    "more of the sold token": ({ amount }) => ({ amount: amount + 1n }),
    "another sold token": () => ({ token: DAI }),
    "native value on an ERC-20 sale": () => ({ value: 1n }),
  })) {
    it(`refuses a 0x transaction with ${name}`, async () => {
      const erc20 = { ...args, amount0: "0", amount1: E18.toString() };
      mockWorld({ zeroX: 999_900, tamper });
      const { value } = await success(erc20);
      expect(value.terms.swap.source).toBe("ekubo");
      expect(value.terms.swap.unavailable_sources).toMatchObject([{ source: "0x", code: "swap_terms_mismatch" }]);
      mockWorld({ ekubo: NO_ROUTE, zeroX: 999_900, tamper });
      const refused = content(await failure(erc20)).error;
      expect(refused.code).toBe("quote_unavailable");
      expect(refused.details).toContainEqual(expect.objectContaining({ code: "swap_terms_mismatch" }));
    });
  }

  it("never deposits from more than the caller gave", async () => {
    // A quote for less than was asked, while the calldata still sells all of it.
    mockWorld({ route: "elsewhere", ekubo: NO_ROUTE, zeroX: 999_900, zeroXExtra: { sellAmount: "100" } });
    expect(content(await failure(args)).error.details).toContainEqual(expect.objectContaining({ source: "0x", code: "swap_terms_mismatch" }));
    // A route that can only sell part of it would leave an allowance behind.
    mockWorld({ route: "elsewhere", ekuboFills: 0.9, zeroX: 990_000 });
    const { value } = await success({ ...args, amount0: "0", amount1: E18.toString() });
    expect(value.terms.swap).toMatchObject({ source: "0x", unavailable_sources: [{ source: "ekubo", code: "swap_terms_mismatch" }] });
    expect(value.terms.swap.unavailable_sources[0].message).toContain("instead of the");
  });

  it("checks no price where the router cannot quote, in either tool", async () => {
    mockWorld();
    const { amount0: max_amount0, swap_slippage_bps: _s, amount1: _1, deposit_slippage_bps: slippage_bps, ...rest } = { ...args, chain_id: "4326" };
    const anyRatio = await success({ ...args, chain_id: "4326", amount1: E18.toString() });
    expect(anyRatio.value.terms.deposit.price_check).toBeNull();
    expect(describeSteps(anyRatio.plan)).not.toContain("check price");
    const exact = content(await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: { ...rest, max_amount0, max_amount1: max_amount0, slippage_bps } }));
    expect(exact.liquidity_protection.price_check).toBeNull();
    expect(exact.liquidity_protection.minimum_liquidity).toBe(anyRatio.value.terms.deposit.minimum_liquidity);
  });

  it("prepares nothing on a chain without the Positions contract", async () => {
    // The calls would succeed at an empty address and leave the native token there.
    const { spy } = mockWorld();
    expect(content(await failure({ ...args, chain_id: "43114" })).error.code).toBe("unsupported_chain");
    const { token0, token1, config } = TARGET.pool_key;
    const exact = await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: {
      chain_id: "43114", sender: OWNER, core_address: CORE, pool_initialized: false, pool_key: { token0, token1, config }, initial_tick: 0,
      tick_lower: 0, tick_upper: 10_000, max_amount0: E18.toString(), max_amount1: "0", slippage_bps: 100,
    } });
    expect(content(exact).error.code).toBe("unsupported_chain");
    expect(spy).not.toHaveBeenCalled();
  });

  it("settles a TWAMM pool's due orders before checking and depositing, in both tools", async () => {
    for (const extension of ["0xd47f1B1eDCfEaBb08F6eBd8FC337c27E636C75BA", "0xd4F1060cB9c1A13e1d2d20379b8aa2cF7541eD9b"]) {
      const pool = derivePoolId({ token0: NATIVE, token1: USDC, extension, fee: "0", stableswapParams: { centerTick: 0, amplification: 0 } }) as ReturnType<typeof keyFor>;
      const { spy } = mockWorld({ pool, route: "elsewhere" });
      const { chain_id, sender, core_address, mode } = args;
      const shared = { chain_id, sender, core_address, mode, pool_id: pool.pool_id, tick_lower: -88_722_835, tick_upper: 88_722_835 };
      const { plan } = await success({ ...args, ...shared });
      const deposit = [`settle orders ${extension}`, "check price", "check price", "mintAndDeposit"];
      expect(describeSteps(plan)).toEqual(["swap", "approve positions", ...deposit, "refundNativeToken", "approve positions 0"]);
      const settle = plan.ordered_steps.find((step: Json) => step.transaction.data.startsWith(SETTLE_ORDERS)).transaction;
      expect(settle.value).toBe("0");
      const { token0, token1, config } = pool.pool_key;
      expect(settle.data.slice(10)).toBe(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }], [token0, token1, config]).slice(2));
      const exact = content(await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: {
        ...shared, max_amount0: E18.toString(), max_amount1: E18.toString(), slippage_bps: 100,
      } }));
      const exactPlan = await (await fetchArtifact(exact.execution_plan_reference.url)).json() as Json;
      expect(describeSteps(exactPlan)).toEqual(["approve positions", ...deposit, "refundNativeToken", "approve positions 0"]);
      spy.mockRestore();
    }
  });

  it("falls back to 0x when Ekubo's answer cannot be read", async () => {
    const answered = (extra: Json) => () => Response.json({ block_number: 1, block_hash: "0x01", total_calculated: (2n * E18).toString(), ...extra });
    for (const extra of [{}, { splits: null }, { splits: [] }, { splits: [{ route: [{}] }] }]) {
      const { spy } = mockWorld({ ekubo: answered(extra) });
      expect((await success(args)).value.terms.swap).toMatchObject({ source: "0x", unavailable_sources: [{ source: "ekubo", code: "invalid_upstream_response" }] });
      spy.mockRestore();
    }
  });

  it("does without quote details that cannot be read", async () => {
    // Accounting says how far the swap moves the pool, fees and fills are only reported.
    for (const accounting of [[null], [{ token_in: NATIVE, amount_in: "x" }], [{ token_in: NATIVE, amount_in: "1", components: [null] }], "none"]) {
      const { spy } = mockWorld({ ekuboSplit: { hop_accounting: accounting } });
      const { terms } = (await success(args)).value;
      expect(terms.swap).toMatchObject({ source: "ekubo", fees_included_in_amounts: null });
      expect(terms.warnings.join(" ")).toContain("trades through the target pool, and how far that moves its price is not known");
      spy.mockRestore();
    }
    for (const [extra, reason] of [
      [{ route: { fills: [null] } }, "may trade through the target pool"],
      [{ fees: { zeroExFee: { token: USDC, amount: "x" } } }, "list of fees could not be read"],
      [{ fees: { zeroExFee: { token: "x", amount: "1" } } }, "list of fees could not be read"],
    ] as const) {
      const { spy } = mockWorld({ ekubo: NO_ROUTE, zeroXExtra: extra });
      const { terms } = (await success(args)).value;
      expect(terms.swap.source).toBe("0x");
      expect(JSON.stringify([terms.notes, terms.warnings])).toContain(reason);
      spy.mockRestore();
    }
  });

  it("goes on without the pool's liquidity by tick, and says the move is unknown", async () => {
    const row = (tick: unknown, net_liquidity_delta_diff: unknown) => () => Response.json({ data: [{ tick, net_liquidity_delta_diff }] });
    for (const liquidity of [TIMEOUT, () => Response.json({}), () => Response.json({ data: [null] }), row(0, "x"), row(0, undefined), row(null, "1"), row(88_722_836, "1"), row(-88_722_836, "1"), row(0.5, "1")]) {
      for (const world of [{}, { ekubo: 990_000 }]) {
        const { spy } = mockWorld({ ...world, liquidity });
        const { swap, warnings } = (await success(args)).value.terms;
        expect(swap.source).toBe(world.ekubo ? "0x" : "ekubo");
        if (swap.source === "ekubo") expect(warnings.join(" ")).toContain("how far that moves its price is not known");
        spy.mockRestore();
      }
    }
  });

  it("counts a stableswap pool's liquidity once when a swap brings the price back into its range", async () => {
    // Core keeps the pool's liquidity stored outside the range, where none is in use.
    const width = 88_722_835 >> 15;
    const pool = derivePoolId({ token0: NATIVE, token1: USDC, extension: NATIVE, fee: "0", stableswapParams: { centerTick: 0, amplification: 15 } }) as ReturnType<typeof keyFor>;
    for (const [edge, outside, inside, amounts] of [
      [-width, -width - 1, -width, { amount0: "0", amount1: "1000000000" }],
      [width, width, width - 1, { amount0: "1000000000", amount1: "0" }],
    ] as const) {
      const terms = async (tick: number) => {
        const { spy, requested } = mockWorld({ pool, state: { sqrt_ratio: at(edge).toString(), tick, liquidity: "1000000000000" }, zeroX: ZERO_X_EMPTY });
        const { value } = await success({ ...args, ...amounts, pool_id: pool.pool_id, tick_lower: -width, tick_upper: width });
        expect(requested.some((url) => url.pathname.endsWith("/liquidity"))).toBe(false);
        spy.mockRestore();
        return value.terms;
      };
      const [entering, within] = [await terms(outside), await terms(inside)];
      // Core's curve: the price moves by the input over the liquidity.
      const sold = BigInt(entering.swap.amount_sold) - BigInt(entering.swap.amount_sold) / 1_000n;
      const moved = Math.abs(entering.pool_price.expected_move_from_swap_bps);
      expect(moved).toBeCloseTo((Number(sold) / 1e12) * 2 * 10_000, 0);
      expect(entering.pool_price).toEqual(within.pool_price);
      expect(entering.deposit).toEqual(within.deposit);
    }
  });

  it("calls the range's end close only when the range is what limits the price", async () => {
    // Without a price check the end of the range takes most of the room on one side.
    for (const [tick_lower, tick_upper, deposit_slippage_bps, isWarned] of [[-100_000, 100_000, 5, false], [-290_000, 20_000, 100, true]] as const) {
      const { spy } = mockWorld({ pool: SIGNED, state: { ...STATE, sqrt_ratio: at(0).toString(), tick: 0 }, route: "elsewhere" });
      const { warnings } = (await success({ ...args, pool_id: SIGNED.pool_id, tick_lower, tick_upper, deposit_slippage_bps, amount0: "0", amount1: E18.toString() })).value.terms;
      expect(warnings.join(" ").includes("close to the end of the range")).toBe(isWarned);
      spy.mockRestore();
    }
  });

  it("passes over a better swap whose price move leaves nothing to deposit", async () => {
    // Entirely in token1's hands, and the range needs token0 only. Ekubo's firm
    // swap pays more, but takes the pool into the range, where both are needed.
    let round = 0;
    const input = { ...args, tick_lower: 1_000, tick_upper: 10_000, amount0: "0", amount1: E18.toString() };
    const state = { ...STATE, liquidity: (100n * E18).toString() };
    const { spy } = mockWorld({ state, zeroX: () => { throw new Error("replaced"); } });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (request: string) => {
      const url = new URL(String(request));
      if (url.hostname === "api.0x.org") return zeroXQuote(url, 999_000, {});
      if (url.hostname === "quoter.test") return ekuboQuote(url, ++round === 1 ? 990_000 : 999_500, "target", TARGET);
      return inner(request);
    }) as typeof fetch;
    const { swap, deposit } = (await success(input)).value.terms;
    globalThis.fetch = inner;
    spy.mockRestore();
    expect(swap).toMatchObject({ source: "0x", unavailable_sources: [{ source: "ekubo", code: "invalid_liquidity", retry_recommended: false }] });
    expect(BigInt(deposit.minimum_liquidity)).toBeGreaterThan(0n);
  });

  it("names an empty answer from either provider", async () => {
    const { spy } = mockWorld({ ekubo: () => Response.json(null), zeroX: () => Response.json(null, { status: 502 }) });
    expect(content(await failure(args)).error.details.map((entry: Json) => entry.code)).toEqual(["invalid_upstream_response", "upstream_error"]);
    spy.mockRestore();
  });

  it("adds to a position through the manager that minted it, in both tools", async () => {
    // Base has two.
    const [first, second] = POSITIONS_V3_ADDRESSES;
    const { chain_id, sender, core_address, pool_id, tick_lower, tick_upper } = args;
    const shared = { chain_id, sender, core_address, pool_id, tick_lower, tick_upper, mode: "add_liquidity", token_id: "42" };
    const tools = [
      [TOOL, { amount0: E18.toString(), amount1: "0", swap_slippage_bps: 50, deposit_slippage_bps: 100 }],
      ["prepare_lp_position_deposit", { max_amount0: E18.toString(), max_amount1: E18.toString(), slippage_bps: 100 }],
    ] as const;
    for (const [name, amounts] of tools) {
      const prepare = async (extra: Json) => content(await rpc("tools/call", { name, arguments: { ...shared, ...amounts, ...extra } }));
      for (const [extra, manager, other] of [[{}, first, second], [{ positions_address: first }, first, second], [{ positions_address: second }, second, first]] as const) {
        const { spy } = mockWorld();
        const value = await prepare(extra);
        expect(value.positions_manager.address).toBe(manager);
        const plan = await (await fetchArtifact(value.execution_plan_reference.url)).text();
        // The deposit, the refund, the approval and its cleanup.
        expect(plan).toContain(manager);
        expect(plan.toLowerCase()).toContain(manager.slice(2).toLowerCase().padStart(64, "0"));
        expect(plan.toLowerCase()).not.toContain(other.slice(2).toLowerCase());
        const reads = await (await fetchArtifact(value.onchain_validation.owner.read_calls_reference?.url ?? value.onchain_validation.owner.read_calls.url)).text();
        expect(reads).toContain(manager);
        const template = value.atomicity?.separate_swap.steps[1].arguments_template;
        if (template) expect(template.positions_address).toBe(manager);
        spy.mockRestore();
      }
      const { spy } = mockWorld();
      expect((await prepare({ positions_address: OTHER })).error.code).toBe("unsupported_positions_manager");
      expect((await prepare({ positions_address: second, mode: "mint_new", token_id: undefined })).error.code).toBe("invalid_mode");
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it("trims out-of-proportion amounts for an unchecked pool in the existing tool", async () => {
    const { chain_id, sender, core_address, mode } = args;
    for (const [tick_lower, tick_upper] of [[-88_722_000, 88_722_000], [-290_000, 50_000], [-100_000, 100_000]] as const) {
      for (const supplied of [{ amount0: E18, amount1: 1_000n * E18 }, { amount0: 1_000n * E18, amount1: E18 }]) {
        const { spy } = mockWorld({ pool: SIGNED });
        const value = content(await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: {
          chain_id, sender, core_address, mode, pool_id: SIGNED.pool_id, tick_lower, tick_upper, max_amount0: supplied.amount0.toString(), max_amount1: supplied.amount1.toString(), slippage_bps: 100,
        } }));
        expect(value.liquidity_protection.price_check).toBeNull();
        const plan = await (await fetchArtifact(value.execution_plan_reference.url)).json() as Json;
        const { max0, max1, minimum, value: native } = depositArgs(plan);
        const prices = range(0, tick_lower, tick_upper);
        const sent = { amount0: max0, amount1: max1 };
        expect(sent).toEqual(trimToRatio(supplied, prices));
        expect(native).toBe(max0);
        const [approval] = plan.ordered_steps.filter((step: Json) => step.transaction.to === getAddress(USDC))
          .map((step: Json) => decodeFunctionData({ abi: erc20Abi, data: step.transaction.data }).args![1]);
        expect(approval).toBe(max1);
        const accepts = (amounts: typeof sent, tick: number) => liquidityFor(amounts, { ...prices, sqrtPrice: at(tick) }) >= minimum;
        expect(accepts(sent, 0)).toBe(true);
        for (const past of [9_960, -9_960, 20_000, -20_000]) expect(accepts(sent, past)).toBe(false);
        // Had the excess been sent too, a price past the tolerance would do.
        expect([9_960, -9_960].some((past) => accepts(supplied, past))).toBe(true);
        spy.mockRestore();
      }
    }
  });

  it("takes only an explicit answer for a lack of liquidity", async () => {
    for (const [body, code, isRetryable] of [
      [{ liquidityAvailable: false }, "insufficient_liquidity", false],
      [{}, "invalid_upstream_response", true],
      [{ liquidityAvailable: "false" }, "invalid_upstream_response", true],
      [null, "invalid_upstream_response", true],
    ] as const) {
      const { spy } = mockWorld({ ekubo: NO_ROUTE, zeroX: () => Response.json(body) });
      const { error } = content(await failure(args));
      expect(error.details).toContainEqual(expect.objectContaining({ source: "0x", code, retry_recommended: isRetryable }));
      expect(error.message.includes("retry the same call")).toBe(isRetryable);
      const quotes = await rpc("tools/call", { name: "get_quotes_with_plans", arguments: { chain_id: "8453", token_in: NATIVE, token_out: USDC, quote_type: "exact_input", amount: "1000" } });
      expect(content(quotes).error.details).toContainEqual(expect.objectContaining({ source: "0x", code, retry_recommended: isRetryable }));
      spy.mockRestore();
    }
  });

  it("refuses an impossible indexed price and an oversized pool ID in the existing tool too", async () => {
    const { chain_id, sender, core_address, mode, pool_id, tick_lower, tick_upper } = args;
    const exact = async (extra: Json) => content(await rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: {
      chain_id, sender, core_address, mode, pool_id, tick_lower, tick_upper, max_amount0: "1000", max_amount1: "1000", slippage_bps: 100, ...extra,
    } })).error;
    // Core's lowest and highest price are allowed, one unit past them is not.
    for (const sqrt_ratio of ["abc", "-5", "0", "1", "18447191164202170523", (EVM_MAX_SQRT_RATIO + 1n).toString()]) {
      const { spy } = mockWorld({ state: { ...STATE, sqrt_ratio } });
      expect(await exact({})).toMatchObject({ code: "invalid_upstream_response" });
      expect(content(await failure(args)).error).toMatchObject({ code: "invalid_upstream_response" });
      spy.mockRestore();
    }
    const oversized = (1n << 256n).toString();
    expect(await exact({ pool_id: oversized })).toMatchObject({ code: "invalid_input", message: "pool_id exceeds uint256" });
    expect(content(await failure({ ...args, pool_id: oversized })).error).toMatchObject({ code: "invalid_input", message: "pool_id exceeds uint256" });
  });

  it("refuses a native 0x sale that could also pull a token", async () => {
    for (const tamper of [() => ({ token: DAI, amount: 100n, value: E18 / 2n }), ({ amount }: Json) => ({ token: DAI, value: amount })]) {
      const { spy } = mockWorld({ ekubo: NO_ROUTE, zeroX: 1_000_000, tamper });
      expect(content(await failure({ ...args, amount1: "0" })).error.details).toContainEqual(expect.objectContaining({ code: "swap_terms_mismatch" }));
      spy.mockRestore();
    }
  });

  it("refuses quotes that cannot fund the deposit", async () => {
    const refusal = async (input: Json) => JSON.stringify(content(await failure(input)).error.details);
    // zkSync Sepolia has no router; on MegaETH its swaps and quotes revert.
    for (const chain_id of ["300", "4326"]) {
      // Even a quoter that is down is no reason to ask again there.
      const { quotes } = mockWorld({ ekubo: TIMEOUT, zeroX: ZERO_X_EMPTY });
      const { message, details } = content(await failure({ ...args, chain_id })).error;
      expect(message).not.toContain("retry the same call");
      expect(details).toContainEqual({ source: "ekubo", code: "unsupported_chain", message: "Ekubo's router cannot swap on this chain", retry_recommended: false });
      expect(details.every((entry: Json) => entry.retry_recommended === false)).toBe(true);
      expect(quotes().some((url) => url.hostname === "quoter.test")).toBe(false);
    }
    for (const ekuboPartial of [true, 1, "true", "false"]) {
      mockWorld({ route: "elsewhere", ekuboPartial, zeroX: ZERO_X_EMPTY });
      expect(await refusal({ ...args, amount0: "0", amount1: E18.toString() })).toContain("may sell only part");
    }
    const tokenMetadata = { buyToken: { buyTaxBps: "100", sellTaxBps: "0" }, sellToken: { buyTaxBps: "0" } };
    // The flag counts on whichever kind of hop the router is given.
    const orders = { forwardee: OTHER, token0: NATIVE, token1: USDC, start_level: 0, limit_level: 1, allow_partial: true };
    mockWorld({ route: "elsewhere", ekuboNode: { limit_orders: orders }, zeroX: ZERO_X_EMPTY });
    expect(await refusal({ ...args, amount0: "0", amount1: E18.toString() })).toContain("may sell only part");
    // A tax reported by one provider rules out the token with both.
    for (const ekubo of [NO_ROUTE, 999_000]) {
      const { spy, quotes } = mockWorld({ ekubo, zeroXExtra: { tokenMetadata } });
      expect(content(await failure({ ...args, amount0: "2000000" })).error).toMatchObject({ code: "transfer_tax_token" });
      expect(quotes()).toHaveLength(2);
      spy.mockRestore();
    }
    // Also when only the firm answer says so, and is no usable quote itself.
    for (const unusable of [{ minBuyAmount: "0" }, { minBuyAmount: undefined }, { liquidityAvailable: false }]) {
      let answers = 0;
      const zeroX = () => Response.json(++answers === 1 ? { liquidityAvailable: false } : { liquidityAvailable: true, sellAmount: "1", buyAmount: "1", tokenMetadata, ...unusable });
      const { spy } = mockWorld({ zeroX });
      expect(content(await failure({ ...args, amount0: "2000000" })).error).toMatchObject({ code: "transfer_tax_token" });
      spy.mockRestore();
    }
    mockWorld({ ekubo: NO_ROUTE, zeroX: 1_000_000, zeroXExtra: { minBuyAmount: (2n * E18).toString() }, tamper: () => ({ minimum: 2n * E18 }) });
    expect(await refusal({ ...args, swap_slippage_bps: 0 })).toContain("swap_terms_mismatch");
  });

  it("keeps what a swap bought when it moves the price out of the range", async () => {
    // Only the firm route trades through the target pool, and past the range.
    const thin = { ...STATE, liquidity: (20n * E18).toString() };
    mockWorld({ state: thin, route: (quotes) => (quotes === 1 ? "elsewhere" : "target"), zeroX: ZERO_X_EMPTY });
    const { value, plan } = await success({ ...args, tick_lower: -1_000, tick_upper: 1_000 });
    const { max0, max1 } = depositArgs(plan);
    expect(max0).toBeGreaterThan(0n);
    expect(max1).toBe(0n);
    expect(value.terms.expected_left_with_sender.amount1).toBe(value.terms.swap.expected_received);
    expect(describeSteps(plan)).not.toContain("approve positions");
  });

  it("never lets a swap lose more than its tolerance to rounding", async () => {
    const below = ({ minimum }: Json) => ({ minimum: minimum - 1n });
    const minBuyAmount = (value: string) => ({ minBuyAmount: value });
    // One unit under a quote, with no loss allowed.
    mockWorld({ ekubo: NO_ROUTE, zeroX: 1_000_000, tamper: below, zeroXExtra: minBuyAmount((E18 / 2n - 1n).toString()) });
    expect(content(await failure({ ...args, swap_slippage_bps: 0 })).error.details).toContainEqual(expect.objectContaining({ code: "swap_terms_mismatch" }));
    mockWorld({ ekubo: NO_ROUTE, zeroX: 1_000_000 });
    const { swap } = (await success({ ...args, swap_slippage_bps: 0 })).value.terms;
    expect(swap.minimum_received).toBe(swap.expected_received);
    // 0x rounds down, and is asked for a little less than the tolerance.
    for (const source of [{ ekubo: NO_ROUTE, zeroX: 1_000_000 }, { ekubo: 1_000_000, zeroX: ZERO_X_EMPTY, route: "elsewhere" as const }]) for (const [amount0, bps] of [["200012", 1], ["1999", 50], ["2000007", 1], [E18.toString(), 50], ["4", 50]] as const) {
      const { spy } = mockWorld(source);
      const { terms, atomicity } = (await success({ ...args, amount0, swap_slippage_bps: bps })).value;
      const { swap: rounded } = terms;
      if (rounded.source === "ekubo") {
        // The swap for wallets without a batch keeps to it as well.
        const { tool, arguments: input } = atomicity.separate_swap.steps[0];
        const [option] = content(await rpc("tools/call", { name: tool, arguments: input })).quotes;
        expect(JSON.stringify(option)).toContain(`"minimum_amount_out":"${rounded.minimum_received}"`);
      }
      const [least, expected] = [BigInt(rounded.minimum_received), BigInt(rounded.expected_received)];
      expect(least * 10_000n).toBeGreaterThanOrEqual(expected * BigInt(10_000 - bps));
      expect(rounded.slippage_bps).toBe(bps);
      spy.mockRestore();
    }
  });

  it("refuses bounds that a full-range or stableswap pool does not have", async () => {
    const poolWith = (centerTick: number, amplification: number) =>
      derivePoolId({ token0: NATIVE, token1: USDC, extension: NATIVE, fee: "0", stableswapParams: { centerTick, amplification } }) as ReturnType<typeof keyFor>;
    for (const [pool, lower, upper] of [[poolWith(0, 0), -88_722_835, 88_722_835], [poolWith(16, 10), -86_627, 86_659]] as const) {
      const { spy, quotes } = mockWorld({ pool, route: "elsewhere" });
      const shared = { ...args, pool_id: pool.pool_id };
      const { amount0: max_amount0, amount1: _1, swap_slippage_bps: _s, deposit_slippage_bps: slippage_bps, ...rest } = shared;
      const exact = (bounds: Json) => rpc("tools/call", { name: "prepare_lp_position_deposit", arguments: { ...rest, max_amount0, max_amount1: max_amount0, slippage_bps, ...bounds } });
      for (const error of [content(await failure(shared)).error, content(await exact({})).error]) {
        expect(error).toMatchObject({ code: "invalid_bounds" });
        expect(error.message).toContain(`tick_lower ${lower} and tick_upper ${upper}`);
      }
      expect(quotes()).toHaveLength(0);
      const bounds = { tick_lower: lower, tick_upper: upper };
      await success({ ...shared, ...bounds });
      expect((await exact(bounds)).isError).toBeUndefined();
      spy.mockRestore();
    }
  });

  it("clears what a 0x swap may leave of its approval", async () => {
    // The Settler may need less than the amount and still meet the minimum.
    mockWorld({ ekubo: NO_ROUTE });
    const { plan, value } = await success({ ...args, amount0: "0", amount1: E18.toString(), tick_lower: 1_000, tick_upper: 40_000 });
    expect(describeSteps(plan)).toEqual(["approve swap", "swap", "approve swap 0", "check price", "check price", "mintAndDeposit", "refundNativeToken"]);
    expect(plan.ordered_steps[2].transaction.to).toBe(getAddress(USDC));
    expect(value.terms.notes.join(" ")).toContain("the most 0x can take");
    expect(value.terms.notes.join(" ")).toContain("is cleared after the swap");
    expect(describeSteps((await success(args)).plan)).not.toContain("approve swap 0");
    // An allowance the sender already had is neither touched nor said to be.
    mockWorld({ ekubo: NO_ROUTE, zeroXExtra: { issues: { allowance: null } } });
    const standing = await success({ ...args, amount0: "0", amount1: E18.toString(), tick_lower: 1_000, tick_upper: 40_000 });
    expect(describeSteps(standing.plan)).toEqual(["swap", "check price", "check price", "mintAndDeposit", "refundNativeToken"]);
    expect(standing.value.terms.notes.join(" ")).not.toContain("is cleared");
  });

  it("explains a revert that leaves the price within the tolerance", async () => {
    mockWorld();
    const { instruction } = (await success({ ...args, tick_lower: 0, tick_upper: 90_000 })).plan.simulation_failure_policy.execution_reverted;
    expect(instruction).toContain("can be within the tolerance");
    expect(instruction).toContain("For any other revert");
  });

  it("refuses a 0x approval to any address but AllowanceHolder", async () => {
    mockWorld({ ekubo: NO_ROUTE, zeroXExtra: { issues: { allowance: { actual: "0", spender: OTHER } } } });
    expect(content(await failure({ ...args, amount0: "0", amount1: E18.toString() })).error.details)
      .toContainEqual(expect.objectContaining({ code: "swap_terms_mismatch" }));
  });

  it("deposits at the price its own swap leaves in the pool, and says so", async () => {
    const thin = { ...STATE, liquidity: (20n * E18).toString() };
    mockWorld({ state: thin });
    const { value, plan } = await success({ ...args });
    const { pool_price: price, deposit } = value.terms;
    expect(price.swap_uses_target_pool).toBe("yes");
    // About 0.5 of 20 units of liquidity: -5% in price.
    expect(price.expected_move_from_swap_bps).toBeLessThan(-300);
    expect(price.expected_move_from_swap_bps).toBeGreaterThan(-600);
    expect(value.terms.warnings.join(" ")).toMatch(/expected to move this pool's price .* the deposit loses about [1-9][0-9.]* bps/);
    // At the moved price the range takes more token0 than at the indexed one.
    expect(BigInt(deposit.expected_amount0)).toBeGreaterThan(BigInt(deposit.expected_amount1));
    const encoded = depositArgs(plan);
    const liquidityAt = (sqrtPrice: bigint) => liquidityFor({ amount0: encoded.max0, amount1: encoded.max1 }, { sqrtPrice, sqrtPriceLower: at(-100_000), sqrtPriceUpper: at(100_000) });
    expect(liquidityAt(BigInt(price.expected_sqrt_ratio))).toBeGreaterThanOrEqual(encoded.minimum);
    expect(encoded.minimum).toBeGreaterThan(0n);
    // The checks are centered there too, so the indexed price is past them.
    expect(BigInt(deposit.price_check.minimum_sqrt_ratio)).toBeLessThan(BigInt(price.expected_sqrt_ratio));
    expect(BigInt(deposit.price_check.maximum_sqrt_ratio)).toBeLessThan(at(0));
  });

  it("deposits into a full-range pool that its own swap goes through", async () => {
    const pool = derivePoolId({ token0: NATIVE, token1: USDC, extension: NATIVE, fee: "0", stableswapParams: { centerTick: 0, amplification: 0 } }) as ReturnType<typeof keyFor>;
    for (const amounts of [{}, { amount0: "0", amount1: E18.toString() }]) {
      const { spy } = mockWorld({ pool, poolEnd: 88_722_835, zeroX: ZERO_X_EMPTY });
      const { pool_price: price } = (await success({ ...args, ...amounts, pool_id: pool.pool_id, tick_lower: -88_722_835, tick_upper: 88_722_835 })).value.terms;
      expect(price.swap_uses_target_pool).toBe("yes");
      expect(Math.abs(price.expected_move_from_swap_bps)).toBeCloseTo(10, 0);
      spy.mockRestore();
    }
  });

  it("does not claim to know a move the provider does not state", async () => {
    for (const [world, uses] of [
      [{ route: "target-unaccounted" }, "yes"],
      [{ zeroX: 999_900, zeroXExtra: { route: { fills: [{ source: "Ekubo" }] } } }, "possible"],
      [{ zeroX: 999_900, zeroXExtra: { route: undefined } }, "unknown"],
    ] as const) {
      const { spy } = mockWorld(world as World);
      const { value } = await success(args);
      expect(value.terms.pool_price).toMatchObject({ swap_uses_target_pool: uses, expected_move_from_swap_bps: null });
      expect(value.terms.warnings.join(" ")).toContain("not known");
      spy.mockRestore();
    }
    mockWorld({ route: "elsewhere" });
    expect((await success(args)).value.terms).toMatchObject({ swap: { source: "ekubo" }, pool_price: { swap_uses_target_pool: "no", expected_move_from_swap_bps: 0 }, warnings: [] });
  });

  it("warns when the pool is priced away from the swap", async () => {
    mockWorld({ route: "elsewhere", ekubo: 900_000, zeroX: ZERO_X_EMPTY });
    const { terms } = (await success(args)).value;
    expect(terms.pool_price.above_swap_price_bps).toBeCloseTo(1_111, 0);
    expect(terms.warnings.join(" ")).toContain("above the swap's price");
  });

  it("sends only a wallet that can batch the deposit to a separate swap", async () => {
    mockWorld();
    const { value } = await success({ ...args, mode: "add_liquidity", token_id: "42", amount1: "1000" });
    const { instruction, steps } = value.atomicity.separate_swap;
    expect(instruction).toContain("Never send this plan's steps one by one");
    // Who cannot deposit afterwards is stopped before the swap is mentioned.
    expect(instruction.indexOf("do not swap")).toBeGreaterThan(0);
    expect(instruction.indexOf("do not swap")).toBeLessThan(instruction.indexOf("Swap with step 1"));
    expect(steps.map((step: Json) => step.tool)).toEqual(["get_quotes_with_plans", "prepare_lp_position_deposit"]);
    expect(steps[0].arguments).toEqual({
      chain_id: "8453", token_in: NATIVE, token_out: USDC, quote_type: "exact_input",
      amount: value.terms.swap.amount_sold, sender: OWNER, slippage_bps: 50,
    });
    expect(steps[1].arguments_template).toMatchObject({
      token_id: "42", mode: "add_liquidity", slippage_bps: 100,
      max_amount0: (E18 - BigInt(value.terms.swap.amount_sold)).toString(),
      max_amount1: "<1000 plus the measured amount received>",
    });
    // The first step's arguments are accepted as they stand.
    const quoted = await rpc("tools/call", { name: steps[0].tool, arguments: steps[0].arguments });
    expect(quoted.isError).toBeUndefined();
  });

  it("carries on with one provider down and reports it", async () => {
    mockWorld({ zeroX: fail({ message: "down" }) });
    expect((await success(args)).value.terms.swap).toMatchObject({ source: "ekubo", unavailable_sources: [{ source: "0x", retry_recommended: true }] });
    mockWorld({ ekubo: NO_ROUTE });
    expect((await success(args)).value.terms.swap).toMatchObject({ source: "0x", unavailable_sources: [{ source: "ekubo", code: "insufficient_liquidity" }] });
  });

  it("tells a missing route from a failed provider", async () => {
    mockWorld({ ekubo: NO_ROUTE, zeroX: ZERO_X_EMPTY });
    const none = content(await failure(args)).error;
    expect(none.code).toBe("quote_unavailable");
    expect(none.message).toContain("prepare_lp_position_deposit");
    expect(none.message).toContain("No swap route exists");
    expect(none.message).toContain("Nothing was prepared");
    mockWorld({ ekubo: TIMEOUT, zeroX: TIMEOUT });
    const down = content(await failure(args)).error;
    expect(down.message).toContain("retry the same call");
    expect(down.details.map((entry: Json) => entry.code)).toEqual(["upstream_timeout", "upstream_timeout"]);
  });

  it("rejects bad input by name before any upstream call", async () => {
    const { spy } = mockWorld();
    const { deposit_slippage_bps: _deposit, ...noDeposit } = args;
    const { swap_slippage_bps: _swap, ...noSwap } = args;
    const { pool_id: _pool, ...noPool } = args;
    for (const [input, detail] of [
      [noDeposit, "deposit_slippage_bps"],
      [noSwap, "swap_slippage_bps"],
      [noPool, "pool_id"],
      [{ ...args, deposit_slippage_bps: 0 }, "deposit_slippage_bps"],
      [{ ...args, deposit_slippage_bps: 5_001 }, "deposit_slippage_bps"],
      [{ ...args, swap_slippage_bps: 5_001 }, "swap_slippage_bps"],
      [{ ...args, amount0: "1.5" }, "amount0"],
      [{ ...args, amount0: (1n << 128n).toString() }, "amount0"],
      [{ ...args, amount0: "0" }, "amount0 or amount1 must be positive"],
      [{ ...args, tick_lower: 100_000 }, "invalid_bounds"],
      [{ ...args, tick_upper: 88_722_836 }, "tick_upper"],
      [{ ...args, mode: "add_liquidity" }, "token_id"],
      [{ ...args, token_id: "1" }, "token_id"],
      [{ ...args, mode: "add_liquidity", token_id: (1n << 256n).toString() }, "token_id exceeds uint256"],
      [{ ...args, core_address: OTHER }, "core_address"],
    ] as const) {
      expect(JSON.stringify(await failure(input as Json))).toContain(detail);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects pools it cannot deposit to before asking for a quote", async () => {
    const mevCapture = keyFor(NATIVE, USDC, "0x51f831c23fa4051862881Ef8EfC0c3C37905Ce49");
    for (const [world, input, code] of [
      [{ state: null }, {}, "uninitialized_pool"],
      [{ state: { ...STATE, sqrt_ratio: "0" } }, {}, "invalid_upstream_response"],
      [{ state: { ...STATE, liquidity: undefined } }, {}, "invalid_upstream_response"],
      [{ state: { ...STATE, tick: null } }, {}, "invalid_upstream_response"],
      [{ state: { ...STATE, tick: 88_722_837 } }, {}, "invalid_upstream_response"],
      [{}, { tick_lower: -100_001 }, "invalid_bounds"],
      [{ pool: mevCapture }, { chain_id: "1", pool_id: mevCapture.pool_id }, "retired_extension"],
    ] as const) {
      const { spy, quotes } = mockWorld(world as World);
      const { error } = content(await failure({ ...args, ...input }));
      expect(error.code).toBe(code);
      expect(quotes()).toHaveLength(0);
      if (code === "uninitialized_pool") expect(error.message).toContain("pool_initialized=false");
      spy.mockRestore();
    }
  });

  it("reports dust and a failed pool read without a plan", async () => {
    mockWorld({ ekubo: NO_ROUTE, zeroX: ZERO_X_EMPTY });
    expect(content(await failure({ ...args, amount0: "1", amount1: "0" })).error.code).toMatch(/invalid_liquidity|quote_unavailable/);
    mockWorld({ tokens: TIMEOUT });
    expect(content(await failure(args)).error).toMatchObject({ code: "upstream_timeout", details: { retryable: true } });
  });

  it("holds an unclassified asset and warns about restricted ones like the deposit tool", async () => {
    const nvda = "0xd0601ce157Db5bdC3162BbaC2a2C8aF5320D9EEC";
    const pool = keyFor(NATIVE, nvda);
    mockWorld({ pool, route: "elsewhere" });
    const { value, plan } = await success({ ...args, chain_id: "4663", pool_id: pool.pool_id });
    expect(value.jurisdiction.assets.map((asset: Json) => asset.token.toLowerCase())).toContain(nvda.toLowerCase());
    expect(value.jurisdiction.execution_hold || value.jurisdiction.restricted_jurisdictions.length > 0).toBe(true);
    expect(plan.extensions["ekubo.jurisdiction"]).toEqual(value.jurisdiction);
  });

  it("hands over a plan that expires and can be prepared again", async () => {
    mockWorld();
    const first = await success(args);
    expect(first.plan.simulation_failure_policy.execution_reverted).toMatchObject({ action: "reprepare_plan" });
    expect(first.plan.simulation_failure_policy.execution_reverted.instruction).toContain("nothing was swapped or deposited");
    const url = first.value.execution_plan_reference.url;
    setSystemTime(Date.now() + (ARTIFACT_TTL_SECONDS + 1) * 1000);
    try {
      expect((await fetchArtifact(url)).status).toBe(404);
      const again = await success(args);
      expect(again.value.execution_plan_reference.url).not.toBe(url);
      expect(again.value.terms.deposit).toEqual(first.value.terms.deposit);
    } finally {
      setSystemTime();
    }
  });
});

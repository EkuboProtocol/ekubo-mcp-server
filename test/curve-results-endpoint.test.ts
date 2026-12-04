import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { decodeFunctionData, encodeAbiParameters, getAddress, keccak256, parseAbi, stringToHex, zeroAddress } from "viem";
import worker from "../src/index.js";
import { fakeArtifactStore } from "./fake-r2.js";
import bigListing from "./fixtures/curve-pools-big.json";
import allExtra from "./fixtures/curve-pools-all-extra.json";
import baseApys from "./fixtures/curve-base-apys.json";

/**
 * The two-call Curve flow with the wallet's raw results passed straight back:
 * the server decodes bool, address, address[], uint256 and string words
 * itself and runs every check. Return data is encoded here independently of
 * the module, in the exact shape wallet_batch_eth_call returns.
 */

const PYUSD_POOL = "0x625E92624Bc2D88619ACCc1788365A69767f6200";
const PYUSD_GAUGE = "0xf69Fb60B79E463384b40dbFDFB633AB5a863C9A2";
const PYUSD = "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8";
const CRVUSD = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
const YB = "0x01791F726B4103694969820be083196cC7c045fF";
const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const TWOCRYPTO_POOL = "0x862CB4E988FB66E72f128d1183829f8c05B6c6A0";
const TWOCRYPTO_GAUGE = "0x5f1567558d0E1a685fe8eb78725fC2f9E8344Ab4";
const TWOCRYPTO_FACTORY = "0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const SMALL_POOL = "0xD27B00B6386172FC915F79a06B1374df2Da57d19";
const SMALL_COINS = ["0xd6759a4A3C9B89E2DE9250bdbb4d03Ac5bf7847d", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"];
const STABLE_NG_IMPLEMENTATION = "0xDCc91f930b42619377C200BA05b7513f2958b202";
const SENDER = "0x1111111111111111111111111111111111111111";
const MAX_UINT256 = (1n << 256n) - 1n;

type Json = Record<string, any>;
type Hex = `0x${string}`;

const word = {
  bool: (value: boolean) => encodeAbiParameters([{ type: "bool" }], [value]),
  address: (value: string) => encodeAbiParameters([{ type: "address" }], [value as Hex]),
  addresses: (value: string[]) => encodeAbiParameters([{ type: "address[]" }], [value as Hex[]]),
  addressPair: (value: string[]) => encodeAbiParameters([{ type: "address[2]" }], [value as [Hex, Hex]]),
  uint: (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value]),
  uints: (value: bigint[]) => encodeAbiParameters([{ type: "uint256[]" }], [value]),
  uintPair: (value: bigint[]) => encodeAbiParameters([{ type: "uint256[2]" }], [value as [bigint, bigint]]),
  string: (value: string) => encodeAbiParameters([{ type: "string" }], [value]),
};

function gaugeState(pool: string) {
  return { gauge_lp_token: word.address(pool), gauge_is_killed: word.bool(false) };
}

/** A pool's honest on-chain state, as raw return data per call id. */
function stableState(): Record<string, Hex> {
  return {
    factory_implementation: word.address(STABLE_NG_IMPLEMENTATION),
    // The word that a hand decoder turned into "0" in the live test.
    factory_is_meta: "0x0000000000000000000000000000000000000000000000000000000000000000",
    factory_coins: word.addresses([PYUSD, CRVUSD]),
    factory_balances: word.uints([5_000n, 70_000n]),
    factory_gauge: word.address(PYUSD_GAUGE),
    pool_fee: word.uint(1_000_000n),
    pool_a: word.uint(1_000n),
    lp_total_supply: word.uint(10_000n),
    ...gaugeState(PYUSD_POOL),
  };
}

function twocryptoState(version = "v2.1.0"): Record<string, Hex> {
  return {
    pool_factory: word.address(TWOCRYPTO_FACTORY),
    pool_version: word.string(version),
    factory_coins: word.addressPair([CRVUSD, CBBTC]),
    factory_balances: word.uintPair([10_000n, 20_000n]),
    factory_gauge: word.address(TWOCRYPTO_GAUGE),
    pool_fee: word.uint(5_000_000n),
    pool_a: word.uint(400_000n),
    lp_total_supply: word.uint(10_000n),
    ...gaugeState(TWOCRYPTO_POOL),
  };
}

const store = fakeArtifactStore();
const env = {
  ARTIFACT_STORE: store,
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "unused",
  ACROSS_API_KEY: "unused",
  ACROSS_INTEGRATOR_ID: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
};
const context = {} as ExecutionContext;

async function rpc(method: string, params: Json = {}) {
  const response = await worker.fetch(
    new Request("https://mcp.ekubo.org/mcp/curve", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    context,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5)) as Json;
}

async function call(name: string, args: Json) {
  const body = await rpc("tools/call", { name, arguments: args });
  expect(body.error).toBeUndefined();
  return body.result as Json;
}

let requested: string[] = [];
let fetchSpy: ReturnType<typeof spyOn> | undefined;
function curveApi() {
  requested = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = input.toString();
    requested.push(url);
    if (url.endsWith("/getPools/big/ethereum")) return Response.json(bigListing);
    if (url.endsWith("/getPools/all/ethereum")) {
      return Response.json({ ...bigListing, data: { ...bigListing.data, poolData: [...bigListing.data.poolData, ...allExtra.data.poolData] } });
    }
    if (url.endsWith("/getBaseApys/ethereum")) return Response.json(baseApys);
    throw new Error(`unexpected upstream ${url}`);
  }) as typeof fetch);
}

beforeEach(() => store.entries.clear());
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

async function artifact(reference: Json) {
  const response = await worker.fetch(new Request(reference.url), env, context);
  expect(response.status).toBe(200);
  const bytes = await response.text();
  expect(keccak256(stringToHex(bytes))).toBe(reference.integrity.value);
  return JSON.parse(bytes) as Json;
}

/**
 * Runs a bundle the way wallet_batch_eth_call does: every call in order,
 * echoing its id, with raw return data from `state` (or `0x` and
 * success:false for a call the state does not answer).
 */
async function walletRun(reference: Json, state: Record<string, Hex>) {
  const bundle = await artifact(reference);
  return bundle.calls.map((entry: Json, index: number) =>
    state[entry.id] === undefined
      ? { index, id: entry.id, success: false, return_data: "0x", error: "call reverted inside Multicall3 aggregate3" }
      : { index, id: entry.id, success: true, return_data: state[entry.id] },
  );
}

/** First call, wallet run, second call with results: the whole agent flow, no decoding. */
async function twoCalls(name: string, args: Json, state: Record<string, Hex>) {
  const first = (await call(name, args)).structuredContent;
  expect(first.quote_query.resume.arguments).toEqual({ results: expect.any(String) });
  const results = await walletRun(first.quote_query.read_calls_reference, state);
  return call(name, { ...args, results });
}

function stepsOf(result: Json) {
  expect(result.isError).not.toBe(true);
  return artifact(result.structuredContent.execution_plan_reference).then((body) => body.ordered_steps as Json[]);
}

function decode(step: Json, abi: string[]) {
  return decodeFunctionData({ abi: parseAbi(abi) as never, data: step.transaction.data }) as Json;
}

function storedPlans() {
  return [...store.entries.values()].filter((entry) => entry.value.includes('"ordered_steps"')).length;
}

function failedChecks(result: Json) {
  expect(result.structuredContent.error.code).toBe("curve_check_failed");
  expect(result.structuredContent.error.details).toMatchObject({ argument: "results", retryable: false });
  return result.structuredContent.error.details.failed_checks as Json[];
}

describe("tools/list advertises results on the two-call Curve tools", () => {
  it("describes results as the undecoded wallet array, and keeps it off get_curve_position", async () => {
    const tools = (await rpc("tools/list")).result.tools as Json[];
    for (const name of ["get_curve_pool", "prepare_curve_deposit", "prepare_curve_withdraw", "prepare_curve_gauge_stake", "prepare_curve_gauge_unstake", "prepare_curve_rewards_claim"]) {
      const tool = tools.find((entry) => entry.name === name)!;
      expect(tool.inputSchema.properties.results).toMatchObject({ type: "array", items: { description: "{id, success, return_data}" } });
      expect(tool.inputSchema.properties.results.description).toContain("undecoded");
      expect(tool.description).toContain("results");
    }
    const position = tools.find((entry) => entry.name === "get_curve_position")!;
    expect(position.inputSchema.properties.results).toBeUndefined();
  });
});

describe("get_curve_pool with results", () => {
  it("decodes bool, address, address[] and uint256 words and runs every check", async () => {
    curveApi();
    const first = (await call("get_curve_pool", { pool: PYUSD_POOL })).structuredContent;
    const results = await walletRun(first.current_state_query.read_calls_reference, stableState());
    const result = await call("get_curve_pool", { pool: PYUSD_POOL, results });
    expect(result.isError).not.toBe(true);
    const content = result.structuredContent;
    expect(content.current_state_query).toBeUndefined();
    expect(content.onchain_state).toMatchObject({
      checks_passed: true,
      values: {
        factory_is_meta: false,
        factory_implementation: STABLE_NG_IMPLEMENTATION,
        factory_coins: [PYUSD, CRVUSD],
        factory_balances: ["5000", "70000"],
        factory_gauge: PYUSD_GAUGE,
        pool_fee: "1000000",
        lp_total_supply: "10000",
        gauge_is_killed: false,
      },
    });
    expect(content.onchain_state.checked).toEqual(expect.arrayContaining(["factory_is_meta", "factory_coins", "gauge_lp_token"]));
    expect(content.coins.map((coin: Json) => coin.token)).toEqual([PYUSD, CRVUSD]);
  });

  it("returns the call id, expected and actual for a failed bool check", async () => {
    curveApi();
    const first = (await call("get_curve_pool", { pool: PYUSD_POOL })).structuredContent;
    const results = await walletRun(first.current_state_query.read_calls_reference, { ...stableState(), factory_is_meta: word.bool(true) });
    const result = await call("get_curve_pool", { pool: PYUSD_POOL, results });
    expect(failedChecks(result)).toEqual([{ call_id: "factory_is_meta", expected: false, actual: true }]);
    expect(result.structuredContent.error.message).toContain("factory_is_meta expected false, got true");
  });

  it("decodes a twocrypto-ng string version and fixed address[2] coins", async () => {
    curveApi();
    const first = (await call("get_curve_pool", { pool: TWOCRYPTO_POOL })).structuredContent;
    const results = await walletRun(first.current_state_query.read_calls_reference, twocryptoState());
    const content = (await call("get_curve_pool", { pool: TWOCRYPTO_POOL, results })).structuredContent;
    expect(content.onchain_state.values).toMatchObject({ pool_version: "v2.1.0", factory_coins: [CRVUSD, CBBTC], factory_balances: ["10000", "20000"] });
  });
});

describe("prepare_curve_deposit with results", () => {
  const args = { pool: PYUSD_POOL, sender: SENDER, amounts: ["1000000000", "1000000000000000000000"], slippage_bps: 50, stake: true };
  const quoted = 1984256076430074898056n;

  it("builds the same plan as the decoded form, from raw results alone", async () => {
    curveApi();
    const raw = await twoCalls("prepare_curve_deposit", args, { ...stableState(), quoted_lp_amount: word.uint(quoted) });
    const steps = await stepsOf(raw);
    const min = (quoted * 9950n) / 10000n;
    const zap = "function deposit_and_stake(address,address,address,uint256,address[],uint256[],uint256,bool,bool,address)";
    expect(decode(steps[2]!, [zap]).args).toEqual([
      PYUSD_POOL,
      PYUSD_POOL,
      PYUSD_GAUGE,
      2n,
      [PYUSD, CRVUSD],
      [1000000000n, 1000000000000000000000n],
      min,
      false,
      true,
      zeroAddress,
    ]);
    expect(raw.structuredContent.details).toMatchObject({ quoted_lp_amount: quoted.toString(), min_mint_amount: min.toString() });
    expect(raw.structuredContent.request).not.toHaveProperty("results");
    const legacy = await call("prepare_curve_deposit", {
      ...args,
      quoted_lp_amount: quoted.toString(),
      confirmation: { factory_coins: [PYUSD, CRVUSD], factory_gauge: PYUSD_GAUGE, factory_implementation: STABLE_NG_IMPLEMENTATION },
    });
    expect(legacy.structuredContent.plan_id).toBe(raw.structuredContent.plan_id);
    expect(await stepsOf(legacy)).toEqual(steps);
  });

  it("decodes a uint256 quote at the type's maximum exactly", async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_deposit", { ...args, stake: false, slippage_bps: 0 }, { ...stableState(), quoted_lp_amount: word.uint(MAX_UINT256) });
    const steps = await stepsOf(result);
    expect(decode(steps[2]!, ["function add_liquidity(uint256[],uint256,address) returns (uint256)"]).args[1]).toBe(MAX_UINT256);
  });

  it("refuses a zero uint256 quote", async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_deposit", args, { ...stableState(), quoted_lp_amount: word.uint(0n) });
    expect(result.structuredContent.error).toMatchObject({ code: "invalid_quote", details: { argument: "quoted_lp_amount" } });
    expect(storedPlans()).toBe(0);
  });

  for (const [label, override, expected] of [
    ["an address check", { factory_gauge: word.address(SENDER) }, [{ call_id: "factory_gauge", expected: PYUSD_GAUGE, actual: getAddress(SENDER) }]],
    ["an address[] check", { factory_coins: word.addresses([CRVUSD, PYUSD]) }, [{ call_id: "factory_coins", expected: [PYUSD, CRVUSD], actual: [CRVUSD, PYUSD] }]],
    ["the gauge's own record", { gauge_lp_token: word.address(CRVUSD) }, [{ call_id: "gauge_lp_token", expected: PYUSD_POOL, actual: CRVUSD }]],
    [
      "every failing check at once",
      { factory_is_meta: word.bool(true), factory_implementation: word.address(zeroAddress) },
      [
        { call_id: "factory_implementation", expected: STABLE_NG_IMPLEMENTATION, actual: zeroAddress },
        { call_id: "factory_is_meta", expected: false, actual: true },
      ],
    ],
  ] as const) {
    it(`reports ${label} with call id, expected and actual, and stores no plan`, async () => {
      curveApi();
      const result = await twoCalls("prepare_curve_deposit", args, { ...stableState(), quoted_lp_amount: word.uint(quoted), ...override });
      expect(failedChecks(result)).toEqual(expected as unknown as Json[]);
      expect(result.structuredContent.error.message).toContain("Nothing was prepared");
      expect(storedPlans()).toBe(0);
    });
  }

  it("reports a call that failed in the wallet, a missing call and undecodable bytes", async () => {
    curveApi();
    const first = (await call("prepare_curve_deposit", args)).structuredContent;
    const results = await walletRun(first.quote_query.read_calls_reference, { ...stableState(), quoted_lp_amount: word.uint(quoted) });
    const tampered = results
      .filter((entry: Json) => entry.id !== "pool_a")
      .map((entry: Json) =>
        entry.id === "quoted_lp_amount"
          ? { ...entry, success: false, return_data: "0x" }
          : entry.id === "factory_coins"
            ? { ...entry, return_data: "0x" }
            : entry,
      );
    const result = await call("prepare_curve_deposit", { ...args, results: tampered });
    expect(result.structuredContent.error).toMatchObject({ code: "curve_read_failed", details: { argument: "results", retryable: false } });
    expect(result.structuredContent.error.details.unreadable).toEqual([
      { call_id: "factory_coins", reason: expect.stringContaining("does not decode") },
      { call_id: "pool_a", reason: "missing from results" },
      { call_id: "quoted_lp_amount", reason: "the call failed in the wallet" },
    ]);
    expect(storedPlans()).toBe(0);
  });

  it("refuses duplicate ids", async () => {
    curveApi();
    const first = (await call("prepare_curve_deposit", args)).structuredContent;
    const results = await walletRun(first.quote_query.read_calls_reference, { ...stableState(), quoted_lp_amount: word.uint(quoted) });
    const result = await call("prepare_curve_deposit", { ...args, results: [...results, results[0]] });
    expect(result.structuredContent.error).toMatchObject({ code: "invalid_input", details: { argument: "results" } });
  });

  for (const [label, extra, text] of [
    ["results mixed with decoded values", { results: [{ id: "x", return_data: "0x" }], quoted_lp_amount: "1" }, "results replaces quoted_lp_amount"],
    ["malformed return_data", { results: [{ id: "x", return_data: "0xzz" }] }, "results"],
    ["an empty results array", { results: [] }, "results"],
    ["a result without return_data", { results: [{ id: "x" }] }, "return_data"],
  ] as const) {
    it(`rejects ${label} before any upstream call`, async () => {
      curveApi();
      const result = await call("prepare_curve_deposit", { ...args, ...extra });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(text);
      expect(requested).toEqual([]);
    });
  }
});

describe("prepare_curve_withdraw with results", () => {
  const base = { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1000", slippage_bps: 100 };

  it("decodes balances and LP supply for a balanced withdrawal", async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_withdraw", base, { ...stableState(), quoted_balance_0: word.uint(5_000n), quoted_balance_1: word.uint(70_000n) });
    const steps = await stepsOf(result);
    expect(decode(steps[0]!, ["function remove_liquidity(uint256,uint256[],address) returns (uint256[])"]).args).toEqual([1000n, [495n, 6930n], SENDER]);
    expect(result.structuredContent.details).toMatchObject({ quoted_amounts: ["500", "7000"], min_amounts: ["495", "6930"] });
    expect(result.structuredContent.request).not.toHaveProperty("results");
  });

  it("decodes a twocrypto-ng one-coin quote after checking the version", async () => {
    curveApi();
    const args = { ...base, pool: TWOCRYPTO_POOL, coin: CBBTC, unstake_first: true };
    const steps = await stepsOf(await twoCalls("prepare_curve_withdraw", args, { ...twocryptoState("v3.0.0"), quoted_coin_amount: word.uint(100n) }));
    expect(decode(steps[1]!, ["function remove_liquidity_one_coin(uint256,uint256,uint256,address) returns (uint256)"]).args).toEqual([1000n, 1n, 99n, SENDER]);
  });

  it("reports an untested twocrypto-ng version with its one_of list", async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_withdraw", { ...base, pool: TWOCRYPTO_POOL, coin: CBBTC }, { ...twocryptoState("v2.1.1"), quoted_coin_amount: word.uint(100n) });
    expect(failedChecks(result)).toEqual([{ call_id: "pool_version", expected: { one_of: ["v2.0.0", "v2.1.0", "v2.1.0d", "v3.0.0"] }, actual: "v2.1.1" }]);
  });

  it("rejects results mixed with decoded values before any upstream call", async () => {
    curveApi();
    const result = await call("prepare_curve_withdraw", { ...base, results: [{ id: "x", return_data: "0x" }], quoted_lp_total_supply: "1" });
    expect(result.structuredContent.error).toMatchObject({ code: "invalid_input", details: { argument: "results" } });
    expect(requested).toEqual([]);
  });
});

describe("gauge and claim tools with results", () => {
  it("stakes after the factory confirms the gauge", async () => {
    curveApi();
    const steps = await stepsOf(await twoCalls("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "7" }, stableState()));
    expect(decode(steps[1]!, ["function deposit(uint256)"])).toMatchObject({ functionName: "deposit", args: [7n] });
  });

  it('stakes the whole unstaked LP balance for amount "all", read from lp_balance', async () => {
    curveApi();
    const args = { pool: PYUSD_POOL, sender: SENDER, amount: "all" };
    const first = (await call("prepare_curve_gauge_stake", args)).structuredContent;
    const bundle = await artifact(first.quote_query.read_calls_reference);
    const lpRead = bundle.calls.find((entry: Json) => entry.id === "lp_balance");
    expect(getAddress(lpRead.to)).toBe(PYUSD_POOL);
    expect(decode({ transaction: lpRead }, ["function balanceOf(address) view returns (uint256)"]).args).toEqual([getAddress(SENDER)]);
    const balance = 990091000000000000n;
    const results = await walletRun(first.quote_query.read_calls_reference, { ...stableState(), lp_balance: word.uint(balance) });
    const result = await call("prepare_curve_gauge_stake", { ...args, results });
    const steps = await stepsOf(result);
    expect(steps.map((step) => step.kind)).toEqual(["approval", "execution", "allowance_cleanup"]);
    expect(decode(steps[0]!, ["function approve(address,uint256) returns (bool)"]).args).toEqual([PYUSD_GAUGE, balance]);
    expect(decode(steps[1]!, ["function deposit(uint256)"]).args).toEqual([balance]);
    expect(result.structuredContent.request.amount).toBe("all");
    expect(result.structuredContent.details.lp_amount).toBe(balance.toString());
    expect(result.structuredContent.onchain_validation.instruction).toContain('amount "all"');
  });

  it('refuses amount "all" when the wallet holds no unstaked LP', async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "all" }, { ...stableState(), lp_balance: word.uint(0n) });
    expect(result.structuredContent.error).toMatchObject({ code: "nothing_to_stake", details: { argument: "amount", retryable: false } });
    expect(storedPlans()).toBe(0);
  });

  it('refuses amount "all" when the lp_balance read failed', async () => {
    curveApi();
    const result = await twoCalls("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "all" }, stableState());
    expect(result.structuredContent.error).toMatchObject({ code: "curve_read_failed" });
    expect(result.structuredContent.error.details.unreadable).toEqual([{ call_id: "lp_balance", reason: "the call failed in the wallet" }]);
    expect(storedPlans()).toBe(0);
  });

  it('refuses amount "all" with legacy confirmation, and "all" for an unstake, before any upstream call', async () => {
    curveApi();
    const legacy = await call("prepare_curve_gauge_stake", {
      pool: PYUSD_POOL,
      sender: SENDER,
      amount: "all",
      confirmation: { factory_coins: [PYUSD, CRVUSD], factory_gauge: PYUSD_GAUGE, factory_implementation: STABLE_NG_IMPLEMENTATION },
    });
    expect(legacy.structuredContent.error).toMatchObject({ code: "invalid_input", details: { argument: "results" } });
    const unstake = await call("prepare_curve_gauge_unstake", { pool: PYUSD_POOL, sender: SENDER, amount: "all" });
    expect(unstake.isError).toBe(true);
    expect(unstake.content[0].text).toContain("amount");
    expect(requested).toEqual([]);
  });

  it("unstakes from a pool whose results confirm it", async () => {
    curveApi();
    const steps = await stepsOf(await twoCalls("prepare_curve_gauge_unstake", { pool: TWOCRYPTO_POOL, sender: SENDER, amount: "1" }, twocryptoState()));
    expect(getAddress(steps[0]!.transaction.to)).toBe(TWOCRYPTO_GAUGE);
  });

  it("claims the reward tokens the gauge lists, read from reward_count and reward_token_<i>", async () => {
    curveApi();
    const rewards = {
      reward_count: word.uint(2n),
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`reward_token_${i}`, word.address([YB, CRV][i] ?? zeroAddress)])),
    };
    const result = await twoCalls("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER }, { ...stableState(), ...rewards });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.details.reward_tokens).toEqual([CRV, YB, CRV]);
  });

  it("refuses a reward_count above the gauge maximum", async () => {
    curveApi();
    const rewards = { reward_count: word.uint(9n), ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`reward_token_${i}`, word.address(YB)])) };
    const result = await twoCalls("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER }, { ...stableState(), ...rewards });
    expect(failedChecks(result)).toEqual([{ call_id: "reward_count", expected: { at_most: "8" }, actual: "9" }]);
    expect(storedPlans()).toBe(0);
  });

  it("confirms a pool without a gauge from the zero factory record", async () => {
    curveApi();
    const state: Record<string, Hex> = {
      factory_implementation: word.address(STABLE_NG_IMPLEMENTATION),
      factory_is_meta: word.bool(false),
      factory_coins: word.addresses(SMALL_COINS),
      factory_balances: word.uints([1n, 1n]),
      factory_gauge: word.address(zeroAddress),
      pool_fee: word.uint(1n),
      pool_a: word.uint(1n),
      lp_total_supply: word.uint(10_000n),
      quoted_lp_amount: word.uint(100n),
    };
    const steps = await stepsOf(await twoCalls("prepare_curve_deposit", { pool: SMALL_POOL, sender: SENDER, amounts: ["1", "1"], slippage_bps: 10 }, state));
    expect(steps.map((step) => step.kind)).toEqual(["approval", "approval", "execution", "allowance_cleanup", "allowance_cleanup"]);
  });
});

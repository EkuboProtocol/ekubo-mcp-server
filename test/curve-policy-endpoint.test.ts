import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiItem,
  stringToHex,
  toFunctionSelector,
  type AbiFunction,
  type AbiParameter,
} from "viem";
import worker from "../src/index.js";
import { fakeArtifactStore } from "./fake-r2.js";
import bigListing from "./fixtures/curve-pools-big.json";
import allExtra from "./fixtures/curve-pools-all-extra.json";
import baseApys from "./fixtures/curve-base-apys.json";

/**
 * get_curve_pool's suggested_policy_rules, judged against every plan the
 * prepare_curve_* tools build for the same pool. The evaluator below follows
 * Cloud Wallet's documented semantics (docs/POLICIES.md: first match wins, a
 * selector must decode and re-encode exactly, unmatched calls go to review),
 * written independently of the module. A change to any plan's calldata that
 * the rules do not follow fails here instead of sending the user's automated
 * plans to owner review.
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
const MINTER = "0xd061D61a4d941c39E5453435B6345Dc261C2fcE0";
const ZAP = "0x56C526b0159a258887e0d79ec3a80dfb940d0cD7";
const ZERO = "0x0000000000000000000000000000000000000000";
const SENDER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x3333333333333333333333333333333333333333";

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

function stableState(coins = [PYUSD, CRVUSD], gauge: string = PYUSD_GAUGE, pool = PYUSD_POOL): Record<string, Hex> {
  return {
    factory_implementation: word.address(STABLE_NG_IMPLEMENTATION),
    factory_is_meta: word.bool(false),
    factory_coins: word.addresses(coins),
    factory_balances: word.uints([5_000n, 70_000n]),
    factory_gauge: word.address(gauge),
    pool_fee: word.uint(1_000_000n),
    pool_a: word.uint(1_000n),
    lp_total_supply: word.uint(10_000n),
    gauge_lp_token: word.address(pool),
    gauge_is_killed: word.bool(false),
  };
}

function twocryptoState(): Record<string, Hex> {
  return {
    pool_factory: word.address(TWOCRYPTO_FACTORY),
    pool_version: word.string("v2.1.0"),
    factory_coins: word.addressPair([CRVUSD, CBBTC]),
    factory_balances: word.uintPair([10_000n, 20_000n]),
    factory_gauge: word.address(TWOCRYPTO_GAUGE),
    pool_fee: word.uint(5_000_000n),
    pool_a: word.uint(400_000n),
    lp_total_supply: word.uint(10_000n),
    gauge_lp_token: word.address(TWOCRYPTO_POOL),
    gauge_is_killed: word.bool(false),
  };
}

const CONFIRMED: Record<string, Json> = {
  [PYUSD_POOL]: { factory_coins: [PYUSD, CRVUSD], factory_gauge: PYUSD_GAUGE, factory_implementation: STABLE_NG_IMPLEMENTATION },
  [TWOCRYPTO_POOL]: { factory_coins: [CRVUSD, CBBTC], factory_gauge: TWOCRYPTO_GAUGE, pool_version: "v2.1.0" },
  [SMALL_POOL]: { factory_coins: SMALL_COINS, factory_gauge: ZERO, factory_implementation: STABLE_NG_IMPLEMENTATION },
};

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
    // Merkl's feed is optional for get_curve_pool; an outage leaves merkl empty.
    return new Response("unavailable", { status: 503 });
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

async function walletRun(reference: Json, state: Record<string, Hex>) {
  const bundle = await artifact(reference);
  return bundle.calls.map((entry: Json, index: number) =>
    state[entry.id] === undefined
      ? { index, id: entry.id, success: false, return_data: "0x", error: "reverted" }
      : { index, id: entry.id, success: true, return_data: state[entry.id] },
  );
}

async function suggested(pool: string, caps: Json, state: Record<string, Hex>) {
  const first = await call("get_curve_pool", { pool, policy_caps: caps });
  expect(first.isError).not.toBe(true);
  expect(first.structuredContent.suggested_policy_rules).toBeUndefined();
  expect(first.structuredContent.current_state_query.instruction).toContain("policy_caps");
  const results = await walletRun(first.structuredContent.current_state_query.read_calls_reference, state);
  const second = await call("get_curve_pool", { pool, policy_caps: caps, results });
  expect(second.isError).not.toBe(true);
  return second.structuredContent.suggested_policy_rules as Json;
}

async function steps(name: string, args: Json) {
  const result = await call(name, { sender: SENDER, ...args, confirmation: { ...CONFIRMED[args.pool], ...(args.confirmation ?? {}) } });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent.execution_plan_ready).toBe(true);
  const plan = await artifact(result.structuredContent.execution_plan_reference);
  return plan.ordered_steps.map((step: Json) => step.transaction) as Json[];
}

// ---------------------------------------------------------------------------
// Cloud Wallet's predicate semantics, independently implemented.

type Value = unknown;

function elementType(param: AbiParameter): AbiParameter {
  return { ...param, type: param.type.replace(/\[\d*\]$/, "") } as AbiParameter;
}

function literal(raw: string, type: string, self: string): Value {
  if (type === "address") return (raw === "$self" ? self : raw).toLowerCase();
  if (/^u?int\d*$/.test(type)) return BigInt(raw);
  if (type === "bool") return raw === "true";
  return raw.toLowerCase();
}

function normalized(value: Value, type: string): Value {
  return type === "address" || typeof value === "string" ? String(value).toLowerCase() : value;
}

type Operator = (operand: any, value: Value, param: AbiParameter, self: string) => boolean;
const UINT = { type: "uint256" } as AbiParameter;

const OPERATORS: Record<string, Operator> = {
  eq: (operand, value, param, self) => normalized(value, param.type) === literal(operand, param.type, self),
  in: (operand: string[], value, param, self) => operand.some((entry) => normalized(value, param.type) === literal(entry, param.type, self)),
  lt: (operand, value) => (value as bigint) < BigInt(operand),
  lte: (operand, value) => (value as bigint) <= BigInt(operand),
  gt: (operand, value) => (value as bigint) > BigInt(operand),
  gte: (operand, value) => (value as bigint) >= BigInt(operand),
  each: (operand, value, param, self) => (value as Value[]).every((entry) => matches(operand, entry, elementType(param), self)),
  length: (operand, value, _param, self) => matches(operand, BigInt((value as Value[]).length), UINT, self),
  all: (operand: any[], value, param, self) => operand.every((entry) => matches(entry, value, param, self)),
  any: (operand: any[], value, param, self) => operand.some((entry) => matches(entry, value, param, self)),
  not: (operand, value, param, self) => !matches(operand, value, param, self),
  selector: (operand, value, _param, self) => selectorMatches(operand, value as Hex, self),
};

function matches(predicate: any, value: Value, param: AbiParameter, self: string): boolean {
  if (predicate === "any_value") return true;
  const [op, operand] = Object.entries(predicate)[0]! as [string, any];
  const operator = OPERATORS[op];
  if (operator === undefined) throw new Error(`predicate ${op} is not used by the suggested rules`);
  return operator(operand, value, param, self);
}

function selectorMatches(selector: { abi: string; args?: Record<string, any> }, data: Hex, self: string): boolean {
  const item = parseAbiItem(`function ${selector.abi}`) as AbiFunction;
  if (data.slice(0, 10).toLowerCase() !== toFunctionSelector(item)) return false;
  let decoded: readonly unknown[];
  try {
    decoded = (decodeFunctionData({ abi: [item], data }).args ?? []) as readonly unknown[];
  } catch {
    return false;
  }
  // Canonical encoding only: trailing bytes or dirty padding never match.
  if (encodeFunctionData({ abi: [item], args: decoded } as never).toLowerCase() !== data.toLowerCase()) return false;
  return Object.entries(selector.args ?? {}).every(([name, predicate]) => {
    const index = item.inputs.findIndex((input) => input.name === name);
    if (index < 0) throw new Error(`${selector.abi} has no argument ${name}`);
    return matches(predicate, decoded[index], item.inputs[index]!, self);
  });
}

/** First matching rule decides; an unmatched call goes to owner review. */
function decide(rules: Json[], tx: Json, self = SENDER): "allow" | "review" | "deny" {
  for (const rule of rules) {
    const fits =
      (rule.to === undefined || matches(rule.to, tx.to, { type: "address" } as AbiParameter, self)) &&
      (rule.native_value === undefined || matches(rule.native_value, BigInt(tx.value), { type: "uint256" } as AbiParameter, self)) &&
      (rule.calldata === undefined || matches(rule.calldata, tx.data, { type: "bytes" } as AbiParameter, self));
    if (fits) return rule.effect;
  }
  return "review";
}

/** The account's policy as an owner would save it: the suggestions, then a review fallback. */
function withFallback(rules: Json[]) {
  return [...rules, { effect: "review", label: "Everything else needs the owner" }];
}

function expectAllAllowed(rules: Json[], transactions: Json[]) {
  expect(transactions.length).toBeGreaterThan(0);
  for (const tx of transactions) expect({ to: tx.to, data: tx.data.slice(0, 10), decision: decide(withFallback(rules), tx) }).toMatchObject({ decision: "allow" });
}

// ---------------------------------------------------------------------------

const PYUSD_CAPS = { max_coin_amounts: ["1000000000000", "1000000000000000000000000"], max_lp_amount: "1000000000000000000000000" };
const TWOCRYPTO_CAPS = { max_coin_amounts: ["1000000000000000000000000", "1000000000"], max_lp_amount: "1000000000000000000000" };

describe("get_curve_pool advertises policy_caps", () => {
  it("names the argument, its units and the result field", async () => {
    const tools = (await rpc("tools/list")).result.tools as Json[];
    const tool = tools.find((entry) => entry.name === "get_curve_pool")!;
    expect(tool.description).toContain("suggested_policy_rules");
    expect(tool.description).toContain("policy_caps");
    expect(tool.inputSchema.properties.policy_caps.description).toContain("base units");
    expect(tool.inputSchema.properties.policy_caps.description).toContain("results");
    expect(tool.inputSchema.required ?? []).not.toContain("policy_caps");
  });
});

describe("suggested_policy_rules allow every Curve plan for the pool", () => {
  it("stable-ng: deposits, staking, claims and every withdrawal simulate as allow", async () => {
    curveApi();
    const policy = await suggested(PYUSD_POOL, PYUSD_CAPS, stableState());
    expect(policy.caps).toMatchObject({ ...PYUSD_CAPS, coins: [PYUSD, CRVUSD] });
    expect(policy.instruction).toContain("wallet_propose_transaction_policy");
    for (const rule of policy.rules) {
      expect(rule).toMatchObject({ effect: "allow", native_value: { eq: "0" } });
      expect(rule.label.length).toBeLessThanOrEqual(160);
    }
    // The deposit-and-stake zap rule pins pool, LP token and gauge, and puts no
    // predicate on a bool argument: the wallet's policy schema rejected one.
    const zapRule = policy.rules.find((rule: Json) => rule.to.eq === ZAP);
    expect(zapRule.calldata.selector.args).toMatchObject({
      deposit: { eq: PYUSD_POOL },
      lp_token: { eq: PYUSD_POOL },
      gauge: { eq: PYUSD_GAUGE },
    });
    expect(Object.keys(zapRule.calldata.selector.args)).not.toContain("use_underlying");
    expect(Object.keys(zapRule.calldata.selector.args)).not.toContain("use_dynarray");
    const pool = PYUSD_POOL;
    const transactions = [
      ...(await steps("prepare_curve_deposit", { pool, amounts: ["1000000000", "1000000000000000000000"], slippage_bps: 50, quoted_lp_amount: "1984256076430074898056" })),
      ...(await steps("prepare_curve_deposit", { pool, amounts: ["1000000000", "1000000000000000000000"], slippage_bps: 50, stake: true, quoted_lp_amount: "1984256076430074898056" })),
      ...(await steps("prepare_curve_deposit", { pool, amounts: ["0", "5"], slippage_bps: 50, stake: true, quoted_lp_amount: "5000" })),
      ...(await steps("prepare_curve_gauge_stake", { pool, amount: "1000" })),
      ...(await steps("prepare_curve_gauge_unstake", { pool, amount: "1000" })),
      ...(await steps("prepare_curve_rewards_claim", { pool, confirmation: { reward_tokens: [YB, CRV] } })),
      ...(await steps("prepare_curve_withdraw", { pool, lp_amount: "1000", slippage_bps: 100, quoted_balances: ["5000", "70000"], quoted_lp_total_supply: "10000" })),
      ...(await steps("prepare_curve_withdraw", { pool, lp_amount: "1000", slippage_bps: 100, coin: CRVUSD, unstake_first: true, quoted_coin_amount: "10000" })),
      ...(await steps("prepare_curve_withdraw", { pool, lp_amount: "1000", slippage_bps: 100, coin: PYUSD, quoted_coin_amount: "10000" })),
    ];
    expectAllAllowed(policy.rules, transactions);
    // Every rule is exercised by some plan: none is dead weight for the owner to review.
    const used = new Set(transactions.map((tx) => policy.rules.findIndex((rule: Json) => decide([rule], tx) === "allow")));
    expect([...used].sort((a, b) => a - b)).toEqual(policy.rules.map((_: Json, index: number) => index));
  });

  it("twocrypto-ng: the uint256[2] and uint256-index forms simulate as allow", async () => {
    curveApi();
    const policy = await suggested(TWOCRYPTO_POOL, TWOCRYPTO_CAPS, twocryptoState());
    const pool = TWOCRYPTO_POOL;
    const transactions = [
      ...(await steps("prepare_curve_deposit", { pool, amounts: ["7", "9"], slippage_bps: 50, quoted_lp_amount: "10000" })),
      ...(await steps("prepare_curve_deposit", { pool, amounts: ["7", "9"], slippage_bps: 50, stake: true, quoted_lp_amount: "10000" })),
      ...(await steps("prepare_curve_gauge_stake", { pool, amount: "1" })),
      ...(await steps("prepare_curve_gauge_unstake", { pool, amount: "1" })),
      ...(await steps("prepare_curve_rewards_claim", { pool, confirmation: { reward_tokens: [CRV] } })),
      ...(await steps("prepare_curve_withdraw", { pool, lp_amount: "1000", slippage_bps: 0, quoted_balances: ["10000", "20000"], quoted_lp_total_supply: "10000" })),
      ...(await steps("prepare_curve_withdraw", { pool, lp_amount: "1000", slippage_bps: 10, coin: CBBTC, unstake_first: true, quoted_coin_amount: "100" })),
    ];
    expectAllAllowed(policy.rules, transactions);
  });

  it("a pool with no gauge gets approvals and pool calls only", async () => {
    curveApi();
    const caps = { max_coin_amounts: ["100", "100"], max_lp_amount: "100" };
    const policy = await suggested(SMALL_POOL, caps, stableState(SMALL_COINS, ZERO, SMALL_POOL));
    const targets = new Set(policy.rules.map((rule: Json) => getAddress(rule.to.eq)));
    expect(targets).toEqual(new Set([getAddress(SMALL_POOL), ...SMALL_COINS.map((coin) => getAddress(coin))]));
    expect(policy.covers.join(" ")).not.toContain("gauge");
    const approvals = policy.rules.filter((rule: Json) => rule.calldata.selector.abi.startsWith("approve("));
    for (const rule of approvals) expect(rule.calldata.selector.args.spender).toEqual({ in: [SMALL_POOL] });
    expectAllAllowed(policy.rules, [
      ...(await steps("prepare_curve_deposit", { pool: SMALL_POOL, amounts: ["10", "0"], slippage_bps: 0, quoted_lp_amount: "10" })),
      ...(await steps("prepare_curve_withdraw", { pool: SMALL_POOL, lp_amount: "10", slippage_bps: 0, coin: SMALL_COINS[1], quoted_coin_amount: "10" })),
    ]);
  });
});

describe("suggested_policy_rules stay narrow", () => {
  async function pyusdRules() {
    curveApi();
    return (await suggested(PYUSD_POOL, PYUSD_CAPS, stableState())).rules as Json[];
  }
  const tx = (to: string, data: Hex, value = "0") => ({ to, data, value });
  const erc20 = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);
  const stableNg = parseAbi([
    "function add_liquidity(uint256[] amounts,uint256 min_mint_amount,address receiver) returns (uint256)",
    "function remove_liquidity_one_coin(uint256 burn_amount,int128 i,uint256 min_received,address receiver) returns (uint256)",
  ]);
  const twocryptoNg = parseAbi(["function add_liquidity(uint256[2] amounts,uint256 min_mint_amount,address receiver) returns (uint256)"]);
  const gauge = parseAbi(["function deposit(uint256 value)", "function deposit(uint256 value,address addr)"]);
  const minter = parseAbi(["function mint(address gauge_addr)", "function mint_for(address gauge_addr,address for_addr)"]);

  it("sends amounts over the caps to review", async () => {
    const rules = await pyusdRules();
    const [pyusdCap, crvusdCap] = PYUSD_CAPS.max_coin_amounts.map(BigInt);
    const lpCap = BigInt(PYUSD_CAPS.max_lp_amount);
    const approve = (token: string, spender: string, amount: bigint) =>
      tx(token, encodeFunctionData({ abi: erc20, functionName: "approve", args: [spender as Hex, amount] }));
    expect(decide(rules, approve(PYUSD, PYUSD_POOL, pyusdCap!))).toBe("allow");
    expect(decide(rules, approve(PYUSD, PYUSD_POOL, pyusdCap! + 1n))).toBe("review");
    expect(decide(rules, approve(CRVUSD, ZAP, crvusdCap! + 1n))).toBe("review");
    expect(decide(rules, approve(PYUSD_POOL, PYUSD_GAUGE, lpCap + 1n))).toBe("review");
    const stake = (amount: bigint) => tx(PYUSD_GAUGE, encodeFunctionData({ abi: gauge, functionName: "deposit", args: [amount] }));
    expect(decide(rules, stake(lpCap))).toBe("allow");
    expect(decide(rules, stake(lpCap + 1n))).toBe("review");
    // The add_liquidity array cap is the larger coin cap; the per-coin approvals bound what the pool can pull.
    const add = (amounts: bigint[]) => tx(PYUSD_POOL, encodeFunctionData({ abi: stableNg, functionName: "add_liquidity", args: [amounts, 1n, SENDER] }));
    expect(decide(rules, add([1n, crvusdCap!]))).toBe("allow");
    expect(decide(rules, add([1n, crvusdCap! + 1n]))).toBe("review");
  });

  it("sends other spenders, receivers, gauges, targets and native value to review", async () => {
    const rules = await pyusdRules();
    const approve = (token: string, spender: string) => tx(token, encodeFunctionData({ abi: erc20, functionName: "approve", args: [spender as Hex, 1n] }));
    expect(decide(rules, approve(PYUSD, OTHER))).toBe("review");
    expect(decide(rules, approve(PYUSD, PYUSD_GAUGE))).toBe("review");
    expect(decide(rules, approve(PYUSD_POOL, ZAP))).toBe("review");
    expect(decide(rules, approve(CBBTC, PYUSD_POOL))).toBe("review");
    const add = (receiver: string, min = 1n) => encodeFunctionData({ abi: stableNg, functionName: "add_liquidity", args: [[1n, 1n], min, receiver as Hex] });
    expect(decide(rules, tx(PYUSD_POOL, add(SENDER)))).toBe("allow");
    expect(decide(rules, tx(PYUSD_POOL, add(OTHER)))).toBe("review");
    expect(decide(rules, tx(PYUSD_POOL, add(SENDER, 0n)))).toBe("review");
    expect(decide(rules, tx(PYUSD_POOL, add(SENDER), "1"))).toBe("review");
    expect(decide(rules, tx(TWOCRYPTO_POOL, add(SENDER)))).toBe("review");
    const oneCoin = (i: bigint, receiver: string) =>
      tx(PYUSD_POOL, encodeFunctionData({ abi: stableNg, functionName: "remove_liquidity_one_coin", args: [1n, i, 1n, receiver as Hex] }));
    expect(decide(rules, oneCoin(1n, SENDER))).toBe("allow");
    expect(decide(rules, oneCoin(2n, SENDER))).toBe("review");
    expect(decide(rules, oneCoin(1n, OTHER))).toBe("review");
    // Staking for someone else, or minting CRV for another account or gauge, is not covered.
    expect(decide(rules, tx(PYUSD_GAUGE, encodeFunctionData({ abi: gauge, functionName: "deposit", args: [1n, OTHER] })))).toBe("review");
    expect(decide(rules, tx(MINTER, encodeFunctionData({ abi: minter, functionName: "mint", args: [PYUSD_GAUGE] })))).toBe("allow");
    expect(decide(rules, tx(MINTER, encodeFunctionData({ abi: minter, functionName: "mint", args: [TWOCRYPTO_GAUGE] })))).toBe("review");
    expect(decide(rules, tx(MINTER, encodeFunctionData({ abi: minter, functionName: "mint_for", args: [PYUSD_GAUGE, OTHER] })))).toBe("review");
  });

  it("does not follow a changed encoding: the two-coin array form misses the stable-ng rule", async () => {
    const rules = await pyusdRules();
    const fixed = encodeFunctionData({ abi: twocryptoNg, functionName: "add_liquidity", args: [[1n, 1n], 1n, SENDER] });
    expect(decide(rules, tx(PYUSD_POOL, fixed))).toBe("review");
    const dirty = (encodeFunctionData({ abi: stableNg, functionName: "add_liquidity", args: [[1n, 1n], 1n, SENDER] }) + "00") as Hex;
    expect(decide(rules, tx(PYUSD_POOL, dirty))).toBe("review");
  });
});

describe("get_curve_pool policy_caps errors", () => {
  it("refuses a cap list that does not match the pool's coins, naming the argument", async () => {
    curveApi();
    const result = await call("get_curve_pool", { pool: PYUSD_POOL, policy_caps: { max_coin_amounts: ["1", "2", "3"], max_lp_amount: "1" } });
    expect(result.structuredContent.error).toMatchObject({
      code: "invalid_input",
      details: { argument: "policy_caps.max_coin_amounts", coins: [PYUSD, CRVUSD], retryable: false },
    });
  });

  for (const [label, caps] of [
    ["a decimal cap", { max_coin_amounts: ["1.5", "1"], max_lp_amount: "1" }],
    ["a negative cap", { max_coin_amounts: ["1", "1"], max_lp_amount: "-1" }],
    ["a cap over uint256", { max_coin_amounts: [(1n << 256n).toString(), "1"], max_lp_amount: "1" }],
    ["a missing LP cap", { max_coin_amounts: ["1", "1"] }],
  ] as const) {
    it(`rejects ${label} before any upstream call`, async () => {
      curveApi();
      const result = await call("get_curve_pool", { pool: PYUSD_POOL, policy_caps: caps });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("policy_caps");
      expect(requested).toEqual([]);
    });
  }

  it("returns no rules when an on-chain check fails", async () => {
    curveApi();
    const first = await call("get_curve_pool", { pool: PYUSD_POOL, policy_caps: PYUSD_CAPS });
    const results = await walletRun(first.structuredContent.current_state_query.read_calls_reference, { ...stableState(), factory_gauge: word.address(OTHER) });
    const result = await call("get_curve_pool", { pool: PYUSD_POOL, policy_caps: PYUSD_CAPS, results });
    expect(result.structuredContent.error.code).toBe("curve_check_failed");
    expect(result.structuredContent.suggested_policy_rules).toBeUndefined();
  });

  it("omits the rules without policy_caps", async () => {
    curveApi();
    const first = await call("get_curve_pool", { pool: PYUSD_POOL });
    expect(first.structuredContent.current_state_query.instruction).not.toContain("policy_caps");
    const results = await walletRun(first.structuredContent.current_state_query.read_calls_reference, stableState());
    const result = await call("get_curve_pool", { pool: PYUSD_POOL, results });
    expect(result.structuredContent.onchain_state.checks_passed).toBe(true);
    expect(result.structuredContent.suggested_policy_rules).toBeUndefined();
  });
});

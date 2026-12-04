import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { decodeFunctionData, getAddress, keccak256, parseAbi, stringToHex } from "viem";
import worker from "../src/index.js";
import { ARTIFACT_TTL_SECONDS } from "../src/artifact-store.js";
import { fakeArtifactStore } from "./fake-r2.js";
import bigListing from "./fixtures/curve-pools-big.json";
import allExtra from "./fixtures/curve-pools-all-extra.json";
import baseApys from "./fixtures/curve-base-apys.json";

// Same captured fixtures as curve-endpoint.test.ts (Curve API, 2026-12-04).
const PYUSD_POOL = "0x625E92624Bc2D88619ACCc1788365A69767f6200";
const PYUSD_GAUGE = "0xf69Fb60B79E463384b40dbFDFB633AB5a863C9A2";
const PYUSD = "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8";
const CRVUSD = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
const YB = "0x01791F726B4103694969820be083196cC7c045fF";
const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const TWOCRYPTO_POOL = "0x862CB4E988FB66E72f128d1183829f8c05B6c6A0";
const TWOCRYPTO_GAUGE = "0x5f1567558d0E1a685fe8eb78725fC2f9E8344Ab4";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const THREE_POOL = "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7";
const SMALL_POOL = "0xD27B00B6386172FC915F79a06B1374df2Da57d19";
const MINTER = "0xd061D61a4d941c39E5453435B6345Dc261C2fcE0";
const GAUGE_CONTROLLER = "0x2F50D538606Fa9EDD2B11E2446BEb18C9D5846bB";
const SENDER = "0x1111111111111111111111111111111111111111";
const UNLISTED = "0x2222222222222222222222222222222222222222";
const MAX_UINT256 = ((1n << 256n) - 1n).toString();
const STABLE_NG_IMPLEMENTATION = "0xDCc91f930b42619377C200BA05b7513f2958b202";
// The wallet-decoded factory record each plan-producing call must carry back.
const PYUSD_CONFIRMED = {
  factory_coins: [PYUSD, CRVUSD],
  factory_gauge: PYUSD_GAUGE,
  factory_implementation: STABLE_NG_IMPLEMENTATION,
};
const TWOCRYPTO_CONFIRMED = { factory_coins: [CRVUSD, CBBTC], factory_gauge: TWOCRYPTO_GAUGE, pool_version: "v2.1.0" };
const SMALL_CONFIRMED = {
  factory_coins: ["0xd6759a4A3C9B89E2DE9250bdbb4d03Ac5bf7847d", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"],
  factory_gauge: "0x0000000000000000000000000000000000000000",
  factory_implementation: STABLE_NG_IMPLEMENTATION,
};
function confirmed(pool: string = PYUSD_POOL, rewards?: string[]) {
  const base = pool === TWOCRYPTO_POOL ? TWOCRYPTO_CONFIRMED : pool === SMALL_POOL ? SMALL_CONFIRMED : PYUSD_CONFIRMED;
  return rewards === undefined ? base : { ...base, reward_tokens: rewards };
}
const NOW = 1_800_000_000_000;

// Independent declarations: the test must not validate the module against itself.
const erc20 = parseAbi(["function approve(address spender,uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const stableNg = parseAbi([
  "function add_liquidity(uint256[] amounts,uint256 min_mint_amount,address receiver) returns (uint256)",
  "function calc_token_amount(uint256[] amounts,bool is_deposit) view returns (uint256)",
  "function remove_liquidity(uint256 burn_amount,uint256[] min_amounts,address receiver) returns (uint256[])",
  "function remove_liquidity_one_coin(uint256 burn_amount,int128 i,uint256 min_received,address receiver) returns (uint256)",
  "function calc_withdraw_one_coin(uint256 burn_amount,int128 i) view returns (uint256)",
  "function balances(uint256 i) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);
const twocryptoNg = parseAbi([
  "function add_liquidity(uint256[2] amounts,uint256 min_mint_amount,address receiver) returns (uint256)",
  "function calc_token_amount(uint256[2] amounts,bool deposit) view returns (uint256)",
  "function remove_liquidity(uint256 amount,uint256[2] min_amounts,address receiver) returns (uint256[2])",
  "function remove_liquidity_one_coin(uint256 token_amount,uint256 i,uint256 min_amount,address receiver) returns (uint256)",
  "function calc_withdraw_one_coin(uint256 token_amount,uint256 i) view returns (uint256)",
]);
const gauge = parseAbi([
  "function deposit(uint256 value)",
  "function withdraw(uint256 value)",
  "function claim_rewards()",
  "function claimable_tokens(address) returns (uint256)",
  "function claimable_reward(address,address) view returns (uint256)",
  "function lp_token() view returns (address)",
  "function is_killed() view returns (bool)",
  "function reward_count() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const minter = parseAbi(["function mint(address gauge_addr)"]);
const zap = parseAbi([
  "function deposit_and_stake(address deposit,address lp_token,address gauge,uint256 n_coins,address[] coins,uint256[] amounts,uint256 min_mint_amount,bool use_underlying,bool use_dynarray,address pool) payable",
]);
// Curve's CurveDeposit&StakeZap on Ethereum, as curve-js names it.
const ZAP = "0x56C526b0159a258887e0d79ec3a80dfb940d0cD7";
const ZERO = "0x0000000000000000000000000000000000000000";
const controller = parseAbi(["function gauge_types(address) view returns (int128)"]);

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
type Json = Record<string, any>;

async function rpc(path: string, method: string, params: Json = {}) {
  const response = await worker.fetch(
    new Request(`https://mcp.ekubo.org${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    context,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return JSON.parse(data) as Json;
}

async function call(name: string, args: Json) {
  const body = await rpc("/mcp/curve", "tools/call", { name, arguments: args });
  expect(body.error).toBeUndefined();
  const result = body.result as Json;
  if (result.structuredContent !== undefined) {
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  }
  return result;
}

let requested: string[] = [];
function curveApi(overrides: { big?: () => Response } = {}) {
  requested = [];
  return spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = input.toString();
    requested.push(url);
    if (url === "https://api.curve.finance/v1/getPools/big/ethereum") return overrides.big?.() ?? Response.json(bigListing);
    if (url === "https://api.curve.finance/v1/getPools/all/ethereum") {
      return Response.json({ ...bigListing, data: { ...bigListing.data, poolData: [...bigListing.data.poolData, ...allExtra.data.poolData] } });
    }
    if (url === "https://api.curve.finance/v1/getBaseApys/ethereum") return Response.json(baseApys);
    throw new Error(`unexpected upstream ${url}`);
  }) as typeof fetch);
}

/** The PYUSD pool with PYUSD swapped for USDT, which needs an allowance reset. */
function usdtListing() {
  const pools = bigListing.data.poolData.map((pool: Json) =>
    pool.address === PYUSD_POOL
      ? { ...pool, coins: [{ ...pool.coins[0], address: USDT, symbol: "USDT" }, pool.coins[1]] }
      : pool,
  );
  return Response.json({ ...bigListing, data: { ...bigListing.data, poolData: pools } });
}

async function artifact(reference: Json) {
  const response = await worker.fetch(new Request(reference.url), env, context);
  expect(response.status).toBe(200);
  const bytes = await response.text();
  expect(keccak256(stringToHex(bytes))).toBe(reference.integrity.value);
  expect(new TextEncoder().encode(bytes).length).toBe(reference.bytes);
  return JSON.parse(bytes) as Json;
}

async function plan(result: Json) {
  expect(result.isError).not.toBe(true);
  const content = result.structuredContent;
  expect(content.execution_plan).toBeUndefined();
  expect(content.execution_plan_ready).toBe(true);
  expect(content.execution_plan_reference).toMatchObject({ kind: "artifact_reference", artifact_type: "execution_plan" });
  const body = await artifact(content.execution_plan_reference);
  expect(body.chain_id).toBe("1");
  expect(body.sender).toBe(SENDER);
  return body.ordered_steps as Json[];
}

async function quoteCalls(result: Json) {
  expect(result.isError).not.toBe(true);
  const content = result.structuredContent;
  expect(content).toMatchObject({ phase: "quote", next_phase: "execute", execution_plan_ready: false });
  expect(content.execution_plan_reference).toBeUndefined();
  const reference = content.quote_query.read_calls_reference;
  expect(reference).toMatchObject({ kind: "artifact_reference", artifact_type: "read_calls" });
  const bundle = await artifact(reference);
  return new Map<string, Json>(bundle.calls.map((entry: Json) => [entry.id, entry]));
}

/** Stored execution plans; read bundles are stored too, so plans are told apart by their steps. */
function storedPlans() {
  return [...store.entries.values()].filter((entry) => entry.value.includes('"ordered_steps"')).length;
}

function decode(step: Json, abi: readonly unknown[]) {
  return { to: getAddress(step.transaction.to), ...decodeFunctionData({ abi: abi as never, data: step.transaction.data }) } as Json;
}

let fetchSpy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => store.entries.clear());
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  setSystemTime();
});

const PREPARE_TOOLS = [
  "prepare_curve_deposit",
  "prepare_curve_gauge_stake",
  "prepare_curve_gauge_unstake",
  "prepare_curve_rewards_claim",
  "prepare_curve_withdraw",
];

describe("Curve preparation tools are discoverable", () => {
  it("lists each with its required arguments, units and next step", async () => {
    const tools = (await rpc("/mcp/curve", "tools/list")).result.tools as Json[];
    for (const name of PREPARE_TOOLS) {
      const tool = tools.find((entry) => entry.name === name)!;
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.outputSchema.properties.execution_plan_reference).toBeDefined();
      expect(tool.inputSchema.required).toEqual(expect.arrayContaining(["pool", "sender"]));
      expect(tool.description).toContain("Ethereum");
    }
    const deposit = tools.find((tool) => tool.name === "prepare_curve_deposit")!;
    expect(deposit.inputSchema.required).toEqual(["pool", "sender", "amounts", "slippage_bps"]);
    expect(deposit.description).toContain("wallet_batch_eth_call");
    expect(deposit.inputSchema.properties.amounts.description).toContain("Base units");
    expect(deposit.inputSchema.properties.stake.description).toContain("all the new LP");
    const stake = tools.find((tool) => tool.name === "prepare_curve_gauge_stake")!;
    expect(stake.inputSchema.properties.amount.description).toContain('"all"');
    expect(stake.description).toContain('"all"');
    const unstake = tools.find((tool) => tool.name === "prepare_curve_gauge_unstake")!;
    expect(unstake.inputSchema.properties.amount.description).not.toContain('"all"');
    const withdraw = tools.find((tool) => tool.name === "prepare_curve_withdraw")!;
    expect(withdraw.inputSchema.required).toEqual(["pool", "sender", "lp_amount", "slippage_bps"]);
  });
});

describe("prepare_curve_deposit", () => {
  const args = { pool: PYUSD_POOL, sender: SENDER, amounts: ["1000000000", "1000000000000000000000"], slippage_bps: 50 };
  const confirmation = confirmed();

  it("returns a quote bundle first: on-chain identity checks plus calc_token_amount", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_deposit", { ...args, stake: true });
    const calls = await quoteCalls(result);
    expect(decode({ transaction: calls.get("quoted_lp_amount") }, stableNg)).toMatchObject({
      to: PYUSD_POOL,
      functionName: "calc_token_amount",
      args: [[1000000000n, 1000000000000000000000n], true],
    });
    expect(calls.has("factory_implementation")).toBe(true);
    const content = result.structuredContent;
    expect(content.quote_query.resume).toMatchObject({ tool: "prepare_curve_deposit", preserve_original_arguments: true });
    expect(Object.keys(content.quote_query.resume.arguments)).toEqual(["results"]);
    expect(Object.keys(content.quote_query.resume.decoded_arguments)).toEqual(["quoted_lp_amount", "confirmation"]);
    expect(Object.keys(content.quote_query.resume.decoded_arguments.confirmation)).toEqual(["factory_coins", "factory_gauge", "factory_implementation"]);
    expect(content.quote_query.checks).toContainEqual({ call_id: "gauge_lp_token", equals: PYUSD_POOL });
    expect(content.quote_query.checks).toContainEqual({ call_id: "factory_gauge", equals: PYUSD_GAUGE });
    expect(content.jurisdiction.assets.map((asset: Json) => getAddress(asset.token))).toEqual([PYUSD, CRVUSD]);
  });

  it("stakes the whole mint through the deposit-and-stake zap, with exact approvals and cleanup", async () => {
    fetchSpy = curveApi();
    const quoted = 1984256076430074898056n;
    const min = (quoted * 9950n) / 10000n;
    const result = await call("prepare_curve_deposit", { ...args, stake: true, quoted_lp_amount: quoted.toString(), confirmation });
    const steps = await plan(result);
    expect(steps.map((step) => step.kind)).toEqual(["approval", "approval", "execution", "allowance_cleanup", "allowance_cleanup"]);
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: PYUSD, args: [ZAP, 1000000000n] });
    expect(decode(steps[1]!, erc20)).toMatchObject({ to: CRVUSD, args: [ZAP, 1000000000000000000000n] });
    expect(decode(steps[2]!, zap)).toMatchObject({
      to: ZAP,
      functionName: "deposit_and_stake",
      args: [PYUSD_POOL, PYUSD_POOL, PYUSD_GAUGE, 2n, [PYUSD, CRVUSD], [1000000000n, 1000000000000000000000n], min, false, true, ZERO],
    });
    expect(decode(steps[3]!, erc20)).toMatchObject({ to: PYUSD, args: [ZAP, 0n] });
    expect(decode(steps[4]!, erc20)).toMatchObject({ to: CRVUSD, args: [ZAP, 0n] });
    // Nothing approves the gauge or calls it directly: the zap stakes for the sender.
    expect(steps.some((step) => getAddress(step.transaction.to) === PYUSD_GAUGE)).toBe(false);
    for (const step of steps) expect(step.transaction).toMatchObject({ from: SENDER, value: "0" });
    const content = result.structuredContent;
    expect(content.details).toMatchObject({
      min_mint_amount: min.toString(),
      staked_lp: "all_minted",
      min_staked_lp_amount: min.toString(),
      deposit_and_stake_zap: ZAP,
      slippage_bps: 50,
    });
    expect(content.details).not.toHaveProperty("staked_lp_amount");
    expect(content.onchain_validation.instruction).toContain("stake=false");
    expect(content.jurisdiction).toMatchObject({ coverage: "complete", execution_hold: false });
    const validation = await artifact(content.onchain_validation.read_calls_reference);
    expect(validation.from).toBe(SENDER);
    expect(validation.calls.map((entry: Json) => entry.id)).toEqual(expect.arrayContaining(["quoted_lp_amount", "coin_balance_0", "coin_balance_1"]));
  });

  it("deposits one side only and leaves the LP unstaked by default", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_deposit", { ...args, amounts: ["0", "5"], quoted_lp_amount: "5", confirmation });
    const steps = await plan(result);
    expect(steps.map((step) => step.kind)).toEqual(["approval", "execution", "allowance_cleanup"]);
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: CRVUSD, args: [PYUSD_POOL, 5n] });
    expect(decode(steps[1]!, stableNg)).toMatchObject({ to: PYUSD_POOL, args: [[0n, 5n], 4n, SENDER] });
    expect(result.structuredContent.details).toMatchObject({ staked_lp: "none" });
    expect(result.structuredContent.details.unstaked_remainder).toContain('amount "all"');
  });

  it("stakes a one-sided deposit through the zap, approving only the funded coin", async () => {
    fetchSpy = curveApi();
    const steps = await plan(await call("prepare_curve_deposit", { ...args, amounts: ["0", "5"], stake: true, quoted_lp_amount: "5", confirmation }));
    expect(steps.map((step) => step.kind)).toEqual(["approval", "execution", "allowance_cleanup"]);
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: CRVUSD, args: [ZAP, 5n] });
    expect(decode(steps[1]!, zap).args.slice(4, 7)).toEqual([[PYUSD, CRVUSD], [0n, 5n], 4n]);
  });

  it("honours slippage exactly at both boundaries", async () => {
    fetchSpy = curveApi();
    const exact = await plan(await call("prepare_curve_deposit", { ...args, slippage_bps: 0, quoted_lp_amount: MAX_UINT256, confirmation }));
    expect(decode(exact[2]!, stableNg).args[1]).toBe(BigInt(MAX_UINT256));
    const loose = await plan(await call("prepare_curve_deposit", { ...args, slippage_bps: 1_000, quoted_lp_amount: "123", confirmation }));
    expect(decode(loose[2]!, stableNg).args[1]).toBe(110n);
    const zeroed = await call("prepare_curve_deposit", { ...args, slippage_bps: 1_000, stake: true, quoted_lp_amount: "1", confirmation });
    expect(zeroed.structuredContent.error).toMatchObject({ code: "invalid_slippage", details: { argument: "slippage_bps" } });
    // Two plans, each with its validation read bundle; the refused call stored nothing.
    expect(store.entries.size).toBe(4);
  });

  it("encodes a twocrypto-ng deposit with the fixed two-coin array", async () => {
    fetchSpy = curveApi();
    const twocrypto = { ...args, pool: TWOCRYPTO_POOL, amounts: ["7", "9"], quoted_lp_amount: "10000", confirmation: confirmed(TWOCRYPTO_POOL) };
    const steps = await plan(await call("prepare_curve_deposit", twocrypto));
    expect(decode(steps[2]!, twocryptoNg)).toMatchObject({ to: TWOCRYPTO_POOL, functionName: "add_liquidity", args: [[7n, 9n], 9950n, SENDER] });
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: CRVUSD, args: [TWOCRYPTO_POOL, 7n] });
    // Staked, the zap calls the pool's two-argument uint256[2] form (use_dynarray false).
    const staked = await plan(await call("prepare_curve_deposit", { ...twocrypto, stake: true }));
    expect(decode(staked[2]!, zap)).toMatchObject({
      to: ZAP,
      args: [TWOCRYPTO_POOL, TWOCRYPTO_POOL, TWOCRYPTO_GAUGE, 2n, [CRVUSD, CBBTC], [7n, 9n], 9950n, false, false, ZERO],
    });
    expect(decode(staked[0]!, erc20)).toMatchObject({ to: CRVUSD, args: [ZAP, 7n] });
    expect(decode(staked[1]!, erc20)).toMatchObject({ to: CBBTC, args: [ZAP, 9n] });
  });

  it("prefixes a zero approval for a coin that needs an allowance reset", async () => {
    fetchSpy = curveApi({ big: usdtListing });
    const steps = await plan(await call("prepare_curve_deposit", { ...args, quoted_lp_amount: "1000", confirmation: { ...confirmation, factory_coins: [USDT, CRVUSD] } }));
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: USDT, args: [PYUSD_POOL, 0n] });
    expect(decode(steps[1]!, erc20)).toMatchObject({ to: USDT, args: [PYUSD_POOL, 1000000000n] });
  });

  it("refuses an amounts list that does not match the pool's coins", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_deposit", { ...args, amounts: ["1", "2", "3"] });
    expect(result.structuredContent.error).toMatchObject({ code: "invalid_amounts", details: { coins: [PYUSD, CRVUSD] } });
    const zero = await call("prepare_curve_deposit", { ...args, amounts: ["0", "0"] });
    expect(zero.structuredContent.error.code).toBe("invalid_amounts");
    expect(store.entries.size).toBe(0);
  });

  it("refuses to stake into a pool with no gauge", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_deposit", { ...args, pool: SMALL_POOL, stake: true });
    expect(result.structuredContent.error).toMatchObject({ code: "curve_pool_has_no_gauge", details: { pool: SMALL_POOL } });
    expect(store.entries.size).toBe(0);
  });
});

describe("prepare_curve_gauge_stake and prepare_curve_gauge_unstake", () => {
  it("confirms the gauge through the factory first, with no plan", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "1" });
    const calls = await quoteCalls(result);
    expect(decode({ transaction: calls.get("factory_gauge") }, parseAbi(["function get_gauge(address) view returns (address)"]))).toMatchObject({
      to: "0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf",
      args: [PYUSD_POOL],
    });
    expect(result.structuredContent.quote_query.checks).toContainEqual({ call_id: "factory_gauge", equals: PYUSD_GAUGE });
    expect(Object.keys(result.structuredContent.quote_query.resume.arguments)).toEqual(["results"]);
    expect(Object.keys(result.structuredContent.quote_query.resume.decoded_arguments)).toEqual(["confirmation"]);
    expect(storedPlans()).toBe(0);
  });

  it("stakes an exact LP amount with approval and cleanup", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: MAX_UINT256, confirmation: confirmed() });
    const steps = await plan(result);
    expect(steps.map((step) => step.kind)).toEqual(["approval", "execution", "allowance_cleanup"]);
    expect(decode(steps[0]!, erc20)).toMatchObject({ to: PYUSD_POOL, args: [PYUSD_GAUGE, BigInt(MAX_UINT256)] });
    expect(decode(steps[1]!, gauge)).toMatchObject({ to: PYUSD_GAUGE, functionName: "deposit", args: [BigInt(MAX_UINT256)] });
    expect(result.structuredContent.onchain_validation.checks).toEqual(
      expect.arrayContaining([
        { call_id: "factory_gauge", equals: PYUSD_GAUGE },
        { call_id: "gauge_lp_token", equals: PYUSD_POOL },
      ]),
    );
    expect(result.structuredContent.jurisdiction.assets[0].token.toLowerCase()).toBe(PYUSD_POOL.toLowerCase());
  });

  it("unstakes with a single gauge withdraw", async () => {
    fetchSpy = curveApi();
    const steps = await plan(await call("prepare_curve_gauge_unstake", { pool: TWOCRYPTO_POOL, sender: SENDER, amount: "1", confirmation: confirmed(TWOCRYPTO_POOL) }));
    expect(steps).toHaveLength(1);
    expect(decode(steps[0]!, gauge)).toMatchObject({ to: TWOCRYPTO_GAUGE, functionName: "withdraw", args: [1n] });
  });

  it("rejects a zero amount before any upstream call", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "0" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("amount");
    expect(requested).toEqual([]);
  });
});

describe("prepare_curve_rewards_claim", () => {
  it("mints CRV through the Minter and claims extra rewards", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER, confirmation: confirmed(PYUSD_POOL, [YB, CRV]) });
    const steps = await plan(result);
    expect(decode(steps[0]!, minter)).toMatchObject({ to: MINTER, functionName: "mint", args: [PYUSD_GAUGE] });
    expect(decode(steps[1]!, gauge)).toMatchObject({ to: PYUSD_GAUGE, functionName: "claim_rewards" });
    const content = result.structuredContent;
    expect(content.details.reward_tokens).toEqual([CRV, YB, CRV]);
    expect(content.jurisdiction.assets.map((asset: Json) => getAddress(asset.token))).toEqual([CRV, YB]);
    const reads = await artifact(content.onchain_validation.read_calls_reference);
    const byId = new Map<string, Json>(reads.calls.map((entry: Json) => [entry.id, entry]));
    expect(decode({ transaction: byId.get("gauge_type") }, controller)).toMatchObject({ to: GAUGE_CONTROLLER, args: [PYUSD_GAUGE] });
    expect(decode({ transaction: byId.get(`claimable_reward_${YB}`) }, gauge).args).toEqual([SENDER, YB]);
  });

  it("claims only extra rewards when crv is false", async () => {
    fetchSpy = curveApi();
    const steps = await plan(await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER, crv: false, confirmation: confirmed(PYUSD_POOL, [YB]) }));
    expect(steps.map((step) => decode(step, gauge).functionName)).toEqual(["claim_rewards"]);
  });

  it("refuses an empty claim before any upstream call", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER, crv: false, extra_rewards: false });
    expect(result.structuredContent.error.code).toBe("invalid_input");
    expect(requested).toEqual([]);
  });
});

describe("prepare_curve_withdraw", () => {
  const base = { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1000", slippage_bps: 100 };
  const confirmation = confirmed();

  it("quotes a balanced withdrawal with pool balances and LP supply", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_withdraw", base);
    const calls = await quoteCalls(result);
    expect(decode({ transaction: calls.get("quoted_balance_1") }, stableNg)).toMatchObject({ functionName: "balances", args: [1n] });
    expect(calls.has("lp_total_supply")).toBe(true);
    expect(Object.keys(result.structuredContent.quote_query.resume.decoded_arguments)).toEqual(["quoted_balances", "quoted_lp_total_supply", "confirmation"]);
  });

  it("sets each minimum to balance × lp_amount / supply less slippage", async () => {
    fetchSpy = curveApi();
    const result = await call("prepare_curve_withdraw", { ...base, quoted_balances: ["5000", "70000"], quoted_lp_total_supply: "10000", confirmation });
    const steps = await plan(result);
    expect(decode(steps[0]!, stableNg)).toMatchObject({ to: PYUSD_POOL, functionName: "remove_liquidity", args: [1000n, [495n, 6930n], SENDER] });
    expect(result.structuredContent.details).toMatchObject({ mode: "balanced", quoted_amounts: ["500", "7000"], min_amounts: ["495", "6930"] });
  });

  it("burns one wei less in the twocrypto-ng balanced formula, as the pool does", async () => {
    fetchSpy = curveApi();
    const args = { ...base, pool: TWOCRYPTO_POOL, slippage_bps: 0, quoted_balances: ["10000", "20000"], quoted_lp_total_supply: "10000", confirmation: confirmed(TWOCRYPTO_POOL) };
    const steps = await plan(await call("prepare_curve_withdraw", args));
    expect(decode(steps[0]!, twocryptoNg).args).toEqual([1000n, [999n, 1998n], SENDER]);
    const whole = await plan(await call("prepare_curve_withdraw", { ...args, lp_amount: "10000" }));
    expect(decode(whole[0]!, twocryptoNg).args[1]).toEqual([10000n, 20000n]);
  });

  it("withdraws one coin, unstaking first, with calc_withdraw_one_coin less slippage", async () => {
    fetchSpy = curveApi();
    const args = { ...base, coin: CRVUSD.toLowerCase(), unstake_first: true };
    const calls = await quoteCalls(await call("prepare_curve_withdraw", args));
    expect(decode({ transaction: calls.get("quoted_coin_amount") }, stableNg)).toMatchObject({ functionName: "calc_withdraw_one_coin", args: [1000n, 1n] });
    const result = await call("prepare_curve_withdraw", { ...args, quoted_coin_amount: "10000", confirmation });
    const steps = await plan(result);
    expect(decode(steps[0]!, gauge)).toMatchObject({ to: PYUSD_GAUGE, functionName: "withdraw", args: [1000n] });
    expect(decode(steps[1]!, stableNg)).toMatchObject({ functionName: "remove_liquidity_one_coin", args: [1000n, 1n, 9900n, SENDER] });
    expect(result.structuredContent.jurisdiction.assets.map((asset: Json) => getAddress(asset.token))).toEqual([CRVUSD]);
  });

  it("encodes a twocrypto-ng one-coin index as uint256", async () => {
    fetchSpy = curveApi();
    const steps = await plan(await call("prepare_curve_withdraw", { ...base, pool: TWOCRYPTO_POOL, coin: CBBTC, quoted_coin_amount: "100", confirmation: confirmed(TWOCRYPTO_POOL) }));
    expect(decode(steps[0]!, twocryptoNg)).toMatchObject({ functionName: "remove_liquidity_one_coin", args: [1000n, 1n, 99n, SENDER] });
  });

  for (const [label, args, code] of [
    ["a coin outside the pool", { coin: CBBTC }, "invalid_coin"],
    ["a one-coin quote without coin", { quoted_coin_amount: "1" }, "invalid_input"],
    ["balanced quotes with coin", { coin: PYUSD, quoted_balances: ["1", "2"] }, "invalid_input"],
    ["an lp_amount above the quoted supply", { quoted_balances: ["1", "2"], quoted_lp_total_supply: "999", confirmation: PYUSD_CONFIRMED }, "invalid_quote"],
    ["a balance list of the wrong length", { quoted_balances: ["1", "2", "3"], quoted_lp_total_supply: "10000", confirmation: PYUSD_CONFIRMED }, "invalid_quote"],
    ["unstake_first with no gauge", { pool: SMALL_POOL, unstake_first: true }, "curve_pool_has_no_gauge"],
  ] as const) {
    it(`refuses ${label} without storing a plan`, async () => {
      fetchSpy = curveApi();
      const result = await call("prepare_curve_withdraw", { ...base, ...args });
      expect(result.structuredContent.error.code).toBe(code);
      expect(result.structuredContent.error.message.length).toBeGreaterThan(20);
      expect(store.entries.size).toBe(0);
    });
  }
});

describe("Curve preparation input and upstream errors", () => {
  const valid: Record<string, Json> = {
    prepare_curve_deposit: { pool: PYUSD_POOL, sender: SENDER, amounts: ["1", "1"], slippage_bps: 10 },
    prepare_curve_gauge_stake: { pool: PYUSD_POOL, sender: SENDER, amount: "1" },
    prepare_curve_gauge_unstake: { pool: PYUSD_POOL, sender: SENDER, amount: "1" },
    prepare_curve_rewards_claim: { pool: PYUSD_POOL, sender: SENDER },
    prepare_curve_withdraw: { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1", slippage_bps: 10 },
  };

  for (const [name, args, argument] of [
    ["prepare_curve_deposit", { amounts: ["1.5", "1"] }, "amounts"],
    ["prepare_curve_deposit", { amounts: ["-1", "1"] }, "amounts"],
    ["prepare_curve_deposit", { amounts: [(1n << 256n).toString(), "1"] }, "uint256"],
    ["prepare_curve_deposit", { amounts: ["1"] }, "amounts"],
    ["prepare_curve_deposit", { slippage_bps: 1_001 }, "slippage_bps"],
    ["prepare_curve_withdraw", { slippage_bps: 10_000 }, "slippage_bps"],
    ["prepare_curve_gauge_stake", { confirmation: { factory_coins: [PYUSD], factory_gauge: PYUSD_GAUGE } }, "factory_coins"],
    ["prepare_curve_rewards_claim", { confirmation: { ...PYUSD_CONFIRMED, reward_tokens: ["YB"] } }, "reward_tokens"],
    ["prepare_curve_deposit", { slippage_bps: 0.5 }, "slippage_bps"],
    ["prepare_curve_deposit", { slippage_bps: undefined }, "slippage_bps"],
    ["prepare_curve_deposit", { quoted_lp_amount: "1e18" }, "quoted_lp_amount"],
    ["prepare_curve_gauge_stake", { sender: "sender.eth" }, "sender"],
    ["prepare_curve_gauge_unstake", { amount: undefined }, "amount"],
    ["prepare_curve_rewards_claim", { pool: "0x1234" }, "pool"],
    ["prepare_curve_withdraw", { chain_id: "8453" }, "Ethereum mainnet only"],
    ["prepare_curve_withdraw", { coin: "crvUSD" }, "coin"],
    ["prepare_curve_withdraw", { lp_amount: "0" }, "lp_amount"],
  ] as const) {
    it(`${name} rejects malformed ${argument} before any upstream call`, async () => {
      fetchSpy = curveApi();
      const result = await call(name, { ...valid[name], ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(argument);
      expect(requested).toEqual([]);
      expect(store.entries.size).toBe(0);
    });
  }

  for (const name of PREPARE_TOOLS) {
    it(`${name} refuses an unsupported pool type by name`, async () => {
      fetchSpy = curveApi();
      const result = await call(name, { ...valid[name], pool: THREE_POOL });
      expect(result.structuredContent.error).toMatchObject({ code: "unsupported_curve_pool_type", details: { pool: THREE_POOL } });
      expect(store.entries.size).toBe(0);
    });

    it(`${name} reports a pool missing from Curve's API`, async () => {
      fetchSpy = curveApi();
      const result = await call(name, { ...valid[name], pool: UNLISTED });
      expect(result.structuredContent.error).toMatchObject({ code: "curve_pool_not_found", details: { retryable: false } });
    });

    it(`${name} reports a Curve API timeout as retryable upstream_timeout`, async () => {
      fetchSpy = curveApi({
        big: () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
      });
      const result = await call(name, valid[name]!);
      expect(result.structuredContent.error).toMatchObject({ code: "upstream_timeout", details: { retryable: true } });
      expect(store.entries.size).toBe(0);
    });

    it(`${name} reports a Curve API HTTP failure as upstream_error`, async () => {
      fetchSpy = curveApi({ big: () => new Response("busy", { status: 503 }) });
      const result = await call(name, valid[name]!);
      expect(result.structuredContent.error).toMatchObject({ code: "upstream_error", details: { status: 503, retryable: true } });
      expect(result.structuredContent.error.message).toContain("Nothing was read or prepared");
    });
  }
});

describe("Curve plan handoff", () => {
  for (const [name, args] of [
    ["prepare_curve_deposit", { pool: PYUSD_POOL, sender: SENDER, amounts: ["1", "1"], slippage_bps: 10, stake: true, quoted_lp_amount: "100000", confirmation: PYUSD_CONFIRMED }],
    ["prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "1", confirmation: PYUSD_CONFIRMED }],
    ["prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER, confirmation: { ...PYUSD_CONFIRMED, reward_tokens: [YB] } }],
    ["prepare_curve_withdraw", { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1", slippage_bps: 10, coin: PYUSD, quoted_coin_amount: "100", confirmation: PYUSD_CONFIRMED }],
  ] as const) {
    it(`${name}: the reference expires and a retry re-prepares identical unsigned bytes`, async () => {
      setSystemTime(new Date(NOW));
      fetchSpy = curveApi();
      const first = await call(name, args);
      const steps = await plan(first);
      const reference = first.structuredContent.execution_plan_reference;
      const tampered = await worker.fetch(new Request(reference.url), env, context);
      expect(keccak256(stringToHex(`${await tampered.text()} `))).not.toBe(reference.integrity.value);
      setSystemTime(new Date(NOW + (ARTIFACT_TTL_SECONDS + 1) * 1000));
      const expired = await worker.fetch(new Request(reference.url), env, context);
      expect(expired.status).toBe(404);
      expect(await expired.json()).toMatchObject({ error: { code: "artifact_not_found_or_expired" } });
      const retry = await call(name, args);
      expect(retry.structuredContent.plan_id).toBe(first.structuredContent.plan_id);
      expect(await plan(retry)).toEqual(steps);
    });
  }
});

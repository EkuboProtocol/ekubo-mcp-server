import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { decodeFunctionData, getAddress, keccak256, parseAbi, stringToHex } from "viem";
import worker from "../src/index.js";
import { fakeArtifactStore } from "./fake-r2.js";
import bigListing from "./fixtures/curve-pools-big.json";
import allExtra from "./fixtures/curve-pools-all-extra.json";
import baseApys from "./fixtures/curve-base-apys.json";
import merklOpportunities from "./fixtures/merkl-curve-opportunities.json";

// Captured from https://api.curve.finance/v1 on 2026-12-04 and trimmed to five
// pools: the PYUSD/crvUSD stable-ng example, a twocrypto-ng pool, the legacy
// 3pool, an older stable-ng build, and (full listing only) a small pool.
const PYUSD_POOL = "0x625E92624Bc2D88619ACCc1788365A69767f6200";
const PYUSD_GAUGE = "0xf69Fb60B79E463384b40dbFDFB633AB5a863C9A2";
const PYUSD = "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8";
const CRVUSD = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
const YB = "0x01791F726B4103694969820be083196cC7c045fF";
const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const TWOCRYPTO_POOL = "0x862CB4E988FB66E72f128d1183829f8c05B6c6A0";
const THREE_POOL = "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7";
const OLD_STABLE_NG_POOL = "0xF55B0f6F2Da5ffDDb104b58a60F2862745960442";
const SMALL_POOL = "0xD27B00B6386172FC915F79a06B1374df2Da57d19";
const STABLE_NG_FACTORY = "0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf";
const TWOCRYPTO_NG_FACTORY = "0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F";
const STABLE_NG_IMPLEMENTATION = "0xDCc91f930b42619377C200BA05b7513f2958b202";
const OWNER = "0x1111111111111111111111111111111111111111";
const UNLISTED = "0x2222222222222222222222222222222222222222";

// Independent declarations: the test must not validate the module against itself.
const factoryAbi = parseAbi([
  "function get_implementation_address(address) view returns (address)",
  "function is_meta(address) view returns (bool)",
  "function get_coins(address) view returns (address[])",
  "function get_balances(address) view returns (uint256[])",
  "function get_gauge(address) view returns (address)",
]);
const poolAbi = parseAbi([
  "function fee() view returns (uint256)",
  "function A() view returns (uint256)",
  "function factory() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);
const gaugeAbi = parseAbi([
  "function lp_token() view returns (address)",
  "function is_killed() view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function claimable_tokens(address) returns (uint256)",
  "function claimable_reward(address,address) view returns (uint256)",
  "function reward_count() view returns (uint256)",
  "function reward_tokens(uint256) view returns (address)",
]);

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
  const data = text.startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return JSON.parse(data) as Json;
}

async function call(name: string, args: Json, path = "/mcp/curve") {
  const body = await rpc(path, "tools/call", { name, arguments: args });
  expect(body.error).toBeUndefined();
  const result = body.result as Json;
  // SDK input validation answers in plain text with no structuredContent.
  if (result.structuredContent !== undefined) {
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  }
  return result;
}

// Captured from https://api.merkl.xyz/v4/opportunities?chainId=1&mainProtocolId=curve
// on 2026-12-04 and trimmed: the PYUSD/crvUSD LP campaign (YIELD_BASIS_PID,
// crvUSD), its child campaign on the gauge, and a bdUSD/MUSD pool absent from
// the Curve fixture.
const MERKL_OPPORTUNITIES =
  "https://api.merkl.xyz/v4/opportunities?chainId=1&mainProtocolId=curve&status=LIVE&campaigns=true&items=100&page=";
const MERKL_CRVUSD = "0x5D29949F8e64fA2f9cB2B1Fa190244b9413bc3Ea";

let requested: string[] = [];
function curveApi(
  overrides: { big?: () => Response; all?: () => Response; apys?: () => Response; merkl?: (page: number) => Response } = {},
) {
  requested = [];
  const routes: Record<string, () => Response> = {
    "https://api.curve.finance/v1/getPools/big/ethereum": () => overrides.big?.() ?? Response.json(bigListing),
    "https://api.curve.finance/v1/getPools/all/ethereum": () => overrides.all?.() ?? Response.json({
      ...bigListing,
      data: { ...bigListing.data, poolData: [...bigListing.data.poolData, ...allExtra.data.poolData] },
    }),
    "https://api.curve.finance/v1/getBaseApys/ethereum": () => overrides.apys?.() ?? Response.json(baseApys),
  };
  const merkl = (page: number) => overrides.merkl?.(page) ?? Response.json(page === 0 ? merklOpportunities : []);
  return spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = input.toString();
    requested.push(url);
    const route = routes[url];
    if (route !== undefined) return route();
    if (url.startsWith(MERKL_OPPORTUNITIES)) return merkl(Number(url.slice(MERKL_OPPORTUNITIES.length)));
    throw new Error(`unexpected upstream ${url}`);
  }) as typeof fetch);
}

async function readBundle(result: Json) {
  expect(result.isError).not.toBe(true);
  const query = result.structuredContent.current_state_query;
  expect(query.read_calls).toBeUndefined();
  const reference = query.read_calls_reference;
  expect(reference).toMatchObject({ kind: "artifact_reference", artifact_type: "read_calls" });
  const response = await worker.fetch(new Request(reference.url), env, context);
  expect(response.status).toBe(200);
  const bytes = await response.text();
  expect(keccak256(stringToHex(bytes))).toBe(reference.integrity.value);
  const bundle = JSON.parse(bytes) as Json;
  expect(bundle.chain_id).toBe("1");
  return new Map<string, Json>(bundle.calls.map((entry: Json) => [entry.id, entry]));
}

function decoded(entry: Json | undefined, abi: typeof factoryAbi | typeof poolAbi | typeof gaugeAbi) {
  expect(entry).toBeDefined();
  return { to: getAddress(entry!.to), ...decodeFunctionData({ abi, data: entry!.data }) };
}

let fetchSpy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => store.entries.clear());
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

describe("Curve tools are discoverable", () => {
  const names = [
    "get_curve_deployment", "get_curve_pools", "get_curve_pool", "get_curve_position",
    "prepare_curve_deposit", "prepare_curve_gauge_stake", "prepare_curve_gauge_unstake",
    "prepare_curve_rewards_claim", "prepare_curve_withdraw",
  ];

  for (const path of ["/mcp/curve", "/mcp?protocols=curve"]) {
    it(`lists exactly the Curve tools at ${path}`, async () => {
      const tools = (await rpc(path, "tools/list")).result.tools as Json[];
      expect(tools.map((tool) => tool.name)).toEqual(names);
      for (const tool of tools) {
        expect(tool.annotations.readOnlyHint).toBe(true);
        expect(tool.outputSchema.type).toBe("object");
      }
      const pools = tools.find((tool) => tool.name === "get_curve_pools")!;
      expect(pools.inputSchema.properties.limit).toMatchObject({ default: 20, maximum: 50 });
      expect(pools.inputSchema.properties.offset).toMatchObject({ default: 0 });
      expect(pools.description).toContain("base units");
    });
  }

  it("is bundled into /mcp and named in the root listing", async () => {
    const tools = (await rpc("/mcp", "tools/list")).result.tools as Json[];
    for (const name of names) expect(tools.some((tool) => tool.name === name)).toBe(true);
    const root = await worker.fetch(new Request("https://mcp.ekubo.org/"), env, context);
    expect(await root.text()).toContain("/mcp/curve");
  });

  it("serves the use-curve skill and names it in the instructions", async () => {
    const init = await rpc("/mcp/curve", "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "curve-skill-test", version: "1" },
    });
    const instructions = init.result.instructions as string;
    expect(instructions).toContain("ekubo://skills/use-curve");
    expect(instructions).toContain("Only gauge-staked LP earns CRV and most Merkl incentives");
    expect(instructions).toContain("prepare_merkl_claim");

    const uris = ((await rpc("/mcp/curve", "resources/list")).result.resources as Json[]).map((r) => r.uri);
    expect(uris).toEqual(
      expect.arrayContaining(["ekubo://skills/use-curve", "ekubo://skills/use-curve/references/discovery.md"]),
    );
    // A Merkl-only client is not offered the Curve skill.
    const merkl = ((await rpc("/mcp/merkl", "resources/list")).result.resources as Json[]).map((r) => r.uri);
    expect(merkl).not.toContain("ekubo://skills/use-curve");

    const skill = (await rpc("/mcp/curve", "resources/read", { uri: "ekubo://skills/use-curve" })).result
      .contents[0].text as string;
    expect(skill).toContain("name: use-curve");
    // Every tool the workflow names exists, and Merkl claims are pointed elsewhere.
    for (const name of names) expect(skill).toContain(name);
    expect(skill).toContain("prepare_merkl_claim");
    expect(skill).toContain(PYUSD_GAUGE);

    const http = await worker.fetch(new Request("https://mcp.ekubo.org/skills/use-curve/SKILL.md"), env, context);
    expect(http.status).toBe(200);
    expect(await http.text()).toBe(skill);
  });

  it("returns the fixed deployment without any request", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_deployment", {});
    expect(result.isError).not.toBe(true);
    expect(requested).toEqual([]);
    expect(result.structuredContent.deployment).toMatchObject({
      chain_id: "1",
      crv: CRV,
      minter: "0xd061D61a4d941c39E5453435B6345Dc261C2fcE0",
      gauge_controller: "0x2F50D538606Fa9EDD2B11E2446BEb18C9D5846bB",
      deposit_and_stake_zap: "0x56C526b0159a258887e0d79ec3a80dfb940d0cD7",
      stable_ng: { factory: STABLE_NG_FACTORY, plain_implementation: STABLE_NG_IMPLEMENTATION },
      twocrypto_ng: { factory: TWOCRYPTO_NG_FACTORY },
    });
  });
});

describe("get_curve_pools", () => {
  it("finds the PYUSD/crvUSD pool by coin with exact balances, gauge and APYs", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pools", { token: PYUSD.toLowerCase() });
    const content = result.structuredContent;
    expect(content.page).toEqual({ offset: 0, limit: 20, total: 1, next_offset: null });
    const [pool] = content.pools;
    expect(pool).toMatchObject({
      pool: PYUSD_POOL,
      pool_type: "stable_ng",
      supported: true,
      implementation: "factory-stable-ng/plainstableng",
      factory: STABLE_NG_FACTORY,
      lp_token: PYUSD_POOL,
      gauge: PYUSD_GAUGE,
    });
    expect(pool.coins).toEqual([
      { token: PYUSD, symbol: "PYUSD", decimals: 6, balance: "4989611918773", usd_price: 1.000081520920796 },
      { token: CRVUSD, symbol: "crvUSD", decimals: 18, balance: "37465771774113841147564911", usd_price: 0.9957663247194899 },
    ]);
    expect(pool.apy_pct).toMatchObject({
      base_daily: 0.58,
      base_weekly: 0.47,
      crv_min: 0.5780875206670896,
      crv_max: 1.4452188016677239,
    });
    expect(pool.apy_pct.rewards.map((reward: Json) => reward.token)).toEqual([YB, CRV]);
  });

  it("filters by pool address and marks unsupported types", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pools", { pool: THREE_POOL });
    expect(result.structuredContent.pools).toHaveLength(1);
    expect(result.structuredContent.pools[0]).toMatchObject({ pool: THREE_POOL, supported: false, pool_type: null });
  });

  it("pages by TVL and keeps only supported pools on request", async () => {
    fetchSpy = curveApi();
    const first = (await call("get_curve_pools", { supported_only: true, limit: 1 })).structuredContent;
    expect(first.page).toEqual({ offset: 0, limit: 1, total: 2, next_offset: 1 });
    const second = (await call("get_curve_pools", { supported_only: true, limit: 1, offset: 1 })).structuredContent;
    expect(second.page.next_offset).toBeNull();
    const pages = [first.pools[0], second.pools[0]];
    expect(pages.map((pool: Json) => pool.pool).sort()).toEqual([PYUSD_POOL, TWOCRYPTO_POOL].sort());
    expect(pages[0].tvl_usd).toBeGreaterThanOrEqual(pages[1].tvl_usd);
    expect(pages.every((pool: Json) => pool.supported)).toBe(true);
  });

  it("returns an empty page, not an error, when nothing matches", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pools", { token: UNLISTED });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.pools).toEqual([]);
    expect(result.structuredContent.page).toEqual({ offset: 0, limit: 20, total: 0, next_offset: null });
  });

  it("returns an empty page past the end", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pools", { offset: 500 });
    expect(result.structuredContent.pools).toEqual([]);
    expect(result.structuredContent.page.total).toBe(4);
  });
});

describe("get_curve_pool", () => {
  it("returns the stable-ng example pool with an on-chain confirmation bundle", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", { pool: PYUSD_POOL.toLowerCase() });
    const content = result.structuredContent;
    expect(content).toMatchObject({
      protocol: "curve",
      chain_id: "1",
      pool: PYUSD_POOL,
      pool_type: "stable_ng",
      lp_token: PYUSD_POOL,
      lp_decimals: 18,
      gauge: PYUSD_GAUGE,
    });
    expect(requested).not.toContain("https://api.curve.finance/v1/getPools/all/ethereum");
    const calls = await readBundle(result);
    expect([...calls.keys()]).toEqual([
      "factory_implementation", "factory_is_meta", "factory_coins", "factory_balances", "factory_gauge",
      "pool_fee", "pool_a", "lp_total_supply", "gauge_lp_token", "gauge_is_killed",
    ]);
    expect(decoded(calls.get("factory_implementation"), factoryAbi)).toMatchObject({
      to: STABLE_NG_FACTORY, functionName: "get_implementation_address", args: [PYUSD_POOL],
    });
    expect(decoded(calls.get("factory_coins"), factoryAbi)).toMatchObject({ to: STABLE_NG_FACTORY, args: [PYUSD_POOL] });
    expect(decoded(calls.get("pool_fee"), poolAbi)).toMatchObject({ to: PYUSD_POOL, functionName: "fee" });
    expect(decoded(calls.get("gauge_lp_token"), gaugeAbi)).toMatchObject({ to: PYUSD_GAUGE, functionName: "lp_token" });
    for (const entry of calls.values()) expect(entry.decode.required).toBe(true);
    expect(content.current_state_query.checks).toEqual([
      { call_id: "factory_implementation", equals: STABLE_NG_IMPLEMENTATION },
      { call_id: "factory_is_meta", equals: false },
      { call_id: "factory_coins", equals: [PYUSD, CRVUSD] },
      { call_id: "factory_gauge", equals: PYUSD_GAUGE },
      { call_id: "gauge_lp_token", equals: PYUSD_POOL },
    ]);
  });

  it("confirms a twocrypto-ng pool through its factory", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", { pool: TWOCRYPTO_POOL });
    expect(result.structuredContent.pool_type).toBe("twocrypto_ng");
    const calls = await readBundle(result);
    expect(decoded(calls.get("pool_factory"), poolAbi)).toMatchObject({ to: TWOCRYPTO_POOL, functionName: "factory" });
    expect(getAddress(calls.get("factory_coins")!.to)).toBe(TWOCRYPTO_NG_FACTORY);
    expect(calls.has("factory_implementation")).toBe(false);
    expect(result.structuredContent.current_state_query.checks[0]).toEqual({
      call_id: "pool_factory", equals: TWOCRYPTO_NG_FACTORY,
    });
    // One API label covers several contract builds, so the version is pinned on chain.
    expect(calls.get("pool_version")).toMatchObject({ to: TWOCRYPTO_POOL, data: "0x54fd4d50" });
    expect(result.structuredContent.current_state_query.checks[1]).toEqual({
      call_id: "pool_version", one_of: ["v2.0.0", "v2.1.0", "v2.1.0d", "v3.0.0"],
    });
    expect(result.structuredContent.current_state_query.instruction).toContain("results");
  });

  it("falls back to the full listing for a pool under the big listing's TVL floor", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", { pool: SMALL_POOL });
    expect(result.structuredContent).toMatchObject({ pool: SMALL_POOL, gauge: null });
    expect(result.structuredContent.source.pools).toBe("https://api.curve.finance/v1/getPools/all/ethereum");
    const calls = await readBundle(result);
    expect(calls.has("gauge_lp_token")).toBe(false);
    expect(result.structuredContent.current_state_query.checks).toContainEqual({
      call_id: "factory_gauge", equals: "0x0000000000000000000000000000000000000000",
    });
  });

  for (const [label, pool, implementation] of [
    ["a legacy main-registry pool", THREE_POOL, "main"],
    ["an older stable-ng build", OLD_STABLE_NG_POOL, "factory-stable-ng/plainstableng-old"],
  ] as const) {
    it(`refuses ${label} by naming its type, with no read bundle`, async () => {
      fetchSpy = curveApi();
      const result = await call("get_curve_pool", { pool });
      expect(result.isError).toBe(true);
      const error = result.structuredContent.error;
      expect(error.code).toBe("unsupported_curve_pool_type");
      expect(error.message).toContain(implementation);
      expect(error.message).toContain("get_curve_pools");
      expect(error.details.pool).toBe(pool);
      expect(error.details.supported_types).toHaveLength(2);
      expect(store.entries.size).toBe(0);
    });
  }

  it("reports a pool missing from both listings as curve_pool_not_found", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", { pool: UNLISTED });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      code: "curve_pool_not_found",
      details: { pool: UNLISTED, retryable: false },
    });
  });
});

describe("get_curve_position", () => {
  it("reads LP, gauge stake, claimable CRV and each extra reward for the example pool", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_position", { pool: PYUSD_POOL, owner: OWNER });
    const content = result.structuredContent;
    expect(content.owner).toBe(OWNER);
    expect(content.pool).toMatchObject({ pool: PYUSD_POOL, gauge: PYUSD_GAUGE, pool_type: "stable_ng", lp_decimals: 18 });
    expect(content.reward_tokens.map((reward: Json) => reward.token)).toEqual([YB, CRV]);
    // The owner travels only in the wallet bundle, never to Curve's API.
    expect(requested.some((url) => url.toLowerCase().includes(OWNER.slice(2)))).toBe(false);
    const calls = await readBundle(result);
    expect(decoded(calls.get("lp_balance"), poolAbi)).toMatchObject({ to: PYUSD_POOL, functionName: "balanceOf", args: [OWNER] });
    expect(decoded(calls.get("gauge_balance"), gaugeAbi)).toMatchObject({ to: PYUSD_GAUGE, functionName: "balanceOf", args: [OWNER] });
    expect(decoded(calls.get("claimable_crv"), gaugeAbi)).toMatchObject({ to: PYUSD_GAUGE, functionName: "claimable_tokens", args: [OWNER] });
    expect(decoded(calls.get(`claimable_reward_${YB}`), gaugeAbi)).toMatchObject({ functionName: "claimable_reward", args: [OWNER, YB] });
    expect(decoded(calls.get(`claimable_reward_${CRV}`), gaugeAbi)).toMatchObject({ args: [OWNER, CRV] });
    expect(decoded(calls.get("reward_token_7"), gaugeAbi)).toMatchObject({ functionName: "reward_tokens", args: [7n] });
    expect(content.current_state_query.fields.claimable_crv).toContain("Minter.mint");
    // The gauge is confirmed by the pinned factory, not only by its own lp_token().
    expect(decoded(calls.get("factory_gauge"), factoryAbi)).toMatchObject({ to: STABLE_NG_FACTORY, functionName: "get_gauge", args: [PYUSD_POOL] });
    expect(content.current_state_query.checks).toEqual([
      { call_id: "factory_gauge", equals: PYUSD_GAUGE },
      { call_id: "gauge_lp_token", equals: PYUSD_POOL },
    ]);
    // Unstaked LP is reported on its own, with the stake call ready to pass.
    expect(content.unstaked_lp).toMatchObject({
      call_id: "lp_balance",
      next_step: { tool: "prepare_curve_gauge_stake", arguments: { chain_id: "1", pool: PYUSD_POOL, sender: OWNER, amount: "all" } },
    });
    expect(content.unstaked_lp.earns).toContain("no CRV");
    expect(content.current_state_query.instruction).toContain("unstaked_lp.next_step");
  });

  it("reads claimable amounts for caller-supplied reward tokens", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_position", { pool: PYUSD_POOL, owner: OWNER, reward_tokens: [UNLISTED, YB] });
    expect(result.structuredContent.reward_tokens).toEqual([
      { token: UNLISTED, symbol: null, decimals: null, call_id: `claimable_reward_${UNLISTED}` },
      { token: YB, symbol: "YB", decimals: 18, call_id: `claimable_reward_${YB}` },
    ]);
    const calls = await readBundle(result);
    expect(calls.has(`claimable_reward_${CRV}`)).toBe(false);
  });

  it("reads only the LP balance for a pool with no gauge", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_position", { pool: SMALL_POOL, owner: OWNER });
    const calls = await readBundle(result);
    expect([...calls.keys()]).toEqual(["lp_balance", "lp_total_supply", "factory_gauge"]);
    expect(result.structuredContent.current_state_query.checks).toEqual([
      { call_id: "factory_gauge", equals: "0x0000000000000000000000000000000000000000" },
    ]);
    expect(result.structuredContent.current_state_query.instruction).toContain("no gauge");
    expect(result.structuredContent.unstaked_lp).toMatchObject({ call_id: "lp_balance", next_step: null });
  });

  it("refuses an unsupported pool type", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_position", { pool: THREE_POOL, owner: OWNER });
    expect(result.structuredContent.error.code).toBe("unsupported_curve_pool_type");
  });
});

describe("Curve input and upstream errors", () => {
  for (const [name, args, argument] of [
    ["get_curve_pool", { pool: "0x1234" }, "pool"],
    ["get_curve_pool", { pool: `${PYUSD_POOL}00` }, "pool"],
    ["get_curve_position", { pool: PYUSD_POOL, owner: "owner.eth" }, "owner"],
    ["get_curve_pools", { token: "PYUSD" }, "token"],
    ["get_curve_pool", { chain_id: "8453", pool: PYUSD_POOL }, "Ethereum mainnet only"],
    ["get_curve_pools", { limit: 51 }, "limit"],
    ["get_curve_position", { pool: PYUSD_POOL, owner: OWNER, reward_tokens: Array(9).fill(YB) }, "reward_tokens"],
  ] as const) {
    it(`rejects malformed ${argument} for ${name} before any upstream call`, async () => {
      fetchSpy = curveApi();
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(argument);
      expect(requested).toEqual([]);
    });
  }

  it("rejects a missing pool argument", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("pool");
    expect(requested).toEqual([]);
  });

  for (const name of ["get_curve_pools", "get_curve_pool", "get_curve_position"]) {
    it(`reports a Curve API timeout from ${name} as retryable upstream_timeout`, async () => {
      fetchSpy = curveApi({
        big: () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
      });
      const result = await call(name, { pool: PYUSD_POOL, owner: OWNER });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toMatchObject({ code: "upstream_timeout", details: { retryable: true } });
      expect(store.entries.size).toBe(0);
    });
  }

  it("reports an HTTP failure as upstream_error with its status", async () => {
    fetchSpy = curveApi({ apys: () => new Response("busy", { status: 503 }) });
    const result = await call("get_curve_pools", {});
    expect(result.structuredContent.error).toMatchObject({
      code: "upstream_error",
      details: { status: 503, retryable: true },
    });
  });

  it("reports a non-JSON or reshaped body as invalid_upstream_response", async () => {
    fetchSpy = curveApi({ big: () => new Response("<html>502</html>", { status: 200 }) });
    const html = await call("get_curve_pool", { pool: PYUSD_POOL });
    expect(html.structuredContent.error.code).toBe("invalid_upstream_response");
    fetchSpy.mockRestore();
    fetchSpy = curveApi({ big: () => Response.json({ success: true, data: {} }) });
    const reshaped = await call("get_curve_pools", {});
    expect(reshaped.structuredContent.error.code).toBe("invalid_upstream_response");
  });

  it("drops one malformed listing entry instead of failing the search", async () => {
    fetchSpy = curveApi({
      big: () => Response.json({
        ...bigListing,
        data: { ...bigListing.data, poolData: [{ address: "nonsense" }, ...bigListing.data.poolData] },
      }),
    });
    const result = await call("get_curve_pools", {});
    expect(result.structuredContent.page.total).toBe(4);
  });
});

describe("Merkl incentives on Curve pools", () => {
  // The fixture's campaigns run from 2026-07-24 to 2027-07-25.
  beforeEach(() => setSystemTime(new Date("2026-12-04T12:00:00Z")));
  afterEach(() => setSystemTime());

  const ROOT = "5432355724925006027";
  const GAUGE_CHILD = "18023558534703152440";

  it("shows the PYUSD/crvUSD crvUSD campaigns on the pool read, counting the paying campaign once", async () => {
    fetchSpy = curveApi();
    const result = await call("get_curve_pool", { pool: PYUSD_POOL });
    const content = result.structuredContent;
    expect(requested.filter((url) => url.startsWith(MERKL_OPPORTUNITIES))).toEqual([`${MERKL_OPPORTUNITIES}0`]);
    expect(content.merkl_source).toMatchObject({ status: "ok" });
    const [root, child] = content.merkl.campaigns;
    expect(root).toEqual({
      campaign_id: "0xcadd8fc1759030eedf9fd3d21df2b566d9d0de1c1aa573197761716ac56d92bb",
      merkl_campaign_id: ROOT,
      opportunity: "https://app.merkl.xyz/opportunities/15756149298305157490",
      name: "Provide liquidity to Curve PYUSD-crvUSD",
      target: "lp_token",
      target_token: PYUSD_POOL,
      reward_token: { token: MERKL_CRVUSD, symbol: "crvUSD", decimals: 18 },
      apr_pct: 106.29641970557526,
      daily_rewards_usd: 124459.186610959,
      daily_rewards: "125185093780839910604800",
      distribution_type: "YIELD_BASIS_PID",
      starts_at: "2026-07-24T19:57:59.000Z",
      ends_at: "2027-07-24T19:57:59.000Z",
      ends_at_unix: 1816459079,
      stake_in_gauge_required: true,
      requirement: expect.stringContaining("prepare_curve_gauge_stake"),
      parent_merkl_campaign_id: null,
      counted_in_apr: false,
    });
    expect(child).toMatchObject({
      merkl_campaign_id: GAUGE_CHILD,
      target: "gauge",
      target_token: PYUSD_GAUGE,
      reward_token: { token: MERKL_CRVUSD, symbol: "crvUSD" },
      apr_pct: 105.12517964834234,
      daily_rewards: "114951872861934071054336",
      stake_in_gauge_required: true,
      parent_merkl_campaign_id: ROOT,
      counted_in_apr: true,
    });
    // The gauge child pays the same rewards the root funds, so only it is counted.
    expect(content.merkl.apr_pct).toBe(105.12517964834234);
    expect(content.total_apr_pct).toBeCloseTo(0.47 + 0.5780875206670896 + 105.12517964834234, 10);
    // The on-chain confirmation bundle is unchanged.
    expect(content.current_state_query.read_calls_reference.kind).toBe("artifact_reference");
  });

  it("lists campaigns in get_curve_pools and sorts and filters by total APR", async () => {
    fetchSpy = curveApi();
    const byTvl = (await call("get_curve_pools", { supported_only: true })).structuredContent;
    expect(byTvl.pools.map((pool: Json) => pool.pool)).toEqual([TWOCRYPTO_POOL, PYUSD_POOL]);
    expect(byTvl.pools[0].merkl).toEqual({ apr_pct: 0, campaigns: [] });
    expect(byTvl.pools[1].merkl.campaigns).toHaveLength(2);

    const byApr = (await call("get_curve_pools", { sort_by: "total_apr" })).structuredContent;
    expect(byApr.pools[0].pool).toBe(PYUSD_POOL);
    const totals = byApr.pools.map((pool: Json) => pool.total_apr_pct);
    expect(totals).toEqual([...totals].sort((a, b) => b - a));

    const filtered = (await call("get_curve_pools", { min_total_apr_pct: 50 })).structuredContent;
    expect(filtered.pools.map((pool: Json) => pool.pool)).toEqual([PYUSD_POOL]);
    expect(filtered.page.total).toBe(1);
  });

  it("rejects a malformed sort_by or negative min_total_apr_pct before any upstream call", async () => {
    fetchSpy = curveApi();
    for (const [args, argument] of [
      [{ sort_by: "apr" }, "sort_by"],
      [{ min_total_apr_pct: -1 }, "min_total_apr_pct"],
    ] as const) {
      const result = await call("get_curve_pools", args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(argument);
    }
    expect(requested).toEqual([]);
  });

  it("drops ended campaigns", async () => {
    setSystemTime(new Date("2027-08-01T00:00:00Z"));
    fetchSpy = curveApi();
    const content = (await call("get_curve_pool", { pool: PYUSD_POOL })).structuredContent;
    expect(content.merkl).toEqual({ apr_pct: 0, campaigns: [] });
  });

  for (const [label, merkl, code] of [
    ["an HTTP failure", () => new Response("busy", { status: 503 }), "upstream_error"],
    ["a timeout", () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }, "upstream_timeout"],
    ["a non-list body", () => Response.json({ error: "nope" }), "invalid_upstream_response"],
  ] as const) {
    it(`keeps Curve's figures and flags Merkl as unavailable on ${label}`, async () => {
      fetchSpy = curveApi({ merkl });
      const pools = await call("get_curve_pools", { sort_by: "total_apr" });
      expect(pools.isError).not.toBe(true);
      expect(pools.structuredContent.merkl_source).toMatchObject({ status: "unavailable", error: { code, retryable: true } });
      expect(pools.structuredContent.pools).toHaveLength(4);
      for (const pool of pools.structuredContent.pools) expect(pool.merkl).toBeNull();
      const pool = await call("get_curve_pool", { pool: PYUSD_POOL });
      expect(pool.isError).not.toBe(true);
      expect(pool.structuredContent.merkl).toBeNull();
      expect(pool.structuredContent.total_apr_pct).toBeCloseTo(0.47 + 0.5780875206670896, 10);
    });
  }

  it("drops a malformed campaign or opportunity without hiding the others", async () => {
    const [root, child, other] = merklOpportunities as Json[];
    fetchSpy = curveApi({
      merkl: (page) => Response.json(page > 0 ? [] : [
        { identifier: "nonsense" },
        { ...root, campaigns: [...root.campaigns, { id: "1", rewardToken: { symbol: "X" } }] },
        child,
        other,
      ]),
    });
    const content = (await call("get_curve_pool", { pool: PYUSD_POOL })).structuredContent;
    expect(content.merkl.campaigns.map((campaign: Json) => campaign.merkl_campaign_id)).toEqual([ROOT, GAUGE_CHILD]);
  });

  it("reads Merkl's next page when a page is full", async () => {
    const filler = Array.from({ length: 100 }, (_, index) => ({
      ...(merklOpportunities as Json[])[2],
      id: `filler-${index}`,
    }));
    fetchSpy = curveApi({ merkl: (page) => Response.json(page === 0 ? filler : page === 1 ? merklOpportunities : []) });
    const content = (await call("get_curve_pool", { pool: PYUSD_POOL })).structuredContent;
    expect(requested.filter((url) => url.startsWith(MERKL_OPPORTUNITIES))).toEqual([
      `${MERKL_OPPORTUNITIES}0`,
      `${MERKL_OPPORTUNITIES}1`,
    ]);
    expect(content.merkl.campaigns).toHaveLength(2);
  });

  it("does not ask Merkl for position reads", async () => {
    fetchSpy = curveApi();
    await call("get_curve_position", { pool: PYUSD_POOL, owner: OWNER });
    expect(requested.some((url) => url.startsWith(MERKL_OPPORTUNITIES))).toBe(false);
  });
});

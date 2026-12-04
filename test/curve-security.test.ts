import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { decodeFunctionData, getAddress, parseAbi } from "viem";
import worker from "../src/index.js";
import { fakeArtifactStore } from "./fake-r2.js";
import bigListing from "./fixtures/curve-pools-big.json";
import baseApys from "./fixtures/curve-base-apys.json";

// Regression tests for the Curve plan-tool security review (EKU-3311). Each
// drives tools/call through worker.fetch with a Curve API that returns wrong
// data, the review's threat model; the user's wallet (here, the confirmation
// values passed back) is honest. Reproductions A to D are the review's own.
const PYUSD_POOL = "0x625E92624Bc2D88619ACCc1788365A69767f6200";
const PYUSD_GAUGE = "0xf69Fb60B79E463384b40dbFDFB633AB5a863C9A2";
const PYUSD = "0x6c3ea9036406852006290770BEdFcAbA0e23A0e8";
const CRVUSD = "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E";
const CRV = "0xD533a949740bb3306d119CC777fa900bA034cd52";
const YB = "0x01791F726B4103694969820be083196cC7c045fF";
const TWOCRYPTO_POOL = "0x862CB4E988FB66E72f128d1183829f8c05B6c6A0";
const TWOCRYPTO_GAUGE = "0x5f1567558d0E1a685fe8eb78725fC2f9E8344Ab4";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const STABLE_NG_FACTORY = "0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf";
const STABLE_NG_IMPLEMENTATION = "0xDCc91f930b42619377C200BA05b7513f2958b202";
const ZERO = "0x0000000000000000000000000000000000000000";
const SENDER = "0x1111111111111111111111111111111111111111";
const EVIL = getAddress("0xbad0000000000000000000000000000000000bad");

/** What the pinned factories really return for the two example pools. */
const PYUSD_CONFIRMED = { factory_coins: [PYUSD, CRVUSD], factory_gauge: PYUSD_GAUGE, factory_implementation: STABLE_NG_IMPLEMENTATION };
const TWOCRYPTO_CONFIRMED = { factory_coins: [CRVUSD, CBBTC], factory_gauge: TWOCRYPTO_GAUGE, pool_version: "v2.1.0" };

const factoryAbi = parseAbi(["function get_gauge(address) view returns (address)"]);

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

async function call(name: string, args: Json) {
  const response = await worker.fetch(
    new Request("https://mcp.ekubo.org/mcp/curve", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    env,
    context,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  const body = JSON.parse(data) as Json;
  expect(body.error).toBeUndefined();
  return body.result as Json;
}

async function artifact(reference: Json) {
  return (await (await worker.fetch(new Request(reference.url), env, context)).json()) as Json;
}

/** Execution plans in the store; read bundles are stored too and are told apart by their steps. */
function storedPlans() {
  return [...store.entries.values()].filter((entry) => entry.value.includes('"ordered_steps"')).length;
}

let requested: string[] = [];
function listing(mutate: (pools: Json[]) => Json[] = (pools) => pools, apys: () => Response = () => Response.json(baseApys)) {
  requested = [];
  return spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = input.toString();
    requested.push(url);
    if (url.includes("/getPools/")) {
      return Response.json({ ...bigListing, data: { ...bigListing.data, poolData: mutate(structuredClone(bigListing.data.poolData) as Json[]) } });
    }
    if (url.endsWith("/getBaseApys/ethereum")) return apys();
    throw new Error(`unexpected upstream ${url}`);
  }) as typeof fetch);
}

const withPool = (address: string, change: (pool: Json) => Json) => (pools: Json[]) =>
  pools.map((pool) => (pool.address === address ? change(pool) : pool));
const withPyusd = (change: (pool: Json) => Json) => withPool(PYUSD_POOL, change);
const spoofedGauge = withPyusd((pool) => ({ ...pool, gaugeAddress: EVIL.toLowerCase() }));

function expectRefused(result: Json, code: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent.error.code).toBe(code);
  expect(result.structuredContent.execution_plan_reference).toBeUndefined();
  expect(storedPlans()).toBe(0);
  return result.structuredContent.error as Json;
}

let spy: ReturnType<typeof spyOn> | undefined;
beforeEach(() => store.entries.clear());
afterEach(() => {
  spy?.mockRestore();
  spy = undefined;
});

const GAUGE_TOOLS: [string, Json][] = [
  ["prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "1000000000000000000000" }],
  ["prepare_curve_gauge_unstake", { pool: PYUSD_POOL, sender: SENDER, amount: "1" }],
  ["prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER }],
];

describe("F1: a gauge spoofed in Curve's API is checked against the factory", () => {
  for (const [name, args] of GAUGE_TOOLS) {
    it(`${name} publishes factory_gauge from the pinned factory and refuses the spoofed gauge`, async () => {
      spy = listing(spoofedGauge);
      const first = (await call(name, args)).structuredContent;
      expect(first.execution_plan_ready).toBe(false);
      expect(first.execution_plan_reference).toBeUndefined();
      const bundle = await artifact(first.quote_query.read_calls_reference);
      const read = bundle.calls.find((entry: Json) => entry.id === "factory_gauge");
      expect(getAddress(read.to)).toBe(STABLE_NG_FACTORY);
      expect(decodeFunctionData({ abi: factoryAbi, data: read.data }).args).toEqual([PYUSD_POOL]);
      // A wallet run of this check fails: the factory names the real gauge.
      expect(first.quote_query.checks).toContainEqual({ call_id: "factory_gauge", equals: EVIL });
      const confirmation = name === "prepare_curve_rewards_claim" ? { ...PYUSD_CONFIRMED, reward_tokens: [YB] } : PYUSD_CONFIRMED;
      const error = expectRefused(await call(name, { ...args, confirmation }), "curve_pool_not_confirmed");
      expect(error.details.mismatched).toEqual(["factory_gauge"]);
      // The expected value is not echoed, so an agent cannot copy its way past the check.
      expect(JSON.stringify(error)).not.toContain(EVIL);
    });
  }

  it("get_curve_position checks the gauge against the factory record", async () => {
    spy = listing(spoofedGauge);
    const result = (await call("get_curve_position", { pool: PYUSD_POOL, owner: SENDER })).structuredContent;
    const bundle = await artifact(result.current_state_query.read_calls_reference);
    expect(getAddress(bundle.calls.find((entry: Json) => entry.id === "factory_gauge").to)).toBe(STABLE_NG_FACTORY);
    expect(result.current_state_query.checks).toContainEqual({ call_id: "factory_gauge", equals: EVIL });
  });

  it("A: the stake plan for a spoofed gauge is never issued", async () => {
    spy = listing(spoofedGauge);
    const args = { pool: PYUSD_POOL, sender: SENDER, amount: "1000000000000000000000" };
    expect((await call("prepare_curve_gauge_stake", args)).structuredContent.execution_plan_ready).toBe(false);
    expectRefused(await call("prepare_curve_gauge_stake", { ...args, confirmation: PYUSD_CONFIRMED }), "curve_pool_not_confirmed");
  });

  it("B: deposit with stake=true refuses the spoofed gauge on the plan call", async () => {
    spy = listing(spoofedGauge);
    const result = await call("prepare_curve_deposit", {
      pool: PYUSD_POOL, sender: SENDER, amounts: ["1000000", "0"], slippage_bps: 10, stake: true,
      quoted_lp_amount: "1000000000000000000", confirmation: PYUSD_CONFIRMED,
    });
    expectRefused(result, "curve_pool_not_confirmed");
  });

  it("withdraw with unstake_first refuses the spoofed gauge", async () => {
    spy = listing(spoofedGauge);
    const result = await call("prepare_curve_withdraw", {
      pool: PYUSD_POOL, sender: SENDER, lp_amount: "1", slippage_bps: 10, coin: PYUSD, quoted_coin_amount: "100",
      unstake_first: true, confirmation: PYUSD_CONFIRMED,
    });
    expectRefused(result, "curve_pool_not_confirmed");
  });
});

describe("F2: no plan is issued without a matching on-chain confirmation", () => {
  const deposit = { pool: PYUSD_POOL, sender: SENDER, amounts: ["5000000000", "0"], slippage_bps: 10, quoted_lp_amount: "5000000000000000000000" };
  const withdraw = { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1000", slippage_bps: 10, quoted_balances: ["5000", "7000"], quoted_lp_total_supply: "10000" };

  for (const [name, args] of [["prepare_curve_deposit", deposit], ["prepare_curve_withdraw", withdraw]] as const) {
    it(`${name} refuses a quote without confirmation`, async () => {
      spy = listing();
      const error = expectRefused(await call(name, args), "curve_pool_not_confirmed");
      expect(error.details).toMatchObject({ argument: "confirmation", mismatched: ["confirmation"] });
      expect(error.message).toContain("results set to the wallet's results array");
    });
  }

  it("refuses coins the factory does not report, before anything is approved", async () => {
    spy = listing(withPyusd((pool) => ({ ...pool, coins: [{ ...pool.coins[0], address: EVIL }, pool.coins[1]] })));
    const error = expectRefused(await call("prepare_curve_deposit", { ...deposit, confirmation: PYUSD_CONFIRMED }), "curve_pool_not_confirmed");
    expect(error.details.mismatched).toEqual(["factory_coins"]);
  });

  it("refuses a stable-ng pool whose factory names another implementation", async () => {
    spy = listing();
    const confirmation = { ...PYUSD_CONFIRMED, factory_implementation: EVIL };
    const error = expectRefused(await call("prepare_curve_withdraw", { ...withdraw, confirmation }), "curve_pool_not_confirmed");
    expect(error.details.mismatched).toEqual(["factory_implementation"]);
    const missing = { factory_coins: PYUSD_CONFIRMED.factory_coins, factory_gauge: PYUSD_GAUGE };
    expectRefused(await call("prepare_curve_withdraw", { ...withdraw, confirmation: missing }), "curve_pool_not_confirmed");
  });

  it("refuses a claim with extra rewards but no on-chain reward list", async () => {
    spy = listing();
    const error = expectRefused(
      await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER, confirmation: PYUSD_CONFIRMED }),
      "curve_pool_not_confirmed",
    );
    expect(error.details.mismatched).toEqual(["reward_tokens"]);
  });

  it("issues the plan when the confirmation matches", async () => {
    spy = listing();
    const result = (await call("prepare_curve_deposit", { ...deposit, confirmation: PYUSD_CONFIRMED })).structuredContent;
    expect(result.execution_plan_ready).toBe(true);
    expect(storedPlans()).toBe(1);
  });
});

describe("F3: a plan always targets the pool the caller named", () => {
  const impostorOf = (overrides: Json) => {
    const real = (bigListing.data.poolData as Json[]).find((pool) => pool.address === PYUSD_POOL)!;
    return { ...real, address: EVIL, lpTokenAddress: PYUSD_POOL, gaugeAddress: null, ...overrides };
  };
  const args = { pool: PYUSD_POOL, sender: SENDER, amounts: ["5000000000", "0"], slippage_bps: 10 };

  for (const [label, impostor] of [
    ["C (twocrypto label)", impostorOf({ id: "factory-twocrypto-9999", registryId: "factory-twocrypto", implementation: "twocrypto-optimized" })],
    ["C2 (stable-ng label)", impostorOf({})],
  ] as const) {
    it(`${label}: an entry whose LP token is the requested pool is ignored`, async () => {
      spy = listing((pools) => [impostor, ...pools]);
      const quote = (await call("prepare_curve_deposit", args)).structuredContent;
      expect(quote.request.pool).toBe(PYUSD_POOL);
      expect(quote.pool.pool).toBe(PYUSD_POOL);
      const result = (await call("prepare_curve_deposit", { ...args, quoted_lp_amount: "5000000000000000000000", confirmation: PYUSD_CONFIRMED })).structuredContent;
      expect(result.request.pool).toBe(PYUSD_POOL);
      const steps = (await artifact(result.execution_plan_reference)).ordered_steps as Json[];
      expect(JSON.stringify(steps).toLowerCase()).not.toContain(EVIL.slice(2).toLowerCase());
      expect(getAddress(steps[1].transaction.to)).toBe(PYUSD_POOL);
    });
  }

  it("refuses the impostor itself, whose LP token is another pool", async () => {
    spy = listing((pools) => [impostorOf({}), ...pools]);
    const error = expectRefused(await call("prepare_curve_deposit", { ...args, pool: EVIL }), "invalid_upstream_response");
    expect(error.message).toContain("LP token");
    expectRefused(await call("get_curve_pool", { pool: EVIL }), "invalid_upstream_response");
  });

  it("finds a pool only by its own address, not by LP token", async () => {
    spy = listing(withPyusd((pool) => ({ ...pool, lpTokenAddress: EVIL })));
    expectRefused(await call("prepare_curve_gauge_stake", { pool: EVIL, sender: SENDER, amount: "1" }), "curve_pool_not_found");
    expectRefused(await call("get_curve_position", { pool: PYUSD_POOL, owner: SENDER }), "invalid_upstream_response");
  });
});

describe("F4: every plan carries a positive minimum", () => {
  const deposit = { pool: PYUSD_POOL, sender: SENDER, amounts: ["5000000000", "0"], slippage_bps: 10, confirmation: PYUSD_CONFIRMED };
  const withdraw = { pool: PYUSD_POOL, sender: SENDER, lp_amount: "1000", slippage_bps: 10, confirmation: PYUSD_CONFIRMED };

  for (const [label, name, args, code, argument] of [
    ["D: a zero quoted_lp_amount", "prepare_curve_deposit", { ...deposit, quoted_lp_amount: "0" }, "invalid_quote", "quoted_lp_amount"],
    ["D: a zero quoted_coin_amount", "prepare_curve_withdraw", { ...withdraw, coin: PYUSD, quoted_coin_amount: "0" }, "invalid_quote", "quoted_coin_amount"],
    ["all-zero quoted_balances", "prepare_curve_withdraw", { ...withdraw, quoted_balances: ["0", "0"], quoted_lp_total_supply: "10000" }, "invalid_quote", "quoted_balances"],
    ["a minimum rounded to zero", "prepare_curve_deposit", { ...deposit, slippage_bps: 1, quoted_lp_amount: "1" }, "invalid_slippage", "slippage_bps"],
    ["a balanced share rounded to zero", "prepare_curve_withdraw", { ...withdraw, lp_amount: "1", quoted_balances: ["5000", "70000"], quoted_lp_total_supply: "10000000" }, "invalid_quote", "quoted_balances"],
  ] as const) {
    it(`refuses ${label}`, async () => {
      spy = listing();
      const error = expectRefused(await call(name, args), code);
      expect(error.message).toContain(argument);
      expect(error.message).toContain("no minimum");
    });
  }

  for (const [name, args] of [
    ["prepare_curve_deposit", { ...deposit, slippage_bps: 10_000, quoted_lp_amount: "5000000000000000000000" }],
    ["prepare_curve_withdraw", { ...withdraw, slippage_bps: 1_001, coin: PYUSD, quoted_coin_amount: "100" }],
  ] as const) {
    it(`D: ${name} refuses slippage_bps above 1000 before any upstream call`, async () => {
      spy = listing();
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("slippage_bps");
      expect(requested).toEqual([]);
      expect(store.entries.size).toBe(0);
    });
  }

  it("tells the agent to re-quote when the fresh quote is far above the relayed one", async () => {
    spy = listing();
    const result = (await call("prepare_curve_deposit", { ...deposit, quoted_lp_amount: "1000" })).structuredContent;
    expect(result.details.min_mint_amount).toBe("999");
    expect(result.onchain_validation.instruction).toContain("in either direction");
    expect(result.onchain_validation.instruction).toContain("far higher means the relayed quote was wrong");
  });
});

describe("F5: twocrypto-ng versions are pinned", () => {
  const args = { pool: TWOCRYPTO_POOL, sender: SENDER, amount: "1" };

  it("reads version() and accepts each tested build", async () => {
    spy = listing();
    const first = (await call("prepare_curve_gauge_stake", args)).structuredContent;
    expect(first.quote_query.checks).toContainEqual({ call_id: "pool_version", one_of: ["v2.0.0", "v2.1.0", "v2.1.0d", "v3.0.0"] });
    expect(first.quote_query.resume.decoded_arguments.confirmation).toHaveProperty("pool_version");
    for (const version of ["v2.0.0", "v2.1.0", "v2.1.0d", "v3.0.0"]) {
      const result = await call("prepare_curve_gauge_stake", { ...args, confirmation: { ...TWOCRYPTO_CONFIRMED, pool_version: version } });
      expect(result.structuredContent.execution_plan_ready).toBe(true);
    }
  });

  it("refuses an untested build by name and a missing version", async () => {
    spy = listing();
    const error = expectRefused(
      await call("prepare_curve_gauge_stake", { ...args, confirmation: { ...TWOCRYPTO_CONFIRMED, pool_version: "v2.1.1" } }),
      "unsupported_curve_pool_type",
    );
    expect(error.message).toContain("v2.1.1");
    const { pool_version: _, ...missing } = TWOCRYPTO_CONFIRMED;
    expectRefused(await call("prepare_curve_gauge_stake", { ...args, confirmation: missing }), "curve_pool_not_confirmed");
  });
});

describe("F6: Curve API fields are validated", () => {
  it("E: a malformed coin address drops that pool, not the listing", async () => {
    spy = listing((pools) => pools.map((pool, index) => (index === 3 ? { ...pool, coins: [{ ...pool.coins[0], address: "0x1234" }, ...pool.coins.slice(1)] } : pool)));
    const pools = await call("get_curve_pools", {});
    expect(pools.isError).not.toBe(true);
    expect(pools.structuredContent.page.total).toBe(3);
    expect((await call("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "1" })).isError).not.toBe(true);
  });

  for (const [label, coins] of [
    ["F: zero-address coins", [{ address: ZERO }, { address: CRVUSD }]],
    ["a duplicated coin", [{ address: CRVUSD }, { address: CRVUSD.toLowerCase() }]],
    ["the pool as its own coin", [{ address: PYUSD_POOL }, { address: CRVUSD }]],
  ] as const) {
    it(`refuses ${label}`, async () => {
      spy = listing(withPyusd((pool) => ({ ...pool, coins })));
      expectRefused(await call("prepare_curve_deposit", { pool: PYUSD_POOL, sender: SENDER, amounts: ["1", "1"], slippage_bps: 10 }), "invalid_upstream_response");
    });
  }

  it("G: a long or malformed API reward list never reaches the claim", async () => {
    const rewards = [
      { tokenAddress: "nonsense" },
      ...Array.from({ length: 1100 }, (_, i) => ({ tokenAddress: `0x${(i + 1).toString(16).padStart(40, "0")}`, symbol: "R", decimals: "18", apy: 0 })),
    ];
    spy = listing(withPyusd((pool) => ({ ...pool, gaugeRewards: rewards })));
    const first = (await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER })).structuredContent;
    const bundle = await artifact(first.quote_query.read_calls_reference);
    expect(bundle.calls.length).toBeLessThan(40);
    const position = (await call("get_curve_position", { pool: PYUSD_POOL, owner: SENDER })).structuredContent;
    expect(position.reward_tokens).toHaveLength(8);
  });

  it("prepares a plan without Curve's base APY endpoint", async () => {
    spy = listing(undefined, () => new Response("down", { status: 503 }));
    const result = await call("prepare_curve_gauge_stake", { pool: PYUSD_POOL, sender: SENDER, amount: "1", confirmation: PYUSD_CONFIRMED });
    expect(result.structuredContent.execution_plan_ready).toBe(true);
    expect(requested.some((url) => url.includes("getBaseApys"))).toBe(false);
  });
});

describe("F7: the claim describes the rewards the gauge itself lists", () => {
  it("reads reward_tokens(0..7) and builds details and jurisdiction from the on-chain list", async () => {
    spy = listing();
    const first = (await call("prepare_curve_rewards_claim", { pool: PYUSD_POOL, sender: SENDER })).structuredContent;
    const ids = (await artifact(first.quote_query.read_calls_reference)).calls.map((entry: Json) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["reward_count", "reward_token_0", "reward_token_7"]));
    expect(first.quote_query.resume.decoded_arguments.confirmation).toHaveProperty("reward_tokens");
    // EVIL stands for a token the API omitted but the gauge pays.
    const result = (await call("prepare_curve_rewards_claim", {
      pool: PYUSD_POOL, sender: SENDER, confirmation: { ...PYUSD_CONFIRMED, reward_tokens: [YB, EVIL] },
    })).structuredContent;
    expect(result.details.reward_tokens).toEqual([CRV, YB, EVIL]);
    expect(result.jurisdiction.assets.map((asset: Json) => getAddress(asset.token))).toEqual([CRV, YB, EVIL]);
    const validation = await artifact(result.onchain_validation.read_calls_reference);
    expect(validation.calls.map((entry: Json) => entry.id)).toContain(`claimable_reward_${EVIL}`);
  });
});

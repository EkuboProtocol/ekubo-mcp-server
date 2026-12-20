import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { decodeFunctionData, encodeFunctionData, erc20Abi, keccak256, parseAbi, stringToHex } from "viem";
import { encodeRoutes, YUL_ROUTER_ABI, YUL_ROUTER_ADDRESS } from "../src/yul-router.js";
import { LIMIT_ORDER_BOOK, LIMIT_ORDER_LENS, LIMIT_ORDER_MANAGER, LIMIT_ORDER_MANAGER_ABI } from "../src/limit-order-common.js";
import worker from "../src/index.js";
import { derivePoolId } from "../src/pools.js";
import { ARTIFACT_TTL_SECONDS } from "../src/artifact-store.js";
import { PROTOCOLS, protocolMcpPath } from "../src/protocols.js";
import { fakeArtifactStore } from "./fake-r2.js";
import zeroXIndicative from "./fixtures/zero-x-indicative-price.json";
import { createHash } from "node:crypto";

const store = fakeArtifactStore();
const env = {
  ARTIFACT_STORE: store,
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "zero-x-secret-for-redaction-test",
  ACROSS_API_KEY: "across-secret-for-redaction-test",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
  ALLOWED_ORIGINS: "https://client.test",
};
const context = {} as ExecutionContext;

const OWNER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x2222222222222222222222222222222222222222";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NATIVE = "0x0000000000000000000000000000000000000000";
const UINT256_MAX =
  "115792089237316195423570985008687907853269984665640564039457584007913129639935";

type Json = Record<string, any>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Json;
  outputSchema?: Json;
  annotations?: Json;
};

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
  const text = await response.text();
  const data = text.startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return { status: response.status, body: JSON.parse(data) as Json };
}

async function listTools(path: string): Promise<Tool[]> {
  return (await rpc(path, "tools/list")).body.result.tools;
}

async function callTool(path: string, name: string, args: Json) {
  const { body } = await rpc(path, "tools/call", { name, arguments: args });
  expect(body.error).toBeUndefined();
  return body.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Json;
  };
}

async function fetchArtifact(url: string) {
  return worker.fetch(new Request(url), env, context);
}

async function artifact(ref: Json, type: "read_calls" | "execution_plan") {
  expect(ref).toMatchObject({ kind: "artifact_reference", artifact_type: type, integrity: { algorithm: "keccak256" } });
  const response = await fetchArtifact(ref.url);
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(new TextEncoder().encode(body).length).toBe(ref.bytes);
  expect(keccak256(stringToHex(body))).toBe(ref.integrity.value);
  return JSON.parse(body);
}

describe("factual guidance contracts", () => {
  it("allows alternate routing and optional checks without weakening handoff", async () => {
    const initialized = await rpc("/mcp", "initialize", {
      protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "guidance-test", version: "1" },
    });
    const instructions = initialized.body.result.instructions as string;
    expect(instructions).toContain("does not require exclusive routing");
    expect(instructions).toContain("Pass each envelope unchanged");
    expect(instructions).toContain("execution_hold=true");
    const tools = await listTools("/mcp");
    const tool = (name: string) => tools.find((entry) => entry.name === name)!;
    expect(tool("list_tokens").description).toContain("not a choice on the user's behalf");
    expect(tools.some((entry) => entry.name === "get_stonx_allocation_recommendation")).toBe(false);
    expect(tool("get_quotes_with_plans").inputSchema.properties.slippage_bps.description).toContain("no server default");
    for (const [uri, phrases] of [
      ["ekubo://docs/agent-workflow", ["Re-quoting is supported", "checks are optional", "Re-simulation is supported", "not a server default"]],
      ["ekubo://docs/execution-plan", ["Reconcile uncertain broadcasts", "new simulation", "integrity"]],
    ] as const) {
      const result = await rpc("/mcp", "resources/read", { uri });
      const text = result.body.result.contents.map((entry: Json) => entry.text).join("\n");
      for (const phrase of phrases) expect(text).toContain(phrase);
    }
    const deployment = await callTool("/mcp", "decode_pool_config", {
      config: "0x" + "0".repeat(64),
    });
    expect(deployment.isError).not.toBe(true);
  });
});

describe("MEVCapture v2.1 retirement", () => {
  const core = "0x00000000000014aA86C5d3c41765bb24e11bd701";
  const extension = "0x51f831c23fa4051862881Ef8EfC0c3C37905Ce49";
  const pool = derivePoolId({
    token0: NATIVE, token1: USDC_BASE, extension, fee: "1", tickSpacing: 1,
  });
  const base = { chain_id: "1", sender: OWNER, core_address: core };
  const deposit = {
    ...base, pool_key: pool.pool_key, pool_initialized: false,
    initial_tick: 0, mode: "mint_new", tick_lower: -10, tick_upper: 10,
    max_amount0: "1", max_amount1: "1", slippage_bps: 10,
  };

  it("discovers retirement and rejects exact-key initialization and both deposit modes before upstream calls", async () => {
    const tools = await listTools("/mcp?protocols=ekubo+ekubo-advanced");
    for (const name of ["prepare_pool_initialization", "prepare_lp_position_deposit"]) {
      expect(tools.find((tool) => tool.name === name)?.description.toLowerCase()).toContain("retired ethereum mevcapture v2.1");
    }
    const upstream = mockUpstream(() => { throw new Error("unexpected upstream call"); });
    for (const [name, args] of [
      ["prepare_pool_initialization", { ...base, pool_key: pool.pool_key, initial_tick: 0 }],
      ["prepare_lp_position_deposit", deposit],
      ["prepare_lp_position_deposit", { ...deposit, mode: "add_liquidity", token_id: "1", pool_initialized: true }],
    ] as const) {
      const result = await callTool("/mcp?protocols=ekubo+ekubo-advanced", name, args);
      expect(result.isError).toBe(true);
      expect(googleTextResult(result).error.code).toBe("retired_extension");
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects an indexed retired pool without generating a plan", async () => {
    mockUpstream(() => Response.json({
      pool_id: pool.pool_id,
      pool_key: { token0: NATIVE, token1: USDC_BASE, extension, fee: "0x1", tick_spacing: "0x1", stableswap_params: null },
      state: { sqrt_ratio: "340282366920938463463374607431768211456", tick: 0, liquidity: "1000" },
    }));
    const { pool_key: _key, ...args } = deposit;
    const result = await callTool("/mcp/ekubo", "prepare_lp_position_deposit", {
      ...args, pool_id: pool.pool_id, pool_initialized: true,
    });
    expect(result.isError).toBe(true);
    expect(googleTextResult(result).error.code).toBe("retired_extension");
  });

  it("excludes retirement from deposit candidates without hiding ordinary or v1 pools", async () => {
    const extensions = [extension, NATIVE, "0x553a2efc570c9e104942cec6ac1c18118e54c091"];
    mockUpstream((url) => {
      if (url.includes("/tokens/batch")) return Response.json([]);
      return Response.json({ topPools: extensions.map((ext) => ({
        pool_id: derivePoolId({ token0: NATIVE, token1: USDC_BASE, extension: ext, fee: "1", tickSpacing: 1 }).pool_id_decimal,
        core_address: BigInt(core).toString(), extension: BigInt(ext).toString(),
        fee: "1", tick_spacing: 1, stableswap_params: null, tvl0_total: "1", tvl1_total: "1",
      })) });
    });
    const result = await callTool("/mcp/ekubo", "get_position_pool_candidates", {
      chain_id: "1", token_a: NATIVE, token_b: USDC_BASE,
    });
    expect(result.isError).toBeUndefined();
    expect(googleTextResult(result).candidate_count).toBe(2);
  });

  it("keeps ordinary and v1 initialization handoffs available", async () => {
    for (const active of [NATIVE, "0x553a2efc570c9e104942cec6ac1c18118e54c091"]) {
      const key = derivePoolId({ token0: NATIVE, token1: USDC_BASE, extension: active, fee: "1", tickSpacing: 1 }).pool_key;
      const result = await callTool("/mcp?protocols=ekubo+ekubo-advanced", "prepare_pool_initialization", { ...base, pool_key: key, initial_tick: 0 });
      expect(result.isError).toBeUndefined();
      const plan = googleTextResult(result);
      expect(plan.execution_plan_reference.kind).toBe("artifact_reference");
      expect((await fetchArtifact(plan.execution_plan_reference.url)).status).toBe(200);
    }
  });
});

// Google's current client ignores structuredContent. Consume only TextContent,
// while retaining a parity check for clients that use the structured channel.
function googleTextResult(result: Awaited<ReturnType<typeof callTool>>): Json {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]!.type).toBe("text");
  const value = JSON.parse(result.content[0]!.text) as Json;
  expect(result.structuredContent).toEqual(value);
  return value;
}

function mockUpstream(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => handler(input.toString(), init)) as typeof fetch);
}

function walkProperties(
  schema: Json | undefined,
  visit: (name: string, property: Json) => void,
) {
  if (schema === undefined || typeof schema !== "object") return;
  for (const [name, property] of Object.entries<Json>(schema.properties ?? {})) {
    visit(name, property);
    walkProperties(property, visit);
    walkProperties(property.items, visit);
    for (const branch of property.items?.oneOf ?? property.items?.anyOf ?? []) {
      walkProperties(branch, visit);
    }
  }
}

afterEach(() => {
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe("Google Connected Apps wire contract", () => {
  it("negotiates the supported protocol without authentication or browser headers", async () => {
    const response = await rpc("/mcp/ekubo", "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "google-contract-fixture", version: "1" },
    });
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect(response.body.result.protocolVersion).toBe("2025-11-25");
    expect(response.body.result.instructions).toContain("Handoff: preparation tools");
  });

  it("pins registration-relevant tools and instructions for each Ekubo facet", async () => {
    const snapshots: Record<string, { count: number; sha256: string }> = {};
    for (const path of ["/mcp/ekubo", "/mcp/ekubo-advanced"]) {
      const initialized = await rpc(path, "initialize", {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "google-contract-fixture", version: "1" },
      });
      const tools = await listTools(path);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.description.length).toBeGreaterThan(0);
      }
      const payload = { instructions: initialized.body.result.instructions, tools };
      snapshots[path] = { count: tools.length,
        sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
    }
    expect(snapshots).toMatchSnapshot();
  });

  it("does not require an optional GET notification stream", async () => {
    const response = await worker.fetch(new Request("https://mcp.ekubo.org/mcp/ekubo"), env, context);
    expect(response.status).toBe(405);
  });

  it("makes SDK input-error recovery available without structuredContent", async () => {
    const result = await callTool("/mcp/ekubo", "get_token", { address: NATIVE });
    expect(result.isError).toBe(true);
    // SDK schema-validation errors are plain text, which Google's recoverable
    // error guidance permits. Do not require a structured channel to read them.
    expect(result.content[0]!.type).toBe("text");
    expect(result.content[0]!.text).toContain("chain_id");
    expect(result.content[0]!.text).toMatch(/required|undefined/i);
  });
});

describe("pool config decoding through MCP", () => {
  const path = "/mcp/ekubo-advanced";
  const regressionConfig = "0x000000000000000000000000000000000000000000000000000000008000003c";
  const extension = "0xD18685a514E59b06d59824e16Db07e73345d9953";
  const cases = [
    { type_config: "0x8000003c", pool_type: "concentrated", discriminator_bit_set: true,
      tick_spacing: 60, stableswap_params: null },
    { type_config: "0x0affffff", pool_type: "stableswap", discriminator_bit_set: false,
      tick_spacing: null, stableswap_params: { center_tick: -16, amplification: 10 } },
    { type_config: "0x00000000", pool_type: "full_range", discriminator_bit_set: false,
      tick_spacing: null, stableswap_params: { center_tick: 0, amplification: 0 } },
  ];

  for (const endpoint of ["/mcp", path, "/mcp?protocols=ekubo+ekubo-advanced"]) {
    it(`discovers and calls the established decoded_config envelope at ${endpoint}`, async () => {
      const fetcher = mockUpstream(() => { throw new Error("decoder must stay local"); });
      const tools = await listTools(endpoint);
      const decode = tools.find((tool) => tool.name === "decode_pool_config")!;
      const derive = tools.find((tool) => tool.name === "derive_pool_id")!;
      expect(decode.annotations?.readOnlyHint).toBe(true);
      expect(decode.description).toContain("uint64 Q64 fee");
      expect(decode.inputSchema.required).toEqual(["config"]);
      expect(decode.inputSchema.properties.config.description).toBe("bytes32 hex");
      expect(decode.outputSchema?.properties.decoded_config).toEqual(
        derive.outputSchema?.properties.decoded_config,
      );
      expect(decode.outputSchema?.properties.decoded_config.properties.fee.type).toBe("string");
      expect(decode.outputSchema?.properties.decoded_config.properties.pool_type.enum).toEqual(
        ["concentrated", "stableswap", "full_range"],
      );
      const result = await callTool(endpoint, decode.name, { config: regressionConfig });
      expect(result.isError).toBeUndefined();
      expect(googleTextResult(result)).toMatchObject({ decoded_config: {
        config: regressionConfig, extension: NATIVE, fee: "0", fee_hex: "0x0000000000000000",
        ...cases[0],
      } });
      expect(fetcher).not.toHaveBeenCalled();
    });
  }

  for (const pool of cases) {
    for (const fee of ["0", "9007199254740991", "9007199254740992", "9007199254740993", "18446744073709551615"]) {
      it(`returns schema-valid ${pool.pool_type} with exact Q64 fee ${fee}`, async () => {
        const fetcher = mockUpstream(() => { throw new Error("decoder must stay local"); });
        const feeHex = BigInt(fee).toString(16).padStart(16, "0");
        const config = `${extension.toLowerCase()}${feeHex}${pool.type_config.slice(2)}`;
        const result = await callTool(path, "decode_pool_config", { config });
        expect(result.isError).toBeUndefined();
        const decoded = googleTextResult(result).decoded_config;
        expect(decoded).toEqual({ config, extension, fee, fee_hex: `0x${feeHex}`, ...pool,
          exact_integer_note: expect.stringContaining("never a JSON number") });
        expect(fetcher).not.toHaveBeenCalled();
      });
    }

    it(`preserves derive_pool_id decoded_config for ${pool.pool_type}`, async () => {
      const fetcher = mockUpstream(() => { throw new Error("pool key tools must stay local"); });
      const config = `${extension.toLowerCase()}ffffffffffffffff${pool.type_config.slice(2)}`;
      const poolKey = { token0: NATIVE, token1: OWNER, config };
      const derived = await callTool(path, "derive_pool_id", { pool_key: poolKey });
      expect(derived.isError).toBeUndefined();
      const value = googleTextResult(derived);
      expect(value.pool_key).toEqual(poolKey);
      expect(value.pool_id_decimal).toBe(BigInt(value.pool_id).toString());
      expect(value.decoded_config).toMatchObject({ ...pool, fee: "18446744073709551615" });
      const decoded = await callTool(path, "decode_pool_config", { config: value.pool_key.config });
      expect(decoded.isError).toBeUndefined();
      expect(googleTextResult(decoded)).toEqual({ decoded_config: value.decoded_config });
      expect(fetcher).not.toHaveBeenCalled();
    });
  }

  for (const args of [
    {}, { config: null }, { config: 1 }, { config: [] }, { config: {} },
    { config: "" }, { config: "0x" }, { config: `0x${"00".repeat(31)}` },
    { config: `0x${"00".repeat(33)}` }, { config: "00".repeat(32) },
    { config: `0x${"gg".repeat(32)}` },
  ]) {
    it(`rejects invalid config before upstream and allows a corrected call: ${JSON.stringify(args)}`, async () => {
      const fetcher = mockUpstream(() => { throw new Error("decoder must stay local"); });
      const result = await callTool(path, "decode_pool_config", args);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0]!.text).toContain("config");
      expect(result.content[0]!.text).toMatch(/expected string|must be exactly 32 bytes/i);
      expect(result.content[0]!.text).not.toContain("Output validation error");
      const retry = await callTool(path, "decode_pool_config", { config: regressionConfig });
      expect(retry.isError).toBeUndefined();
      expect(googleTextResult(retry).decoded_config.config).toBe(regressionConfig);
      expect(fetcher).not.toHaveBeenCalled();
    });
  }
});

describe("absolute swap protection through MCP", () => {
  const USDG = "0xe343167631d89b6ffc58b88d6b7fb0228795491d";
  const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const output = 168620010171n;
  const amount = "168413941673";
  const args = { chain_id: "1", token_in: USDG, token_out: USDT,
    quote_type: "exact_input", amount, sender: OWNER };
  const poolKey = { token0: USDT, token1: USDG, config: `0x${"00".repeat(32)}` } as const;
  // Synthetic offline provider fixture using 0x's public ABI, not a live route.
  const settlerAbi = parseAbi(["function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable"]);
  const holderAbi = parseAbi(["function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)"]);
  const holder = "0x0000000000001fF3684f28c67538d4D072C22734";

  function providerBytes(minimum: bigint) {
    const inner = encodeFunctionData({ abi: settlerAbi, functionName: "execute", args: [
      { recipient: OWNER, buyToken: USDT, minAmountOut: minimum }, [], `0x${"00".repeat(32)}`,
    ] });
    return encodeFunctionData({ abi: holderAbi, functionName: "exec", args: [OWNER, USDG, BigInt(amount), OWNER, inner] });
  }

  function upstream(options: { extraLoss?: bigint; noMinimum?: boolean; zeroLoss?: boolean; amountOut?: bigint; minimum?: unknown; finalOutput?: bigint } = {}) {
    const output = options.amountOut ?? 168620010171n;
    return mockUpstream((input) => {
      const url = new URL(input);
      if (url.hostname === "quoter.test") return Response.json({
        block_number: 26289373, block_hash: "0x01", total_calculated: output.toString(),
        estimated_gas_cost: 25000, price_impact: 0,
        splits: [{ amount_specified: amount, amount_calculated: output.toString(), route: [{ swap: {
          type: "core", pool_key: poolKey, sqrt_ratio_limit: "0x000000000000000000000000", skip_ahead: 0,
        } }] }],
      });
      const finalOutput = url.searchParams.has("slippagePpm") ? (options.finalOutput ?? output) : output;
      const ppm = BigInt(url.searchParams.get("slippagePpm") ?? "0");
      const loss = options.zeroLoss ? 0n : finalOutput * ppm / 1_000_000n + (options.extraLoss ?? 0n);
      return Response.json({ liquidityAvailable: true, sellAmount: amount, buyAmount: finalOutput.toString(),
        ...(options.noMinimum ? {} : { minBuyAmount: options.minimum ?? (finalOutput - loss).toString() }),
        issues: { allowance: null },
        transaction: { to: holder, data: providerBytes(finalOutput - loss), value: "0", gas: "25000" },
      });
    });
  }

  async function quote(protection: Json) {
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", { ...args, ...protection });
    expect(result.isError).toBeUndefined();
    return googleTextResult(result);
  }

  it("discovers the absolute base-unit alternative and limitations", async () => {
    const tool = (await listTools("/mcp/ekubo")).find((t) => t.name === "get_quotes_with_plans")!;
    expect(tool.inputSchema.properties.max_output_loss.type).toBe("string");
    expect(tool.inputSchema.properties.max_output_loss.description).toMatch(/base units/);
    expect(tool.inputSchema.properties.max_output_loss.description).toContain("ppm");
    expect(tool.description).toContain("max_output_loss");
  });

  it("publishes user-revision recovery through initialize, tools/list and resources/read", async () => {
    const init = (await rpc("/mcp/ekubo", "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "slippage", version: "1" },
    })).body.result;
    expect(init.instructions).toContain("initial/revised numeric bounds");
    expect(init.instructions).toContain("No autonomous widening");
    const tool = (await listTools("/mcp/ekubo")).find((t) => t.name === "get_quotes_with_plans")!;
    expect(tool.description).toContain("reasonable finite bound, not unlimited slippage");
    expect(tool.description).toContain("new simulation/authorization");
    expect(tool.inputSchema.properties.slippage_bps.description).toContain("initial/revised");
    expect(tool.inputSchema.properties.max_output_loss.description).toContain("initial/revised");
    const resource = (await rpc("/mcp/ekubo", "resources/read", { uri: "ekubo://docs/execution-plan" })).body.result;
    const text = resource.contents[0].text;
    expect(text).toContain("Never widen autonomously");
    expect(text).toContain("explicit user-authorized numeric change exactly");
    expect(text).toContain("never edit a prepared plan or reuse old simulations/authorization");
    expect(text).toContain("Reconcile uncertain broadcasts");
    expect(text).toContain("Price impact is not execution slippage");
  });

  for (const scenario of [
    { name: "initial numeric bps", before: { slippage_bps: 30 }, after: { slippage_bps: 30 } },
    { name: "failure without new bps instruction", before: { slippage_bps: 1 }, after: { slippage_bps: 1 } },
    { name: "explicit numeric bps increase", before: { slippage_bps: 1 }, after: { slippage_bps: 30 } },
    { name: "delegated finite bps increase disclosed as 10 bps", before: { slippage_bps: 1 }, after: { slippage_bps: 10 } },
    { name: "initial numeric absolute loss", before: { max_output_loss: "265170" }, after: { max_output_loss: "265170" } },
    { name: "failure without new absolute instruction", before: { max_output_loss: "25000" }, after: { max_output_loss: "25000" } },
    { name: "explicit numeric absolute increase", before: { max_output_loss: "25000" }, after: { max_output_loss: "265170" } },
    { name: "delegated finite absolute increase disclosed as 265170 base units", before: { max_output_loss: "25000" }, after: { max_output_loss: "265170" } },
  ]) {
    it(`prepares fresh protection for ${scenario.name}`, async () => {
      const fetcher = upstream();
      const first = (await quote(scenario.before)).quotes.find((q: Json) => q.source === "ekubo");
      const oldRef = first.execution.execution_plan_reference;
      const oldBody = await (await fetchArtifact(oldRef.url)).json() as Json;
      expect(oldBody.simulation_failure_policy.execution_reverted.action).toBe("reprepare_plan");
      fetcher.mockRestore();
      upstream({ amountOut: output - 100n });
      const fresh = (await quote(scenario.after)).quotes.find((q: Json) => q.source === "ekubo");
      const protection = scenario.after;
      const minimum = "max_output_loss" in protection
        ? output - 100n - BigInt(protection.max_output_loss!)
        : (output - 100n) * 10000n / (10000n + BigInt(protection.slippage_bps!));
      expect(fresh.execution.quote.minimum_amount_out).toBe(minimum.toString());
      const ref = fresh.execution.execution_plan_reference;
      expect(ref.integrity).not.toEqual(oldRef.integrity);
      const body = await (await fetchArtifact(ref.url)).text();
      expect(keccak256(stringToHex(body))).toBe(ref.integrity.value);
      expect(JSON.parse(body).ordered_steps.at(-1).transaction.data).not.toBe(oldBody.ordered_steps.at(-1).transaction.data);
      expect(body).not.toContain("simulation_id");
      // Producer never authorizes a simulation: changed plans must cross the wallet boundary again.
      expect(fresh.execution).not.toHaveProperty("simulation_id");
      expect(fresh.execution).not.toHaveProperty("authorization");
    });
  }

  it("encodes the $0.26517 budget exactly in Ekubo and conservatively in unchanged 0x calldata", async () => {
    const fetcher = upstream();
    const result = await quote({ max_output_loss: "265170" });
    const ekubo = result.quotes.find((q: Json) => q.source === "ekubo");
    const zeroX = result.quotes.find((q: Json) => q.source === "0x");
    expect(ekubo.execution.quote.minimum_amount_out).toBe("168619745001");
    expect(zeroX.execution.quote.minimum_amount_out).toBe("168619841551");
    expect(zeroX.execution.quote.slippage_bps).toBeNull();
    expect(zeroX.execution.quote.max_output_loss).toBe("265170");
    const urls = fetcher.mock.calls.map(([url]) => new URL(String(url))).filter((url) => url.hostname !== "quoter.test");
    expect(urls).toHaveLength(2);
    expect(urls[0].searchParams.get("slippageBps")).toBe("0");
    expect(urls[1].searchParams.get("slippagePpm")).toBe("1");
    expect(urls[1].searchParams.has("slippageBps")).toBe(false);
    for (const entry of [ekubo, zeroX]) {
      const loss = output - BigInt(entry.execution.quote.minimum_amount_out);
      expect(loss > 0n && loss <= 265170n).toBe(true);
      const ref = entry.execution.execution_plan_reference;
      const body = await (await fetchArtifact(ref.url)).text();
      expect(keccak256(stringToHex(body))).toBe(ref.integrity.value);
      const plan = JSON.parse(body);
      const data = plan.ordered_steps.at(-1).transaction.data;
      if (entry.source === "0x") {
        expect(data).toBe(providerBytes(168619841551n));
        const outer = decodeFunctionData({ abi: holderAbi, data });
        const inner = decodeFunctionData({ abi: settlerAbi, data: outer.args[4] });
        expect(inner.args[0].minAmountOut).toBe(BigInt(entry.execution.quote.minimum_amount_out));
      }
      else expect(data).toBe(encodeRoutes({
        specifiedToken: USDG, calculatedToken: USDT, recipient: OWNER,
        calculatedAmountThreshold: 168619745001n,
        deadline: ekubo.execution.quote.quote_expiry_timestamp,
        multiHops: [{ specifiedAmount: BigInt(amount), hops: [{ type: "core", poolKey, sqrtRatioLimit: 0n, skipAhead: 0 }] }],
      }));
      expect(plan.simulation_failure_policy.execution_reverted.action).toBe("reprepare_plan");
      expect(plan.simulation_failure_policy.rpc_error.action).toBe("retry_same_plan");
    }
  });

  for (const loss of ["0", "1", "168620", "168621", "265170"]) {
    it(`keeps integer-safe budget ${loss} and rejects sub-ppm rather than substituting zero`, async () => {
      upstream();
      const result = await quote({ max_output_loss: loss });
      const ekubo = result.quotes.find((q: Json) => q.source === "ekubo");
      expect(ekubo.execution.quote.minimum_amount_out).toBe((output - BigInt(loss)).toString());
      if (loss === "1" || loss === "168620") {
        expect(result.unavailable_sources).toMatchObject([{ source: "0x", code: "unsupported_swap_protection", retry_recommended: false }]);
      } else {
        const zeroX = result.quotes.find((q: Json) => q.source === "0x");
        const actualLoss = output - BigInt(zeroX.execution.quote.minimum_amount_out);
        expect(actualLoss <= BigInt(loss)).toBe(true);
      }
    });
  }

  for (const bps of [0, 1]) {
    it(`preserves exact whole-bps behavior at ${bps}`, async () => {
      upstream();
      const result = await quote({ slippage_bps: bps });
      const ekubo = result.quotes.find((q: Json) => q.source === "ekubo");
      expect(ekubo.execution.quote.minimum_amount_out).toBe((output * 10000n / (10000n + BigInt(bps))).toString());
      expect(ekubo.execution.quote.slippage_bps).toBe(String(bps));
      expect(ekubo.execution.quote).not.toHaveProperty("max_output_loss");
    });
  }

  for (const largeOutput of [9007199254740993n, 10n ** 30n]) {
    it(`preserves single-base-unit bounds above Number.MAX_SAFE_INTEGER: ${largeOutput}`, async () => {
      upstream({ amountOut: largeOutput });
      const result = await quote({ max_output_loss: "1" });
      expect(result.quotes[0].execution.quote.minimum_amount_out).toBe((largeOutput - 1n).toString());
      expect(result.unavailable_sources[0].code).toBe("unsupported_swap_protection");
    });
  }

  for (const invalid of [
    { max_output_loss: "-1" }, { max_output_loss: "0.27" }, { max_output_loss: 265170 },
    { max_output_loss: "01" }, { max_output_loss: "1e3" }, { max_output_loss: "1".repeat(79) },
    { max_output_loss: "265170", slippage_bps: 0 },
    { max_output_loss: "265170", quote_type: "exact_output" },
    { max_output_loss: "265170", sender: undefined }, { slippage_bps: 0.015745 },
    { sender: OWNER },
  ]) {
    it(`rejects malformed or incomplete protection before upstream: ${JSON.stringify(invalid)}`, async () => {
      const fetcher = upstream();
      const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", { ...args, ...invalid });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toMatch(/max_output_loss|slippage_bps/);
      expect(fetcher).not.toHaveBeenCalled();
    });
  }

  it("rejects unsupported cross-chain absolute budgets without upstream calls", async () => {
    const fetcher = upstream();
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", { ...args, destination_chain_id: "8453", max_output_loss: "265170" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("unsupported_swap_protection");
    expect(fetcher).not.toHaveBeenCalled();
  });

  for (const options of [{ extraLoss: 265171n }, { noMinimum: true }, { zeroLoss: true }, { minimum: "1.5" }, { minimum: 123 }, { finalOutput: 500000000000n }]) {
    it(`never hands off 0x bytes when the returned bound is unsafe: ${Object.keys(options)}`, async () => {
      upstream(options);
      const result = await quote({ max_output_loss: "265170" });
      expect(result.quotes.map((q: Json) => q.source)).toEqual(["ekubo"]);
      expect(result.unavailable_sources[0].source).toBe("0x");
      expect(result.unavailable_sources[0].message).toMatch(/minBuyAmount/);
    });
  }

  it("expires references and re-quotes changed state, without relaxing the budget", async () => {
    const fetcher = upstream();
    const first = await quote({ max_output_loss: "265170" });
    const ref = first.quotes[0].execution.execution_plan_reference;
    const id = ref.url.split("/artifact/")[1];
    store.entries.get(`artifact/${id}`)!.uploaded = new Date(Date.now() - (ARTIFACT_TTL_SECONDS + 1) * 1000);
    expect((await fetchArtifact(ref.url)).status).toBe(404);
    fetcher.mockRestore();
    upstream({ amountOut: output - 100n });
    const fresh = await quote({ max_output_loss: "265170" });
    expect(fresh.quotes[0].execution.quote.max_output_loss).toBe("265170");
    expect(fresh.quotes[0].execution.quote.minimum_amount_out).toBe((output - 100n - 265170n).toString());
    expect(fresh.quotes[0].execution.execution_plan_reference.integrity).not.toEqual(ref.integrity);
    expect((await fetchArtifact(fresh.quotes[0].execution.execution_plan_reference.url)).status).toBe(200);
  });

  it("rejects budgets at or above quoted output without an executable plan", async () => {
    upstream();
    const result = await quote({ max_output_loss: output.toString() });
    expect(result.quotes[0].execution).toBeNull();
    expect(result.quotes[0].execution_unavailable.code).toBe("invalid_swap_protection");
    expect(result.quotes.every((q: Json) => q.execution === null)).toBe(true);
  });

  it("returns explicit empty-liquidity and timeout errors without fallback protection", async () => {
    mockUpstream((url) => {
      if (url.startsWith("https://quoter.test")) throw new DOMException("timed out", "TimeoutError");
      return Response.json({ liquidityAvailable: false });
    });
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", { ...args, max_output_loss: "265170" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("upstream_timeout");
    expect(JSON.stringify(result)).toContain("quote_unavailable");
    expect(JSON.stringify(result)).not.toContain("execution_plan_reference");
  });
});

describe("tool discoverability", () => {
  it("lets an agent choose and fill every tool from its published entry", async () => {
    const tools = await listTools("/mcp");
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z0-9_]+$/);
      expect(tool.description.length).toBeGreaterThan(30);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      for (const required of tool.inputSchema.required ?? []) {
        expect(tool.inputSchema.properties).toHaveProperty(required);
      }
      if (/^(get|list|derive|decode)_/.test(tool.name)) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }
  });

  it("states the chain and the unit of every amount an agent supplies", async () => {
    const unstated: string[] = [];
    for (const tool of await listTools("/mcp")) {
      walkProperties(tool.inputSchema, (name, property) => {
        if (name === "chain_id" && property.description === undefined && property.enum === undefined) {
          unstated.push(`${tool.name}.${name}`);
        }
        if (!/amount/.test(name) || property.type === "object" || property.type === "array") return;
        const text = `${property.description ?? ""} ${tool.description}`;
        if (!/base units|wei|raw|cumulative amount|signed decimal integer/i.test(text)) {
          unstated.push(`${tool.name}.${name}`);
        }
      });
    }
    expect(unstated).toEqual([]);
  });
});

describe("bounded input arrays", () => {
  function unboundedArrays(schema: unknown, path: string, found: string[]) {
    if (schema === null || typeof schema !== "object") return;
    if (Array.isArray(schema)) {
      schema.forEach((item, index) => unboundedArrays(item, `${path}[${index}]`, found));
      return;
    }
    const node = schema as Json;
    if (node.type === "array" && typeof node.maxItems !== "number") found.push(path);
    for (const [key, value] of Object.entries(node)) {
      unboundedArrays(value, key === "items" ? `${path}[]` : key === "properties" ? path : `${path}.${key}`, found);
    }
  }

  // tools/list deliberately omits array maxima to save context (docs/MCP-CONTEXT.md);
  // /tools publishes the full enforced input schema, so the bound is checked there.
  async function enforcedCatalog(): Promise<Tool[]> {
    const response = await worker.fetch(new Request("https://mcp.ekubo.org/tools"), env, context);
    return ((await response.json()) as Json).tools;
  }

  it("caps the length of every array argument in every tool", async () => {
    const tools = await enforcedCatalog();
    expect(tools.length).toBe((await listTools("/mcp")).length);
    const found: string[] = [];
    for (const tool of tools) unboundedArrays(tool.inputSchema, tool.name, found);
    expect(found).toEqual([]);
  });

  it("publishes the rewards claim proof cap", async () => {
    const tool = (await enforcedCatalog()).find((entry) => entry.name === "prepare_rewards_claim")!;
    expect(tool.inputSchema.properties.claims.items.properties.proof.maxItems).toBe(64);
  });

  it("rejects an oversized rewards claim proof with a short error before any upstream call", async () => {
    const upstream = mockUpstream(() => {
      throw new Error("invalid input must not reach an upstream");
    });
    const { body } = await rpc("/mcp/ekubo", "tools/call", {
      name: "prepare_rewards_claim",
      arguments: {
        chain_id: "1",
        sender: OWNER,
        claims: [{
          drop_address: RECIPIENT,
          key: { owner: OWNER, token: USDC_BASE, root: `0x${"11".repeat(32)}` },
          claim: { index: "0", account: OWNER, amount: "1" },
          proof: Array.from({ length: 20_000 }, () => "x"),
        }],
      },
    });
    expect(upstream).not.toHaveBeenCalled();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("proof");
    expect(JSON.stringify(body).length).toBeLessThan(1024);
  });
});

describe("read journey: owner positions", () => {
  const position = (id: string) => ({
    id,
    chain_id: "0x1237",
    positions_address: "0x02D9876A21AF7545f8632C3af76eC90b5ad4b66D",
    owner: OWNER,
    pool_key: {
      token0: NATIVE,
      token1: OWNER,
      fee: "0x0",
      tick_spacing: "0x400",
      extension: NATIVE,
      stableswap_params: null,
    },
    bounds: { lower: -1024, upper: 1024 },
    liquidity: "340282366920938463463374607431768211455",
    pool_state: { sqrt_ratio: "1", tick: 0, liquidity: "100" },
  });

  it("is discovered with its paging defaults and preserves exact values, pagination and the read reference", async () => {
    const tool = (await listTools("/mcp/ekubo")).find(
      (entry) => entry.name === "get_positions_by_owner",
    )!;
    expect(tool.inputSchema.required).toEqual(["owner"]);
    expect(tool.inputSchema.properties.page.default).toBe(1);
    expect(tool.inputSchema.properties.page_size.default).toBe(50);
    expect(tool.description).toContain("wallet_batch_eth_call");

    const requested: string[] = [];
    mockUpstream((url) => {
      requested.push(url);
      if (url.includes("/tokens/batch?")) return Response.json([]);
      return Response.json({
        data: [position("0x2a")],
        pagination: { page: 2, pageSize: 1, totalPages: 3, totalItems: 3 },
      });
    });
    const result = await callTool("/mcp/ekubo", "get_positions_by_owner", {
      owner: OWNER.toLowerCase(),
      chain_id: "0x1237",
      page: 2,
      page_size: 1,
    });
    expect(result.isError).toBeUndefined();
    const content = googleTextResult(result);
    expect(JSON.parse(result.content[0]!.text)).toEqual(content);
    expect(requested[0]).toBe(
      `https://api.test/positions/${OWNER}?chainId=4663&pageSize=1&page=2`,
    );
    expect(content.owner).toBe(OWNER);
    expect(content.chain_id).toBe("4663");
    expect(content.pagination).toEqual({
      page: 2,
      pageSize: 1,
      totalPages: 3,
      totalItems: 3,
    });
    expect(content.positions[0]).toMatchObject({
      id: "0x2a",
      chain_id: "4663",
      liquidity: "340282366920938463463374607431768211455",
    });

    const read = content.current_state_reads[0];
    expect(read.chain_id).toBe("4663");
    expect(read.read_calls).toBeUndefined();
    const reference = read.read_calls_reference;
    expect(reference).toMatchObject({ kind: "artifact_reference", artifact_type: "read_calls" });
    const fetched = await fetchArtifact(reference.url);
    expect(fetched.status).toBe(200);
    const body = await fetched.text();
    expect(keccak256(stringToHex(body))).toBe(reference.integrity.value);
    const bundle = JSON.parse(body);
    expect(bundle.chain_id).toBe("4663");
    expect(bundle.calls.map((call: Json) => call.id)).toContain(
      content.positions[0].current_state.state_call_id,
    );
  });

  it("returns an empty page as an empty result, not an error", async () => {
    mockUpstream(() =>
      Response.json({
        data: [],
        pagination: { page: 4, pageSize: 50, totalPages: 3, totalItems: 3 },
      }),
    );
    const result = await callTool("/mcp/ekubo", "get_positions_by_owner", {
      owner: OWNER,
      page: 4,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      positions: [],
      current_state_reads: [],
      tokens: [],
      pagination: { page: 4, totalPages: 3 },
    });
  });
});

describe("preparation journey: transfers handoff", () => {
  const args = {
    chain_id: "8453",
    sender: OWNER,
    transfers: [
      { kind: "erc20", token: USDC_BASE, recipient: RECIPIENT, amount: UINT256_MAX },
      { kind: "native", recipient: RECIPIENT, amount: "1" },
    ],
  };

  it("keeps canonical bridged EKUBO unheld without unclassifying a nearby token", async () => {
    const canonical = "0x9bdf2327e1ea6eddf1add2048d4c9df2cc8c7cc6";
    const unknown = `0x${(BigInt(canonical) + 1n).toString(16)}`;
    const upstream = mockUpstream(() => {
      throw new Error("transfer preparation must not call an upstream");
    });
    for (const token of [canonical, unknown]) {
      const result = await callTool("/mcp/ekubo", "prepare_transfers", {
        chain_id: "4663", sender: OWNER,
        transfers: [{ kind: "erc20", token, recipient: RECIPIENT, amount: "1" }],
      });
      expect(result.isError).toBeUndefined();
      const content = googleTextResult(result);
      if (token === canonical) {
        expect(content.jurisdiction).toBeUndefined();
      } else {
        expect(content.jurisdiction).toMatchObject({ coverage: "unknown", execution_hold: true, restricted_jurisdictions: null });
      }
      const response = await fetchArtifact(content.execution_plan_reference.url);
      expect(response.status).toBe(200);
      const plan = JSON.parse(await response.text());
      expect(plan.chain_id).toBe("4663");
      expect(BigInt(plan.ordered_steps[0].transaction.to)).toBe(BigInt(token));
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("prepares an unsigned plan that travels only as a verifiable reference", async () => {
    const upstream = mockUpstream(() => {
      throw new Error("preparation must not call an upstream");
    });
    const result = await callTool("/mcp/ekubo", "prepare_transfers", args);
    expect(upstream).not.toHaveBeenCalled();
    expect(result.isError).toBeUndefined();
    const content = googleTextResult(result);

    expect(content).toMatchObject({
      action: "batch_transfers",
      execution_plan_ready: true,
      wallet_validation_required: true,
      agent_confirmation_required: false,
      request: { chain_id: "8453", sender: OWNER, transfer_count: 2 },
      details: { total_native_value: "1" },
      onchain_validation: { exact_transaction_simulation_required: true },
    });
    for (const field of ["transaction_hash", "tx_hash", "signature", "submitted", "confirmed"]) {
      expect(JSON.stringify(content)).not.toContain(`"${field}"`);
    }
    expect(content.execution_plan).toBeUndefined();
    expect(content.wallet_handoff.complete_transaction_list).toContain(
      "execution_plan_reference",
    );

    const reference = content.execution_plan_reference;
    const response = await fetchArtifact(reference.url);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(keccak256(stringToHex(body))).toBe(reference.integrity.value);
    expect(new TextEncoder().encode(body).length).toBe(reference.bytes);
    const plan = JSON.parse(body);
    expect(plan).toMatchObject({ chain_id: "8453", sender: OWNER });
    expect(JSON.stringify(plan).toLowerCase()).toContain("f".repeat(64));
  });

  it("is safe to retry: an identical call yields an identical plan under a fresh reference", async () => {
    const first = googleTextResult(await callTool("/mcp/ekubo", "prepare_transfers", args));
    const second = googleTextResult(await callTool("/mcp/ekubo", "prepare_transfers", args));
    expect(second.plan_id).toBe(first.plan_id);
    expect(second.execution_plan_reference.integrity).toEqual(
      first.execution_plan_reference.integrity,
    );
    expect(second.execution_plan_reference.url).not.toBe(first.execution_plan_reference.url);
    expect((await fetchArtifact(first.execution_plan_reference.url)).status).toBe(200);
    expect((await fetchArtifact(second.execution_plan_reference.url)).status).toBe(200);
  });

  it("expires a reference with recovery guidance, and re-running the tool recovers", async () => {
    const stale = googleTextResult(await callTool("/mcp/ekubo", "prepare_transfers", args));
    expect(stale.execution_plan_reference.instruction).toContain("404");
    const id = stale.execution_plan_reference.url.split("/artifact/")[1];
    store.entries.get(`artifact/${id}`)!.uploaded = new Date(
      Date.now() - (ARTIFACT_TTL_SECONDS + 1) * 1000,
    );

    const expired = await fetchArtifact(stale.execution_plan_reference.url);
    expect(expired.status).toBe(404);
    const error = ((await expired.json()) as Json).error;
    expect(error.code).toBe("artifact_not_found_or_expired");
    expect(error.message).toContain("Re-run the Ekubo tool");

    const fresh = googleTextResult(await callTool("/mcp/ekubo", "prepare_transfers", args));
    expect(fresh.execution_plan_reference.integrity).toEqual(
      stale.execution_plan_reference.integrity,
    );
    expect((await fetchArtifact(fresh.execution_plan_reference.url)).status).toBe(200);
  });
});

describe("preparation journey: TWAMM order id", () => {
  // saltToId(sender, salt) read from the Ethereum Orders manager on 2026-12-10.
  const ORDERS = "0x3325428adB409c239E88ca472F50b0efe00E98B4";
  const SENDER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
  const SALT = `0x${"11".repeat(32)}`;
  const ON_CHAIN_ID =
    "54643609592511127356137314784005165062481869695498080663768812834765322906260";
  const ordersAbi = parseAbi([
    "function mint(bytes32 salt) payable returns (uint256 id)",
    "function increaseSellAmount(uint256 id,(address token0,address token1,bytes32 config) orderKey,uint128 amount,uint112 maxSaleRate) payable returns (uint112 saleRate)",
    "function collectProceeds(uint256 id,(address token0,address token1,bytes32 config) orderKey) payable returns (uint128 proceeds)",
  ]);
  const decodeSteps = async (content: Json) => {
    const response = await fetchArtifact(content.execution_plan_reference.url);
    expect(response.status).toBe(200);
    const plan = JSON.parse(await response.text());
    return (plan.ordered_steps as Json[]).map((step) => ({
      to: step.transaction.to as string,
      ...decodeFunctionData({ abi: ordersAbi, data: step.transaction.data }),
    }));
  };

  it("reports the id the manager mints, sells into it, and hands it to collection", async () => {
    const upstream = mockUpstream(() => {
      throw new Error("order preparation must not call an upstream");
    });
    const created = googleTextResult(
      await callTool("/mcp", "prepare_twamm_order", {
        chain_id: "1",
        sender: SENDER,
        sell_token: NATIVE,
        buy_token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        pending_timestamp: "1000",
        salt: SALT,
        orders: [{ fee: "1", start_time: "1024", end_time: "2048", amount: "10000" }],
      }),
    );
    expect(created.details).toMatchObject({
      orders_manager: ORDERS,
      token_id: ON_CHAIN_ID,
    });
    const [mint, sell] = await decodeSteps(created);
    expect(mint).toMatchObject({ to: ORDERS, functionName: "mint", args: [SALT] });
    expect(sell).toMatchObject({ to: ORDERS, functionName: "increaseSellAmount" });
    expect(sell!.args![0]).toBe(BigInt(ON_CHAIN_ID));

    const orderKey = sell!.args![1] as Json;
    const collected = googleTextResult(
      await callTool("/mcp", "prepare_twamm_order_collection", {
        chain_id: "1",
        sender: SENDER,
        orders_address: ORDERS,
        token_id: created.details.token_id,
        order_keys: [orderKey],
      }),
    );
    const [collect] = await decodeSteps(collected);
    expect(collect).toMatchObject({ to: ORDERS, functionName: "collectProceeds" });
    expect(collect!.args![0]).toBe(BigInt(ON_CHAIN_ID));
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("input errors name the argument and the fix", () => {
  const cases: [string, string, Json, string][] = [
    ["missing chain", "get_token", { address: NATIVE }, "chain_id is required"],
    ["wrong chain type", "get_token", { chain_id: true, address: NATIVE }, "chain_id must be an integer"],
    ["non-numeric chain", "get_token", { chain_id: "base", address: NATIVE }, "positive decimal or hexadecimal integer"],
    ["zero chain", "get_token", { chain_id: 0, address: NATIVE }, "chain_id must be positive"],
    ["fractional amount", "prepare_transfers", {
      chain_id: "8453", sender: OWNER,
      transfers: [{ kind: "native", recipient: RECIPIENT, amount: "1.5" }],
    }, "positive canonical decimal integer"],
    ["zero amount", "prepare_transfers", {
      chain_id: "8453", sender: OWNER,
      transfers: [{ kind: "native", recipient: RECIPIENT, amount: "0" }],
    }, "positive canonical decimal integer"],
    ["amount above uint256", "prepare_transfers", {
      chain_id: "8453", sender: OWNER,
      transfers: [{ kind: "native", recipient: RECIPIENT, amount: `${UINT256_MAX.slice(0, -1)}6` }],
    }, "amount must fit uint256"],
    ["empty batch", "prepare_transfers", { chain_id: "8453", sender: OWNER, transfers: [] }, "transfers"],
    ["zero sender", "prepare_transfers", {
      chain_id: "8453", sender: NATIVE,
      transfers: [{ kind: "native", recipient: RECIPIENT, amount: "1" }],
    }, "nonzero address"],
  ];

  for (const [label, name, args, expected] of cases) {
    it(`rejects ${label} before any upstream call`, async () => {
      const upstream = mockUpstream(() => {
        throw new Error("invalid input must not reach an upstream");
      });
      const result = await callTool("/mcp?protocols=ekubo+ekubo-advanced", name, args);
      expect(upstream).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(expected);
    });
  }

  it("rejects an unknown tool with a JSON-RPC invalid-params error", async () => {
    const { body } = await rpc("/mcp/ekubo", "tools/call", { name: "get_tokn", arguments: {} });
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain("get_tokn");
  });

  it("names the valid endpoints when a client connects to an unknown protocol path", async () => {
    const { status, body } = await rpc("/mcp/ekuboo", "tools/list");
    expect(status).toBe(404);
    expect(body.error.code).toBe("unknown_protocol");
    expect(body.error.message).toContain("/mcp/ekubo");
  });
});

describe("normalized quote gas estimates", () => {
  const USDC_MAINNET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

  it("reports the gas limit of a captured indicative 0x price through get_quotes_with_plans", async () => {
    const upstream = mockUpstream((url) => {
      if (url.startsWith("https://quoter.test/")) return Response.json(zeroXIndicative.ekubo_quote);
      if (url.startsWith("https://api.0x.org/swap/allowance-holder/price?")) {
        return Response.json(zeroXIndicative.zero_x_price);
      }
      return new Response("unexpected upstream", { status: 500 });
    });
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", {
      chain_id: "1",
      token_in: NATIVE,
      token_out: USDC_MAINNET,
      quote_type: "exact_input",
      amount: "1000000000000000000",
    });
    expect(result.isError).toBeUndefined();
    const quotes = result.structuredContent!.quotes as Json[];
    const normalized = Object.fromEntries(quotes.map((quote) => [quote.source, quote.normalized]));
    expect(normalized["0x"]).toEqual({
      ...zeroXIndicative.normalized_before_fix["0x"],
      estimated_gas: 1058057,
    });
    expect(normalized.ekubo.estimated_gas).toBe(412468);
    expect(result.structuredContent!.comparison.comparison_basis).toBe("highest_calculated_amount_out");
    for (const quote of quotes) expect(quote.execution).toBeNull();
    expect(upstream.mock.calls.map(([input]) => new URL(input.toString()).pathname)).not.toContain(
      "/swap/allowance-holder/quote",
    );
  });
});

describe("token multiplier metadata through MCP", () => {
  it("documents raw-token units and the on-chain multiplier reads in tools/list", async () => {
    const tools = await listTools("/mcp/ekubo");
    const getToken = tools.find((tool) => tool.name === "get_token")!;
    expect(getToken.description).toContain("per raw token");
    expect(getToken.description).toContain("usd_price ÷ multiplier");
    expect(getToken.description).toContain("uiMultiplier()");
    expect(getToken.outputSchema?.properties.token.properties.multiplier.type).toBe("string");
    const fix = (await listTools("/mcp/ekubo-advanced")).find((tool) => tool.name === "prepare_fix_pool_price")!;
    expect(fix.inputSchema.properties.target_price.description).toContain("per whole raw base token");
    expect(fix.inputSchema.properties.target_price.description).toContain("multiplier not applied");
  });

  it("returns the upstream multiplier unchanged and defaults a missing one to 1", async () => {
    mockUpstream(() =>
      Response.json({ chain_id: "0x1237", address: NATIVE, symbol: "SNDK", decimals: 18, multiplier: "8", usd_price: 724.12 }),
    );
    const split = await callTool("/mcp/ekubo", "get_token", { chain_id: "4663", address: NATIVE });
    expect(split.structuredContent!.token).toMatchObject({ multiplier: "8", usd_price: 724.12 });

    mockUpstream(() => Response.json({ chain_id: "0x1", address: NATIVE, symbol: "ETH", decimals: 18 }));
    const plain = await callTool("/mcp/ekubo", "get_token", { chain_id: "1", address: NATIVE });
    expect(plain.structuredContent!.token).toMatchObject({ multiplier: "1" });
  });
});

describe("upstream failures are structured and recoverable", () => {
  const tokenArgs = { chain_id: "1", address: NATIVE };

  it("reports a timeout as retryable upstream_timeout, not a server defect", async () => {
    mockUpstream(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const result = await callTool("/mcp/ekubo", "get_token", tokenArgs);
    expect(result.isError).toBe(true);
    expect(result.structuredContent!.error).toMatchObject({
      code: "upstream_timeout",
      details: { retryable: true },
    });
    expect(result.structuredContent!.error.message).toContain("retry");
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
  });

  it("names a timed-out quote source in the per-source failures", async () => {
    mockUpstream(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", {
      chain_id: "8453",
      token_in: NATIVE,
      token_out: USDC_BASE,
      quote_type: "exact_input",
      amount: "100000000000000000",
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent!.error.code).toBe("quote_unavailable");
    const failures = result.structuredContent!.error.details as Json[];
    expect(failures.map((failure) => failure.source).sort()).toEqual(["0x", "ekubo"]);
    for (const failure of failures) {
      expect(failure).toMatchObject({ code: "upstream_timeout", retry_recommended: true });
    }
  });

  it("explains a non-JSON gateway page with its status", async () => {
    mockUpstream(() =>
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
    );
    const result = await callTool("/mcp/ekubo", "get_token", tokenArgs);
    expect(result.structuredContent!.error).toMatchObject({
      code: "invalid_upstream_response",
      details: { status: 502, content_type: "text/html" },
    });
  });

  it("passes an upstream not-found message through unchanged", async () => {
    mockUpstream(() => Response.json({ error: "Token not found" }, { status: 404 }));
    const result = await callTool("/mcp/ekubo", "get_token", tokenArgs);
    expect(result.structuredContent!.error).toMatchObject({
      code: "upstream_error",
      message: "Token not found",
    });
  });

  it("never returns provider credentials, even when a provider echoes them", async () => {
    mockUpstream((url, init) => {
      const headers = new Headers(init?.headers);
      return Response.json(
        {
          reason: "Invalid API key",
          echoed: headers.get("0x-api-key") ?? headers.get("authorization"),
        },
        { status: 401 },
      );
    });
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", {
      chain_id: "8453",
      token_in: NATIVE,
      token_out: USDC_BASE,
      quote_type: "exact_input",
      amount: "100000000000000000",
    });
    expect(result.isError).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(env.ZERO_X_API_KEY);
    expect(serialized).not.toContain(env.ACROSS_API_KEY);
  });
});

describe("retired HyperRouter tools are gone from every endpoint", () => {
  const REMOVED = ["prepare_old_gekubo_unwrap"];
  const HYPER_ROUTER_V2 = "0x8CCB1ffD5C2aa6Bd926473425Dea4c8c15DE60fd";
  const LEGACY = /prepare_old_gekubo_unwrap|unwrap_old_gekubo|hyper.?router|0x8ccb1ffd5c2aa6bd926473425dea4c8c15de60fd/i;
  const MCP_PATHS = [
    "/mcp",
    "/mcp?protocols=ekubo+ekubo-advanced",
    ...PROTOCOLS.map((protocol) => protocolMcpPath(protocol.slug)),
  ];
  const HTTP_DOCUMENTS = [
    "/",
    "/tools",
    "/tools?protocols=ekubo+ekubo-advanced",
    ...PROTOCOLS.map((protocol) => `/tools?protocol=${protocol.slug}`),
    "/llms.txt",
    "/openapi.json",
    "/.well-known/mcp.json",
    "/.well-known/mcp/server-card.json",
  ];

  for (const path of MCP_PATHS) {
    it(`${path} neither lists nor describes a removed tool`, async () => {
      const names = (await listTools(path)).map((tool) => tool.name);
      expect(names.length).toBeGreaterThan(0);
      for (const name of REMOVED) expect(names).not.toContain(name);
      const listed = JSON.stringify(await listTools(path));
      expect(listed).not.toMatch(LEGACY);
      const init = await rpc(path, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "removal-test", version: "0" },
      });
      expect(JSON.stringify(init.body.result)).not.toMatch(LEGACY);
    });

    const calls: [string, Json][] = [
      ["valid synthetic arguments", { chain_id: "1", sender: OWNER, amount: "1000000000000000000" }],
      ["malformed arguments", { chain_id: 1, sender: "not-an-address", amount: "-1" }],
      ["no arguments", {}],
    ];
    for (const [label, args] of calls) {
      it(`${path} rejects a cached removed-tool call with ${label} and prepares nothing`, async () => {
        const upstream = mockUpstream(() => {
          throw new Error("a removed tool must not reach an upstream");
        });
        const storedBefore = store.entries.size;
        for (const name of REMOVED) {
          const { status, body } = await rpc(path, "tools/call", { name, arguments: args });
          expect(status).toBe(200);
          expect(body.result).toBeUndefined();
          expect(body.error.code).toBe(-32602);
          expect(body.error.message).toContain(name);
          expect(JSON.stringify(body)).not.toContain("execution_plan");
        }
        expect(upstream).not.toHaveBeenCalled();
        expect(store.entries.size).toBe(storedBefore);
      });
    }
  }

  for (const path of HTTP_DOCUMENTS) {
    it(`${path} does not advertise a removed tool`, async () => {
      const response = await worker.fetch(new Request(`https://mcp.ekubo.org${path}`), env, context);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(LEGACY);
    });
  }

  it("still plans a maintained Ekubo swap through the Yul router only", async () => {
    mockUpstream((url) => {
      if (!url.startsWith("https://quoter.test/")) return new Response("not found", { status: 404 });
      return Response.json({
        block_number: 123, block_hash: "0x01", total_calculated: "900",
        estimated_gas_cost: 25000, price_impact: 0.001,
        splits: [{ amount_specified: "1000", amount_calculated: "900", route: [{ swap: {
          type: "core", pool_key: { token0: NATIVE, token1: USDC_BASE, config: `0x${"00".repeat(32)}` },
          sqrt_ratio_limit: "0x000000000000000000000000", skip_ahead: 0,
        } }] }],
      });
    });
    const result = await callTool("/mcp/ekubo", "get_quotes_with_plans", {
      chain_id: "8453", token_in: NATIVE, token_out: USDC_BASE,
      quote_type: "exact_input", amount: "1000", sender: OWNER, slippage_bps: 10,
    });
    expect(result.isError).toBeUndefined();
    const ekubo = (result.structuredContent!.quotes as Json[]).find(
      (quote) => quote.execution?.execution_plan_reference !== undefined,
    )!;
    const reference = ekubo.execution.execution_plan_reference;
    const body = await (await fetchArtifact(reference.url)).text();
    expect(keccak256(stringToHex(body))).toBe(reference.integrity.value);
    const targets = (JSON.parse(body).ordered_steps as Json[]).map((step) => step.transaction.to);
    expect(targets).toContain(YUL_ROUTER_ADDRESS);
    expect(targets).not.toContain(HYPER_ROUTER_V2);
  });

  it("still revokes an allowance left on the retired router", async () => {
    const result = await callTool("/mcp/ekubo-advanced", "prepare_approval_revocations", {
      chain_id: "1",
      sender: OWNER,
      approvals: [{ token: "0x04C46E830Bb56ce22735d5d8Fc9CB90309317d0f", spender: HYPER_ROUTER_V2 }],
    });
    expect(result.isError).toBeUndefined();
    const reference = result.structuredContent!.execution_plan_reference;
    const plan = JSON.parse(await (await fetchArtifact(reference.url)).text());
    expect(plan.ordered_steps).toHaveLength(1);
    const transaction = plan.ordered_steps[0].transaction;
    expect(transaction.to).toBe("0x04C46E830Bb56ce22735d5d8Fc9CB90309317d0f");
    expect(transaction.value).toBe("0");
    expect(
      decodeFunctionData({ abi: erc20Abi, data: transaction.data }),
    ).toEqual({ functionName: "approve", args: [HYPER_ROUTER_V2, 0n] });
  });
});

describe("Ekubo EVM limit orders at the wallet boundary", () => {
  const path = "/mcp/ekubo";
  const pair = { chain_id: "0x2105", sell_token: NATIVE, buy_token: USDC_BASE };
  const terms = { ...pair, sell_amount: "10000", level: 0 };
  const place = { ...terms, sender: OWNER, best_opposing_level: null };
  const quote = { specified_token: NATIVE, calculated_token: USDC_BASE, specified_amount: "6000", calculated_amount: "6000" };
  const fill = { ...terms, sender: OWNER, start_level: 0, quote_result: quote };
  const order = { ...pair, token_id: UINT256_MAX };
  const indexed = {
    id: UINT256_MAX, book: LIMIT_ORDER_BOOK, manager: LIMIT_ORDER_MANAGER, token0: NATIVE, token1: USDC_BASE, is_token1: false,
  };
  const names = [
    "get_limit_order_book", "list_limit_orders", "get_limit_order", "quote_limit_order", "quote_limit_order_fill",
    "prepare_limit_order", "prepare_limit_order_fill", "prepare_limit_order_cancel", "prepare_limit_order_collection",
  ];

  async function success(name: string, args: Json) {
    const result = await callTool(path, name, args);
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    return googleTextResult(result);
  }

  it("discovers all nine tools on the core, bundled and combined endpoints", async () => {
    for (const endpoint of ["/mcp", path, "/mcp?protocols=ekubo+uniswap"]) {
      const tools = (await listTools(endpoint)).filter((tool) => names.includes(tool.name));
      expect(tools.map((tool) => tool.name)).toEqual(names);
      for (const tool of tools) {
        expect(tool.inputSchema.required).toContain("chain_id");
        expect(tool.outputSchema?.type).toBe("object");
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
      const result = await callTool(endpoint, "quote_limit_order", { ...pair, sell_amount: "10", min_buy_amount: "10" });
      expect(googleTextResult(result)).toMatchObject({ chain_id: "8453", level: 0, full_fill_buy_amount: "10" });
    }
    const advanced = await listTools("/mcp/ekubo-advanced");
    expect(advanced.some((tool) => names.includes(tool.name))).toBe(false);
  });

  it("prices a ticket, reads both sides and quotes a partial fill without preparing a transaction", async () => {
    const lookup = await success("quote_limit_order", { ...pair, min_buy_amount: "10000", level: 0 });
    expect(lookup).toMatchObject({ sell_amount: "10000", next_tool: "get_limit_order_book", side: "ask" });
    const book = await success("get_limit_order_book", pair);
    expect(book).toMatchObject({ whole_range: true, depth: 8 });
    expect(book.read_calls).toBeUndefined();
    const depth = await artifact(book.read_calls_reference, "read_calls");
    expect(depth.calls).toHaveLength(30);
    expect(depth.calls[0]).toMatchObject({ to: LIMIT_ORDER_LENS, id: book.ask_call_ids[0] });
    expect(depth.calls[15].id).toBe(book.bid_call_ids[0]);
    const crossed = await success("quote_limit_order", { ...terms, best_opposing_level: 0 });
    expect(crossed).toMatchObject({ next_tool: "quote_limit_order_fill", start_level: 0 });
    const query = await success("quote_limit_order_fill", { ...terms, start_level: 0 });
    expect(query.execution_plan_reference).toBeUndefined();
    const reads = await artifact(query.read_calls_reference, "read_calls");
    expect(reads).toMatchObject({ chain_id: "8453", block_parameter: "pending" });
    expect(reads.calls).toHaveLength(1);
    expect(reads.calls[0]).toMatchObject({ id: "fill", to: YUL_ROUTER_ADDRESS, decode: { function_name: "quote" } });
    const [route] = decodeFunctionData({ abi: YUL_ROUTER_ABI, data: reads.calls[0].data }).args;
    expect(route.slice(-2)).toBe("01");
    expect(route.slice(0, 6)).toBe("0x0000");
    expect(query.jurisdiction.assets.map((asset: Json) => asset.side)).toEqual(["sell", "buy"]);
  });

  it("hands off only the quoted sale, enforces the minimum, and leaves the rest unspent", async () => {
    const built = await success("prepare_limit_order_fill", { ...fill, min_buy_amount: "10000" });
    expect(built.details).toMatchObject({
      sell_amount: "6000", minimum_buy_amount: "6000", remaining_sell_amount: "4000", recipient: OWNER,
    });
    expect(built.onchain_validation.exact_transaction_simulation_required).toBe(true);
    await artifact(built.onchain_validation.read_calls_reference, "read_calls");
    const plan = await artifact(built.execution_plan_reference, "execution_plan");
    expect(plan.ordered_steps).toHaveLength(1);
    const tx = plan.ordered_steps[0].transaction;
    expect(tx).toMatchObject({ from: OWNER, to: YUL_ROUTER_ADDRESS, value: "6000" });
    expect(tx.data.slice(-2)).toBe("00");
    expect(tx.data.slice(0, 6)).toBe("0x0300");
    expect(BigInt("0x" + tx.data.slice(86, 118))).toBe(6000n);
    expect(built.details.deadline).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const empty = { ...quote, specified_amount: "0", calculated_amount: "0" };
    const resting = await success("prepare_limit_order", { ...place, best_opposing_level: 0, quote_result: empty });
    expect(resting.request.sell_amount).toBe("10000");
  });

  it("prepares exact native placement, verifies integrity, expires references and safely regenerates", async () => {
    const result = await success("prepare_limit_order", place);
    expect(result).toMatchObject({ wallet_validation_required: true, execution_plan_ready: true, agent_confirmation_required: false });
    expect(result.execution_plan).toBeUndefined();
    expect(result.request.token_id).toBeUndefined();
    const ref = result.execution_plan_reference;
    const plan = await artifact(ref, "execution_plan");
    expect(plan.ordered_steps).toHaveLength(1);
    expect(plan.ordered_steps[0].transaction).toMatchObject({ from: OWNER, to: LIMIT_ORDER_MANAGER, value: "10000" });
    const key = ref.url.split("/artifact/")[1];
    store.entries.get(`artifact/${key}`)!.uploaded = new Date(Date.now() - (ARTIFACT_TTL_SECONDS + 1) * 1000);
    expect((await fetchArtifact(ref.url)).status).toBe(404);
    const fresh = await success("prepare_limit_order", place);
    expect(fresh.plan_id).toBe(result.plan_id);
    expect(fresh.execution_plan_reference.url).not.toBe(ref.url);
    expect(await artifact(fresh.execution_plan_reference, "execution_plan")).toEqual(plan);
  });

  it("paginates indexed keys, verifies live state independently and recovers while indexing lags", async () => {
    let orders = [indexed, { ...indexed, is_token1: true }];
    mockUpstream((url) => {
      expect(new URL(url).pathname).toBe(`/limit-orders/evm/8453/owners/${OWNER}`);
      expect(new URL(url).searchParams.get("manager")).toBe(LIMIT_ORDER_MANAGER);
      return Response.json({ orders });
    });
    const args = { chain_id: 8453, owner: OWNER, limit: 1 };
    const first = await success("list_limit_orders", args);
    expect(first).toMatchObject({ total: 2, next_offset: 1 });
    expect(first.orders[0]).toMatchObject({ token_id: UINT256_MAX, sell_token: NATIVE });
    const calls = (await artifact(first.read_calls_reference, "read_calls")).calls;
    expect(calls.map((call: Json) => call.id)).toEqual([first.orders[0].owner_call_id, first.orders[0].info_call_id]);
    const second = await success("list_limit_orders", { ...args, offset: first.next_offset });
    expect(second.next_offset).toBeNull();
    expect(second.orders[0].sell_token).toBe(USDC_BASE);
    orders = [];
    const empty = await success("list_limit_orders", args);
    expect(empty.orders).toEqual([]);
    expect(empty.read_calls_reference).toBeUndefined();
    const direct = await success("get_limit_order", order);
    expect(direct.token_id).toBe(UINT256_MAX);
    const reads = await artifact(direct.read_calls_reference, "read_calls");
    expect(reads.calls.map((call: Json) => call.data)).toEqual(calls.map((call: Json) => call.data));
  });

  for (const action of ["cancel", "collection"]) {
    it(`prepares ${action} with owner and state checks, no allowance or arbitrary recipient`, async () => {
      const result = await success(`prepare_limit_order_${action}`, { ...order, sender: OWNER });
      const reads = await artifact(result.onchain_validation.read_calls_reference, "read_calls");
      expect(reads.calls.map((call: Json) => call.id)).toEqual(["owner", "info"]);
      expect(result.details.recipient).toBe(OWNER);
      const plan = await artifact(result.execution_plan_reference, "execution_plan");
      expect(plan.ordered_steps).toHaveLength(1);
      const tx = plan.ordered_steps[0].transaction;
      expect(tx).toMatchObject({ to: LIMIT_ORDER_MANAGER, value: "0" });
      const decoded = decodeFunctionData({ abi: LIMIT_ORDER_MANAGER_ABI, data: tx.data });
      expect(decoded.functionName).toBe(action === "cancel" ? "cancel" : "collect");
      expect(decoded.args).toEqual([BigInt(UINT256_MAX), NATIVE, USDC_BASE, false, OWNER]);
    });
  }

  it("rejects bad inputs before any upstream or wallet action", async () => {
    const upstream = mockUpstream(() => { throw new Error("unexpected upstream"); });
    const invalid: [string, Json, string][] = [
      ["list_limit_orders", { chain_id: "1" }, "owner"],
      ["list_limit_orders", { chain_id: 4326, owner: OWNER }, "unsupported_chain"],
      ["list_limit_orders", { chain_id: 1, owner: NATIVE }, "owner"],
      ["list_limit_orders", { chain_id: 1, owner: OWNER, limit: 11 }, "limit"],
      ["get_limit_order_book", { ...pair, min_level: 1, max_level: 0 }, "min_level"],
      ["get_limit_order_book", { ...pair, depth: 0 }, "depth"],
      ["get_limit_order", { ...order, token_id: "0x1" + "0".repeat(64) }, "token_id"],
      ["quote_limit_order", { ...terms, sell_amount: "0" }, "sell_amount"],
      ["quote_limit_order", { ...terms, level: 887229 }, "level"],
      ["quote_limit_order", { ...terms, sell_amount: (1n << 112n).toString() }, "sell_amount"],
      ["quote_limit_order", pair, "min_buy_amount"],
      ["quote_limit_order_fill", { ...terms, start_level: -1 }, "start_level"],
      ["prepare_limit_order", { ...terms, sender: OWNER }, "best_opposing_level"],
      ["prepare_limit_order", { ...place, best_opposing_level: 0 }, "crossing_order"],
      ["prepare_limit_order", { ...place, min_buy_amount: "10001" }, "limit_below_minimum"],
      ["prepare_limit_order", { ...place, buy_token: NATIVE }, "buy_token"],
      ["prepare_limit_order_fill", { ...fill, quote_result: { ...quote, calculated_token: OWNER } }, "quote_mismatch"],
      ["prepare_limit_order_fill", { ...fill, quote_result: { ...quote, specified_amount: "10001" } }, "specified_amount"],
      ["prepare_limit_order_fill", { ...fill, min_buy_amount: "10000", quote_result: { ...quote, calculated_amount: "5999" } }, "fill_below_minimum"],
      ["prepare_limit_order_cancel", { ...order, sender: OWNER, recipient: RECIPIENT }, "recipient"],
      ["prepare_limit_order_collection", { ...order, sender: NATIVE }, "sender"],
    ];
    for (const [tool, args, detail] of invalid) {
      const failure = await callTool(path, tool, args);
      expect(failure.isError, tool + " " + detail).toBe(true);
      expect(JSON.stringify(failure)).toContain(detail);
      expect(failure.structuredContent?.execution_plan_reference).toBeUndefined();
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns sanitized index errors, invalid responses and timeouts", async () => {
    const args = { chain_id: 1, owner: OWNER };
    const failures: [() => Response, string][] = [
      [() => new Response(env.ZERO_X_API_KEY, { status: 503 }), "upstream_error"],
      [() => Response.json({ orders: [{ ...indexed, manager: OWNER }] }), "invalid_upstream_response"],
      [() => new Response(env.ZERO_X_API_KEY), "invalid_upstream_response"],
      [() => { throw new DOMException(env.ZERO_X_API_KEY, "TimeoutError"); }, "upstream_timeout"],
    ];
    for (const [handler, code] of failures) {
      const upstream = mockUpstream(handler);
      const result = await callTool(path, "list_limit_orders", args);
      upstream.mockRestore();
      expect(result.isError).toBe(true);
      expect(googleTextResult(result).error.code).toBe(code);
      expect(JSON.stringify(result)).not.toContain(env.ZERO_X_API_KEY);
      expect(result.structuredContent!.error.message).toContain("Retry");
    }
  });

  it("retains the Elysium wallet support notice", async () => {
    const result = await success("prepare_limit_order", { ...place, chain_id: "99901" });
    expect(result.wallet_support).toMatchObject([{ chain_id: "99901", cloud_wallet_supported: false }]);
  });
});

describe("Ekubo price and DCA history at the MCP boundary", () => {
  const chart = "get_pair_ohlc";
  const history = "get_twamm_orders_by_owner";
  const core = "/mcp/ekubo";
  const advanced = "/mcp/ekubo-advanced";
  const combined = "/mcp?protocols=ekubo+ekubo-advanced";
  const start = 1_728_000_000;
  const pair = { chain_id: "0x2105", base_token: NATIVE, quote_token: USDC_BASE };
  const holder = { owner: OWNER, chain_id: "1" };
  const managers = [
    ["v2", "0xae1430e3e089794beacba260657fcd0f0967c18a"],
    ["v3", "0x3325428adb409c239e88ca472f50b0efe00e98b4"],
  ] as const;
  const tokens = [
    { chain_id: "0x2105", address: "0x0", decimals: 18 },
    { chain_id: "0x2105", address: USDC_BASE, decimals: 6, multiplier: "0.5" },
  ];
  const part = {
    key: { sell_token: OWNER, buy_token: "0x0", fee: "0x1", start_time: start, end_time: start + 2048 },
    sale_rate: "21", total_amount_sold: "9007199254740993", total_proceeds_withdrawn: null,
    last_collect_proceeds: null, amount_sold_checkpoint: "0", amount_sold_checkpoint_time: start,
  };

  async function success(path: string, name: string, args: Json) {
    const result = await callTool(path, name, args);
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    return googleTextResult(result);
  }

  it("keeps charts in core and DCA history with the advanced DCA actions", async () => {
    for (const path of [core, advanced, combined, "/mcp"]) {
      const tools = await listTools(path);
      for (const [name, hidden] of [[chart, advanced], [history, core]]) {
        const tool = tools.find((entry) => entry.name === name);
        if (path === hidden) {
          expect(tool).toBeUndefined();
          continue;
        }
        if (!tool) throw new Error(`Missing ${name} on ${path}`);
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.inputSchema.required).toEqual(name === chart
          ? ["chain_id", "base_token", "quote_token"] : ["chain_id", "owner"]);
        expect(tool.inputSchema.properties.page_size.maximum).toBe(name === chart ? 120 : 50);
        expect(tool.outputSchema?.type).toBe("object");
      }
    }
  });

  it("paginates scaled pair prices back to an empty bucket and keeps exact raw volume", async () => {
    mockUpstream((input, init) => {
      const url = new URL(input);
      if (url.pathname === "/tokens/batch") return Response.json(tokens);
      expect(url.pathname).toBe(`/price/8453/${NATIVE}/${USDC_BASE}/ohlc`);
      expect(init?.redirect).toBe("manual");
      const from = Number(url.searchParams.get("start"));
      const end = Number(url.searchParams.get("end"));
      return Response.json({
        start: from * 1000, end: end * 1000, interval: 3600, timestamp: end * 1000,
        base_token: "0x0", quote_token: USDC_BASE,
        data: from === start ? [] : [{
          start: new Date(from * 1000).toISOString(),
          open: 2e-9, high: 3e-9, low: 1e-9, close: 2.5e-9,
          volume_base: "1000000000000000001", volume_quote: "5000000000", swap_count: 8,
        }],
      });
    });
    const args = { ...pair, page_size: 1, start, end: start + 7200 };
    const latest = await success(core, chart, args);
    expect(latest).toMatchObject({
      chain_id: "8453", start: start + 3600, end: args.end, next_end: start + 3600,
      candles: [{
        close: "0.0000000025", volume_base: "1000000000000000001",
        display: { close: "1250", volume_base: "1.000000000000000001", volume_quote: "2500" },
      }],
    });
    expect(await success(combined, chart, { ...args, end: latest.next_end }))
      .toMatchObject({ start, end: latest.next_end, candles: [], next_end: null });
  });

  it("hands the original contract and key from each DCA page to pending reads, collection and stop", async () => {
    mockUpstream((input, init) => {
      const url = new URL(input);
      expect(url.pathname).toBe(`/twap/orders/${OWNER}`);
      expect(init?.redirect).toBe("manual");
      const page = Number(url.searchParams.get("page"));
      expect(Object.fromEntries(url.searchParams)).toEqual({
        page: String(page), pageSize: "1", chainId: "1", state: "opened",
      });
      return Response.json({
        orders: [{ chain_id: "0x1", nft_address: managers[page - 1][1], token_id: UINT256_MAX, orders: [part] }],
        pagination: { page, pageSize: 1, totalItems: 2, totalPages: 2 },
      });
    });
    let page: number | null = 1;
    for (const [version, address] of managers) {
      const result = await success(advanced, history, { ...holder, state: "opened", page_size: 1, page });
      page = result.pagination.next_page;
      expect(page).toBe(version === "v2" ? 2 : null);
      const [order] = result.orders;
      expect(order).toMatchObject({ manager_version: version, state: "opened", token_id: UINT256_MAX });
      expect(order.orders_address.toLowerCase()).toBe(address);
      const [split] = order.orders;
      expect(split).toMatchObject({ indexed_sale_rate: "21", total_amount_sold: part.total_amount_sold });
      const reads = await artifact(result.current_state_reads[0].read_calls_reference, "read_calls");
      expect(reads).toMatchObject({
        chain_id: "1", block_parameter: "pending",
        calls: [
          { id: order.owner_call_id, to: order.orders_address, decode: { function_name: "ownerOf" } },
          { id: split.state_call_id, to: order.orders_address, decode: { function_name: "executeVirtualOrdersAndGetCurrentOrderInfo" } },
        ],
      });
      const args = { chain_id: "1", sender: OWNER, token_id: order.token_id, orders_address: order.orders_address };
      const collect = await success(combined, "prepare_twamm_order_collection", { ...args, order_keys: [split.order_key] });
      const collection = await artifact(collect.execution_plan_reference, "execution_plan");
      expect(collection.ordered_steps).toHaveLength(1);
      const stop = {
        ...args, pending_timestamp: String(start + 256),
        orders: [{ order_key: split.order_key, end_time: split.end_time, sale_rate: "17" }],
      };
      const prepared = await success(advanced, "prepare_twamm_order_stop", stop);
      expect(prepared).toMatchObject({ wallet_validation_required: true, details: { manager_version: version } });
      expect(collect.details.refund_note).toBeUndefined();
      if (version === "v2") expect(prepared.details.refund_note).toContain("rounded up");
      else expect(prepared.details.refund_note).toBeUndefined();
      const ref = prepared.execution_plan_reference;
      const plan = await artifact(ref, "execution_plan");
      expect(plan.ordered_steps).toHaveLength(2);
      expect(plan.ordered_steps[0].transaction).toEqual(collection.ordered_steps[0].transaction);
      const tx = plan.ordered_steps[1].transaction;
      expect(tx).toMatchObject({ from: OWNER, to: order.orders_address, value: "0" });
      expect(tx.data.endsWith("11".padStart(64, "0"))).toBe(true);
      const id = ref.url.split("/artifact/")[1];
      store.entries.get(`artifact/${id}`)!.uploaded = new Date(Date.now() - (ARTIFACT_TTL_SECONDS + 1) * 1000);
      expect((await fetchArtifact(ref.url)).status).toBe(404);
      const fresh = await success(advanced, "prepare_twamm_order_stop", stop);
      expect(fresh.plan_id).toBe(prepared.plan_id);
      expect(fresh.execution_plan_reference.url).not.toBe(ref.url);
      expect(await artifact(fresh.execution_plan_reference, "execution_plan")).toEqual(plan);
    }
  });

  it("follows the split cursor before advancing the NFT page", async () => {
    const orders = Array.from({ length: 101 }, (_, fee) => ({
      ...part, key: { ...part.key, fee: String(fee) },
    }));
    mockUpstream(() => Response.json({
      orders: [{ chain_id: "0x1", nft_address: managers[1][1], token_id: "1", orders }],
      pagination: { page: 1, pageSize: 1, totalItems: 2, totalPages: 2 },
    }));
    const args = { ...holder, page_size: 1 };
    const result = await success(advanced, history, args);
    expect(result.pagination).toMatchObject({ next_page: null, next_split_offset: 100 });
    expect(result.orders[0].orders).toHaveLength(100);
    const next = await success(advanced, history, { ...args, split_offset: result.pagination.next_split_offset });
    expect(next.pagination).toMatchObject({ next_page: 2, next_split_offset: null });
    expect(next.orders[0].orders).toHaveLength(1);
    expect(next.orders[0].orders[0].fee).toBe("0");
    const reads = await artifact(next.current_state_reads[0].read_calls_reference, "read_calls");
    expect(reads.calls).toHaveLength(2);
    expect(reads.calls[1].id).toBe(next.orders[0].orders[0].state_call_id);
  });

  it("returns empty history without an artifact for a later page", async () => {
    mockUpstream(() => Response.json({
      orders: [], pagination: { page: 7, pageSize: 50, totalItems: 0, totalPages: 0 },
    }));
    const result = await success("/mcp", history, { ...holder, page: 7, page_size: 50 });
    expect(result).toMatchObject({ state: "all", orders: [], pagination: { next_page: null }, current_state_reads: [] });
  });

  it("rejects invalid fields, unsupported chains and unavailable deployments locally", async () => {
    const upstream = mockUpstream(() => { throw new Error("Unexpected request"); });
    const cases: [string, Json, string][] = [
      [chart, { base_token: NATIVE, quote_token: USDC_BASE }, "chain_id"],
      [chart, { ...pair, quote_token: NATIVE }, "quote_token"],
      [chart, { ...pair, base_token: "bad" }, "base_token"],
      [chart, { ...pair, chain_id: 11155111 }, "unsupported_chain"],
      [chart, { ...pair, page_size: 121 }, "page_size"],
      [chart, { ...pair, interval_seconds: 59 }, "interval_seconds"],
      [chart, { ...pair, start, end: start }, "start"],
      [history, { chain_id: "1" }, "owner"],
      [history, { ...holder, owner: NATIVE }, "owner"],
      [history, { ...holder, owner: "0x1" }, "owner"],
      [history, { ...holder, chain_id: "11155111" }, "unsupported_chain"],
      [history, { ...holder, state: "pending" }, "state"],
      [history, { ...holder, page_size: 51 }, "page_size"],
      [history, { ...holder, page: 0 }, "page"],
      [history, { ...holder, split_offset: -1 }, "split_offset"],
      ["prepare_twamm_order", {
        chain_id: "12345", sender: OWNER, sell_token: NATIVE, buy_token: OWNER, pending_timestamp: "1000",
        orders: [{ fee: "1", start_time: "1024", end_time: "2048", amount: "10000" }],
      }, "unsupported_chain"],
      ["prepare_twamm_order_collection", {
        chain_id: "8453", sender: OWNER, token_id: "1", orders_address: managers[0][1],
        order_keys: [{ token0: NATIVE, token1: OWNER, config: `0x${"00".repeat(31)}01` }],
      }, "unsupported_orders_manager"],
    ];
    for (const [tool, args, field] of cases) {
      const result = await callTool(combined, tool, args);
      expect(result.isError, tool + " " + field).toBe(true);
      expect(JSON.stringify(result)).toContain(field);
      expect(result.structuredContent?.execution_plan_reference).toBeUndefined();
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not follow history redirects or disclose failed API responses", async () => {
    const failures: [() => Response, string][] = [
      [() => Response.redirect("https://redirect.test/" + env.ZERO_X_API_KEY), "upstream_error"],
      [() => new Response(env.ZERO_X_API_KEY, { status: 502 }), "upstream_error"],
      [() => new Response(env.ZERO_X_API_KEY), "invalid_upstream_response"],
      [() => Response.json({ unexpected: env.ZERO_X_API_KEY }), "invalid_upstream_response"],
      [() => { throw new DOMException(env.ZERO_X_API_KEY, "TimeoutError"); }, "upstream_timeout"],
    ];
    for (const [handler, code] of failures) {
      const upstream = mockUpstream((url) =>
        new URL(url).pathname === "/tokens/batch" ? Response.json(tokens) : handler());
      for (const [tool, args] of [[history, holder], [chart, pair]] as const) {
        const result = await callTool(combined, tool, args);
        expect(result.isError).toBe(true);
        expect(googleTextResult(result).error.code).toBe(code);
        expect(result.structuredContent?.error.message).toContain("Retry");
        expect(JSON.stringify(result)).not.toContain(env.ZERO_X_API_KEY);
      }
      upstream.mockRestore();
    }
  });
});

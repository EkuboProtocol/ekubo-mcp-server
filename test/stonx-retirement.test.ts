import { toFunctionSelector } from "viem";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import worker from "../src/index.js";
import { derivePoolId } from "../src/pools.js";
import { PROTOCOLS, protocolMcpPath } from "../src/protocols.js";
import { fakeArtifactStore } from "./fake-r2.js";

const origin = "https://mcp.ekubo.org";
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
  ALLOWED_ORIGINS: origin,
};
const context = {} as ExecutionContext;
const owner = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const veToken = "0x9d7008E169D040B6c0140eb92E7cA82B12643497";
const extension = "0xD18685a514E59b06d59824e16Db07e73345d9953";
const lpManager = "0xdA38ac72CE7220c4dd7719d114ef94eDadb8f068";
const retiredContracts = [
  veToken,
  extension,
  lpManager,
  "0x1D834b70c33FAceBdB05af3C9C78da396f5d0E26",
  "0x61F03754b1c7A7F0E584FD8869c00Ba898ab888d",
];
const retiredTools = [
  "get_ve33_allocations",
  "prepare_ve33_claim_all_fees",
  "prepare_ve33_claim_fees",
  "prepare_ve33_clear_vote",
  "prepare_ve33_extend",
  "prepare_ve33_increase_stake",
  "prepare_ve33_merge",
  "prepare_ve33_reallocation",
  "prepare_ve33_reinvest",
  "prepare_ve33_split",
  "prepare_ve33_stake",
  "prepare_ve33_vote",
  "prepare_ve33_withdraw",
];
const staleGuidance = /\b(?:get_ve33_\w+|prepare_ve33_\w+|ve33_workflow_resource|ve33-workflow|ve33_emission_state|ve33_pools)\b/i;
const ekuboFacets = [
  "/mcp",
  "/mcp/ekubo",
  "/mcp/ekubo-advanced",
  "/mcp?protocols=ekubo",
  "/mcp?protocols=ekubo+ekubo-advanced",
  "/mcp?protocols=ekubo-advanced,ekubo",
  "/mcp?protocols=ekubo&protocols=ekubo-advanced",
  "/mcp?protocols=ekubo%2Buniswap",
];
const allMcpPaths = [...new Set([...ekuboFacets, ...PROTOCOLS.map((p) => protocolMcpPath(p.slug))])];
const workflow = "ekubo://docs/ve33-workflow";

let upstream: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
afterEach(() => {
  upstream?.mockRestore();
  upstream = undefined;
});

function mockUpstream(handler: (url: string) => Response) {
  upstream = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) =>
    handler(String(input))) as typeof fetch);
  return upstream;
}

function forbidUpstream() {
  return mockUpstream(() => {
    throw new Error("Retired requests must not reach an upstream");
  });
}

function request(path: string, init?: RequestInit) {
  return worker.fetch(new Request(`${origin}${path}`, init), env, context);
}

async function rpc(path: string, method: string, params: Record<string, unknown> = {}) {
  const response = await request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").find((line) => line.startsWith("data:"))?.slice(5)
    : body;
  return JSON.parse(data ?? "");
}

function expectResourceNotFound(body: Awaited<ReturnType<typeof rpc>>) {
  expect(body.result).toBeUndefined();
  expect(body.error.code).toBe(-32602);
  expect(body.error.message).toContain("Resource not found");
  expect(body.error.data?.uri).toBeString();
}

describe("STONX retirement at the Worker boundary", () => {
  for (const path of allMcpPaths) {
    it(`${path} neither advertises nor dispatches a retired tool`, async () => {
      const fetchMock = forbidUpstream();
      const stored = store.entries.size;
      const initialized = await rpc(path, "initialize", {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "stonx-retirement-test", version: "1" },
      });
      expect(initialized.result.instructions).not.toMatch(staleGuidance);
      const tools = (await rpc(path, "tools/list")).result.tools;
      expect(tools.length).toBeGreaterThan(0);
      expect(JSON.stringify(tools)).not.toMatch(staleGuidance);
      expect(JSON.stringify((await rpc(path, "resources/list")).result)).not.toMatch(staleGuidance);
      expectResourceNotFound(await rpc(path, "resources/read", { uri: workflow }));
      for (const name of retiredTools) {
        for (const args of [undefined, {}, { chain_id: 4663, owner: "not-an-address" }, { chain_id: "4663", ve_token: veToken, owner, sender: owner }]) {
          const body = await rpc(path, "tools/call", { name, arguments: args });
          expect(body.result).toBeUndefined();
          expect(body.error.code).toBe(-32602);
          expect(body.error.message).toContain(name);
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.entries.size).toBe(stored);
    });
  }

  for (const path of ["/mcp", "/mcp/ekubo", "/mcp?protocols=ekubo+ekubo-advanced"]) {
    it(`${path} removes STONX deployment resources but retains general contract reads`, async () => {
      const fetchMock = forbidUpstream();
      const directory = await rpc(path, "resources/read", { uri: "ekubo://contracts/evm" });
      expect(directory.result.contents).toHaveLength(1);
      const templates = await rpc(path, "resources/templates/list");
      expect(templates.result.resourceTemplates.map((item: { uriTemplate: string }) => item.uriTemplate)).toContain("ekubo://contracts/evm/{chain_id}/{address}");
      for (const chain of ["4663", "46630"]) {
        const chainUri = `ekubo://contracts/evm/${chain}`;
        const result = await rpc(path, "resources/read", { uri: chainUri });
        const text = result.result.contents[0].text as string;
        expect(text).toContain("Core");
        for (const address of retiredContracts) {
          expect(text.toLowerCase()).not.toContain(address.toLowerCase());
          for (const alias of [address, address.toLowerCase()]) {
            expectResourceNotFound(await rpc(path, "resources/read", { uri: `${chainUri}/${alias}` }));
          }
          const completed = await rpc(path, "completion/complete", {
            ref: { type: "ref/resource", uri: "ekubo://contracts/evm/{chain_id}/{address}" },
            argument: { name: "address", value: address },
            context: { arguments: { chain_id: chain } },
          });
          expect(completed.result.completion.values).toEqual([]);
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it("removes retired references from HTTP discovery, including both server-card aliases", async () => {
    const fetchMock = forbidUpstream();
    for (const path of [
      "/", "/tools", "/llms.txt", "/openapi.json",
      "/.well-known/mcp.json", "/.well-known/mcp/server-card.json",
      "/tools?protocols=ekubo+ekubo-advanced", "/tools?protocols=ekubo%2Buniswap",
      ...PROTOCOLS.map((p) => `/tools?protocol=${p.slug}`),
    ]) {
      const response = await request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(staleGuidance);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("projects the upstream OpenAPI resource without STONX paths or fields", async () => {
    const uri = "https://prod-api.ekubo.org/openapi.json";
    const position = {
      type: "object",
      properties: {
        liquidity: { type: "string" },
        ve33_fees0_24h: { type: "string" },
        stonx_emissions: { type: "string" },
      },
      required: ["liquidity", "ve33_fees0_24h", "stonx_emissions"],
    };
    const standard = { type: "object", properties: { liquidity: { type: "string" } }, required: ["liquidity"] };
    const spec = {
      openapi: "3.1.0",
      paths: {
        "/positions/{owner}": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Position" } } } } } } },
        "/ve33/{extension}/pools": {},
        "/ve33/{extension}/voters": {},
        "/ve33/{veToken}/{owner}": {},
      },
      components: { schemas: { Position: position, Nested: { type: "array", items: position } } },
    };
    const fetchMock = mockUpstream((url) => {
      expect(url).toBe(uri);
      return Response.json(spec);
    });

    for (const path of ["/mcp", "/mcp?protocols=ekubo+ekubo-advanced"]) {
      const body = await rpc(path, "resources/read", { uri });
      expect(body.error).toBeUndefined();
      const resource = body.result.contents[0];
      expect(resource.uri).toBe(uri);
      expect(JSON.parse(resource.text)).toEqual({
        openapi: "3.1.0",
        paths: { "/positions/{owner}": spec.paths["/positions/{owner}"] },
        components: { schemas: { Position: standard, Nested: { type: "array", items: standard } } },
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not proxy retired routes or turn them into direct HTTP resources", async () => {
    const fetchMock = forbidUpstream();
    for (const path of [
      `/ve33/${veToken}/${owner}?chainId=4663`,
      `/ve33/${extension}/pools?chainId=4663`,
      `/ve33/${extension}/voters?chainId=4663`,
      `/ve33/v1/allocations/${owner}`,
      "/docs/ve33-workflow", "/docs/ve33-workflow.md",
      `/contracts/evm/4663/${veToken}`, `/contracts/evm/4663/${lpManager}`,
    ]) {
      const response = await request(path);
      expect(response.status).toBe(404);
      expect((await response.json() as { error: { code: string } }).error.code).toBe("route_not_found");
      expect((await request(path, { method: "HEAD" })).status).toBe(404);
      expect((await request(path, { method: "POST" })).status).toBe(405);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists ordinary and leftover Ve33 positions, building reads only for valid managers", async () => {
    const standard = {
      id: "0x2a",
      chain_id: "0x1237",
      positions_address: "0x02D9876A21AF7545f8632C3af76eC90b5ad4b66D",
      owner,
      pool_key: {
        token0: "0x0000000000000000000000000000000000000000",
        token1: recipient,
        fee: "0x0",
        tick_spacing: "0x400",
        extension: "0x0000000000000000000000000000000000000000",
      },
      bounds: { lower: -1024, upper: 1024 },
      liquidity: "1",
      pool_state: { sqrt_ratio: "1", tick: 0, liquidity: "1" },
    };
    const pagination = { page: 1, pageSize: 50, totalPages: 1, totalItems: 3 };
    const fetchMock = mockUpstream((url) => {
      if (url.startsWith("https://api.test/tokens/batch?")) return Response.json([]);
      expect(url).toBe(`https://api.test/positions/${owner}?chainId=4663&pageSize=50&page=1`);
      return Response.json({
        pagination,
        data: [
          standard,
          { ...standard, id: "0x2b", positions_address: lpManager.toLowerCase() },
          { ...standard, id: "0x2c", pool_key: { ...standard.pool_key, extension } },
          { ...standard, id: "0x2d", positions_address: lpManager.toLowerCase(), pool_key: { ...standard.pool_key, extension } },
        ],
      });
    });
    const body = await rpc("/mcp?protocols=ekubo+ekubo-advanced", "tools/call", {
      name: "get_positions_by_owner",
      arguments: { chain_id: "4663", owner },
    });
    expect(body.result.isError).not.toBe(true);
    const data = body.result.structuredContent;
    expect(data.pagination).toEqual(pagination);
    expect(data.positions.map((position: { id: string }) => position.id)).toEqual(["0x2a", "0x2b", "0x2c", "0x2d"]);
    for (const index of [1, 2]) {
      expect(data.positions[index].current_state).toMatchObject({ available: false, reason: "unsupported_stonx_lp" });
    }
    expect(data.positions[3].current_state).toMatchObject({
      available: true,
      manager_version: "ve33_positions_v3",
      retired_stonx_lp: { withdraw_only: true },
    });
    const reference = data.current_state_reads[0].read_calls_reference;
    const artifact = await worker.fetch(new Request(reference.url), env, context);
    expect(artifact.status).toBe(200);
    expect((await artifact.json() as { calls: { id: string }[] }).calls.map((call) => call.id)).toEqual([
      data.positions[0].current_state.state_call_id,
      data.positions[3].current_state.state_call_id,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects canonical LP pool initialization and deposits before lookup or artifact creation", async () => {
    const fetchMock = forbidUpstream();
    const stored = store.entries.size;
    const { pool_key } = derivePoolId({
      token0: "0x0000000000000000000000000000000000000000", token1: recipient,
      extension, fee: "1", tickSpacing: 1,
    });
    const base = { chain_id: "4663", sender: owner, core_address: "0x00000000000014aA86C5d3c41765bb24e11bd701", pool_key, initial_tick: 0 };
    const deposit = { ...base, pool_initialized: false, tick_lower: -10, tick_upper: 10, max_amount0: "1", max_amount1: "1", slippage_bps: 10 };
    const calls = [
      ["prepare_pool_initialization", base],
      ["prepare_lp_position_deposit", { ...deposit, mode: "mint_new" }],
      ["prepare_lp_position_deposit", { ...deposit, mode: "add_liquidity", token_id: "42", pool_initialized: true }],
    ] as const;
    for (const [name, args] of calls) {
      const body = await rpc("/mcp?protocols=ekubo+ekubo-advanced", "tools/call", { name, arguments: args });
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent.error).toMatchObject({ code: "unsupported_stonx_lp" });
      expect(body.result.structuredContent.error.message).toContain("pool_key.config");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.entries.size).toBe(stored);
  });

  it("rejects canonical LP manager claims and transfers before lookup or artifact creation", async () => {
    const fetchMock = forbidUpstream();
    const stored = store.entries.size;
    const position = { positions_address: lpManager, token_id: "42" };
    const calls = [
      ["prepare_lp_position_earnings_claim", { sender: owner, ...position }],
      ["prepare_lp_position_transfer", { sender: owner, recipient, ...position }],
    ] as const;
    for (const chain_id of ["4663", "46630"]) {
      for (const [name, args] of calls) {
        const body = await rpc("/mcp?protocols=ekubo+ekubo-advanced", "tools/call", { name, arguments: { chain_id, ...args } });
        expect(body.result.isError).toBe(true);
        expect(body.result.structuredContent.error).toMatchObject({ code: "unsupported_stonx_lp" });
        expect(body.result.structuredContent.error.message).toContain("positions_address");
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.entries.size).toBe(stored);
  });

  it("prepares a principal-only withdrawal of a leftover Ve33 LP position", async () => {
    const leftover = {
      id: "0x2a",
      chain_id: "0x1237",
      positions_address: lpManager.toLowerCase(),
      owner,
      pool_key: {
        token0: "0x0000000000000000000000000000000000000000",
        token1: recipient,
        fee: "0x0",
        tick_spacing: "0x400",
        extension,
        stableswap_params: null,
      },
      bounds: { lower: -1024, upper: 1024 },
      liquidity: "5",
    };
    mockUpstream((url) => url.startsWith("https://api.test/tokens/batch?")
      ? Response.json([])
      : Response.json({ data: [leftover], pagination: { totalPages: 1 } }));
    const body = await rpc("/mcp?protocols=ekubo+ekubo-advanced", "tools/call", {
      name: "prepare_lp_position_withdraw",
      arguments: { chain_id: "4663", sender: owner, withdrawals: [{ positions_address: lpManager, token_id: "42", liquidity: "5" }] },
    });
    expect(body.result.isError).not.toBe(true);
    const plan = body.result.structuredContent;
    expect(plan.execution_plan_reference).toBeDefined();
    const artifact = await worker.fetch(new Request(plan.execution_plan_reference.url), env, context);
    expect(artifact.status).toBe(200);
    const stored = await artifact.json() as { ordered_steps: { transaction: { to: string; data: string } }[] };
    expect(stored.ordered_steps).toHaveLength(1);
    expect(stored.ordered_steps[0].transaction.to.toLowerCase()).toBe(lpManager.toLowerCase());
    // Ve33Positions.withdraw(uint256,(address,address,bytes32),int32,int32,uint128,address)
    expect(stored.ordered_steps[0].transaction.data.slice(0, 10)).toBe(
      toFunctionSelector("withdraw(uint256,(address,address,bytes32),int32,int32,uint128,address)"),
    );
  });
});

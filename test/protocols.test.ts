import { describe, expect, it } from "bun:test";
import { fakeArtifactStore } from "./fake-r2.js";
import worker from "../src/index.js";
import openapi from "../openapi.json";
import { bundledToolCatalog, hostedToolCatalog, publicToolCatalog, serverInstructions } from "../src/server.js";
import {
  ALL_PROTOCOLS,
  ALL_PROTOCOLS_MCP_PATH,
  facetMcpUrl,
  matchMcpRoute,
  parseProtocolFacet,
  PROTOCOL_SLUGS,
  PROTOCOLS,
  protocolMcpPath,
  toolProtocol,
} from "../src/protocols.js";
import { PROTOCOL_SKILLS } from "../src/protocol-skills.js";
import { MCP_TOOL_CATALOG_REVISION } from "../src/version.js";
import { QUOTE_JURISDICTION_NOTICE_V2 } from "../src/token-restrictions.js";
import expectedInstructions from "./fixtures/server-instructions.txt" with { type: "text" };

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "zero-x-test-key",
  ACROSS_API_KEY: "across-test-key",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
  ALLOWED_ORIGINS: "https://mcp.ekubo.org",
};
const context = {} as unknown as ExecutionContext;

const mcpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  host: "mcp.ekubo.org",
  origin: "https://mcp.ekubo.org",
  "mcp-protocol-version": "2025-11-25",
};

async function mcpJson(response: Response): Promise<unknown> {
  const body = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    return JSON.parse(body);
  }
  const data = body
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  if (data === undefined) throw new Error(`MCP stream had no data: ${body}`);
  return JSON.parse(data);
}

async function mcpCall(
  path: string,
  method: string,
  id: number,
  params: Record<string, unknown> = {},
) {
  const response = await worker.fetch(
    new Request(`https://mcp.ekubo.org${path}`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
    env,
    context,
  );
  expect(response.status).toBe(200);
  return mcpJson(response);
}

async function listedTools(path: string): Promise<string[]> {
  const listed = (await mcpCall(path, "tools/list", 2)) as {
    result: { tools: { name: string }[] };
  };
  return listed.result.tools.map((tool) => tool.name);
}

async function listedResourceUris(path: string): Promise<string[]> {
  const listed = (await mcpCall(path, "resources/list", 3)) as {
    result: { resources: { uri: string }[] };
  };
  return listed.result.resources.map((resource) => resource.uri);
}

async function serverInfo(path: string) {
  const initialized = (await mcpCall(path, "initialize", 1, {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "ekubo-test", version: "1.0.0" },
  })) as {
    result: {
      instructions: string;
      serverInfo: { name: string; title?: string };
    };
  };
  return initialized.result;
}

describe("Protocol partition", () => {
  it("covers every catalog tool exactly once", () => {
    const assigned = PROTOCOLS.flatMap((protocol) => protocol.tools);
    expect(new Set(assigned).size).toBe(assigned.length);
    expect([...assigned].sort()).toEqual(
      hostedToolCatalog.map((tool) => tool.name).sort(),
    );
  });

  it("assigns every protocol a slug that is also its endpoint path", () => {
    expect(PROTOCOLS.map((protocol) => protocol.slug)).toEqual([
      ...PROTOCOL_SLUGS,
    ]);
    for (const protocol of PROTOCOLS) {
      expect(protocolMcpPath(protocol.slug)).toBe(`/mcp/${protocol.slug}`);
    }
  });

  it("names only skills the repository actually ships", () => {
    const shipped = new Set<string>(PROTOCOL_SKILLS.map((skill) => skill.name));
    for (const protocol of PROTOCOLS) {
      if (protocol.skill === null) continue;
      expect(shipped.has(protocol.skill)).toBe(true);
    }
  });

  it("routes /mcp to every protocol and /mcp/<slug> to one", () => {
    const all = matchMcpRoute(ALL_PROTOCOLS_MCP_PATH);
    expect(all?.route).toBe("/mcp");
    expect([...(all !== null && "protocols" in all ? all.protocols : [])].sort()).toEqual(
      [...ALL_PROTOCOLS].sort(),
    );
    for (const protocol of PROTOCOLS) {
      const matched = matchMcpRoute(`/mcp/${protocol.slug}`);
      expect(matched?.route).toBe(`/mcp/${protocol.slug}`);
      expect([...(matched !== null && "protocols" in matched ? matched.protocols : [])]).toEqual([protocol.slug]);
    }
    for (const path of ["/mcps", "/mcp/", "/mcp/unknown", "/mcp/ekubo/x", "/"]) {
      expect(matchMcpRoute(path)).toBeNull();
    }
  });
});

describe("Per-protocol MCP endpoints", () => {
  it("keeps /mcp serving the whole catalog", async () => {
    expect(await listedTools("/mcp")).toEqual(
      bundledToolCatalog.map((tool) => tool.name),
    );
  });

  it("serves each protocol exactly its own tools", async () => {
    for (const protocol of PROTOCOLS) {
      const tools = await listedTools(protocolMcpPath(protocol.slug));
      expect(tools.sort()).toEqual([...protocol.tools].sort());
      for (const tool of tools) {
        expect(toolProtocol(tool)).toBe(protocol.slug);
      }
    }
  });

  it("partitions the catalog across the per-protocol endpoints", async () => {
    const served: string[] = [];
    for (const protocol of PROTOCOLS) {
      served.push(...(await listedTools(protocolMcpPath(protocol.slug))));
    }
    expect(new Set(served).size).toBe(served.length);
    expect(served.sort()).toEqual(hostedToolCatalog.map((tool) => tool.name).sort());
    expect((await listedTools("/mcp")).some((name) => name.startsWith("prepare_safe_"))).toBe(false);
  });

  it("names the server the same in its card and its initialize response", async () => {
    const initialized = (await serverInfo(ALL_PROTOCOLS_MCP_PATH)).serverInfo;
    for (const path of ["/.well-known/mcp.json", "/.well-known/mcp/server-card.json"]) {
      const card = (await (
        await worker.fetch(new Request(`https://mcp.ekubo.org${path}`), env, context)
      ).json()) as { serverInfo: { name: string; title: string } };
      expect(card.serverInfo.name).toBe(initialized.name);
      expect(card.serverInfo.title).toBe(initialized.title as string);
    }
  });

  it("identifies each single-protocol server distinctly", async () => {
    expect((await serverInfo("/mcp")).serverInfo.name).toBe("ekubo");
    for (const protocol of PROTOCOLS) {
      const info = await serverInfo(protocolMcpPath(protocol.slug));
      expect(info.serverInfo.name).toBe(
        protocol.slug.startsWith("ekubo") ? protocol.slug : `ekubo-${protocol.slug}`,
      );
      expect(info.serverInfo.title).toBe(protocol.title);
    }
  });

  it("offers a protocol only the skills it can read", async () => {
    for (const protocol of PROTOCOLS) {
      const uris = await listedResourceUris(protocolMcpPath(protocol.slug));
      expect(uris).toContain("ekubo://docs/execution-plan");
      for (const skill of PROTOCOL_SKILLS) {
        expect(uris.includes(`ekubo://skills/${skill.name}`)).toBe(
          protocol.skill === skill.name,
        );
      }
      expect(uris.includes("ekubo://docs/lp-position-workflow")).toBe(
        protocol.slug === "ekubo" || protocol.slug === "ekubo-advanced",
      );
    }
  });
});

describe("Ekubo core and advanced endpoints", () => {
  const advanced = [
    "list_pool_keys",
    "derive_pool_id",
    "decode_pool_config",
    "prepare_fix_pool_price",
    "prepare_pool_initialization",
    "prepare_oracle_capacity_expansion",
    "prepare_manual_pool_boost",
    "prepare_revenue_buybacks",
    "prepare_approval_revocations",
    "get_twamm_orders_by_owner",
    "prepare_twamm_order",
    "prepare_twamm_order_collection",
    "prepare_twamm_order_stop",
    "prepare_twamm_virtual_orders",
    "prepare_auction_create",
    "prepare_auction_complete",
    "prepare_auction_creator_proceeds",
  ];

  it("moves exactly the operator tools to /mcp/ekubo-advanced", async () => {
    expect((await listedTools("/mcp/ekubo-advanced")).sort()).toEqual([...advanced].sort());
    const core = await listedTools("/mcp/ekubo");
    for (const tool of [
      "get_quotes_with_plans",
      "get_token",
      "get_pair_ohlc",
      "get_positions_by_owner",
      "prepare_lp_position_deposit",
      "prepare_lp_position_withdraw",
      "prepare_lp_position_earnings_claim",
      "get_liquidity_opportunities",
      "prepare_transfers",
      "prepare_wrap_unwrap",
      "prepare_rewards_claim",
    ]) {
      expect(core).toContain(tool);
    }
    for (const tool of advanced) expect(core).not.toContain(tool);
  });

  it("tells each half which server holds the other", async () => {
    const core = (await serverInfo("/mcp/ekubo")).instructions;
    expect(core).toContain("add https://mcp.ekubo.org/mcp/ekubo-advanced");
    for (const topic of ["auctions", "TWAMM", "price fixes", "oracle capacity", "revenue buybacks", "approval revocations"]) {
      expect(core).toContain(topic);
    }
    const advancedText = (await serverInfo("/mcp/ekubo-advanced")).instructions;
    expect(advancedText).toContain("are on https://mcp.ekubo.org/mcp/ekubo; connect it too");
    expect(advancedText).toContain(QUOTE_JURISDICTION_NOTICE_V2);
    expect(advancedText).toContain("ekubo://docs/execution-plan");
    expect(advancedText).not.toContain("Routing:");
    expect(advancedText).not.toContain("Multi-step workflows:");
    expect((await serverInfo("/mcp")).instructions).not.toContain("list_pool_keys finds them");
  });
});

describe("Per-protocol server instructions", () => {
  it("serves the reviewed all-protocol instructions", async () => {
    const expected = expectedInstructions
      .replace("{{CATALOG_REVISION}}", MCP_TOOL_CATALOG_REVISION)
      .trimEnd();
    expect(serverInstructions(ALL_PROTOCOLS)).toBe(expected);
    expect((await serverInfo("/mcp")).instructions).toBe(expected);
  });

  it("leaves /mcp's instructions unchanged by the split", async () => {
    const instructions = (await serverInfo("/mcp")).instructions;
    expect(instructions).toBe(serverInstructions(ALL_PROTOCOLS));
    expect(instructions).toContain(
      "does not require exclusive routing",
    );
    expect(instructions).toContain(
      "Morpho, Sky, Lido, Merkl, and Aerodrome discovery follows the same no-proxy boundary",
    );
    expect(instructions).toContain(
      "LP positions move only through prepare_lp_position_transfer",
    );
    expect(instructions).not.toContain("Endpoint scope:");
  });

  it("drops the swap and LP guidance a satellite endpoint cannot follow", async () => {
    const sky = (await serverInfo("/mcp/sky")).instructions;
    expect(sky).toContain("Sky discovery follows the same no-proxy boundary");
    expect(sky).toContain("get_sky_savings_deployment");
    expect(sky).toContain("ekubo://skills/use-sky");
    expect(sky).not.toContain("get_quotes_with_plans");
    expect(sky).not.toContain("prepare_lp_position_transfer");
    expect(sky).not.toContain("get_ve33_allocations");
    expect(sky).not.toContain("ekubo://skills/use-morpho");
    expect(sky).toContain("ekubo://docs/execution-plan");
    expect(sky).toContain("read_calls_reference");
  });

  it("tells a single-protocol endpoint where the other tools live", async () => {
    for (const protocol of PROTOCOLS) {
      const instructions = (await serverInfo(protocolMcpPath(protocol.slug)))
        .instructions;
      expect(instructions).toContain("Endpoint scope:");
      expect(instructions).toContain(
        `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
      );
      expect(instructions).toContain("https://mcp.ekubo.org/mcp");
    }
  });

  it("states the catalog revision on every endpoint", async () => {
    for (const path of [
      "/mcp",
      ...PROTOCOLS.map((protocol) => protocolMcpPath(protocol.slug)),
    ]) {
      expect((await serverInfo(path)).instructions).toStartWith(
        "Tool catalog revision: ",
      );
    }
  });
});

describe("Per-protocol discovery documents", () => {
  it("advertises every endpoint from the root document", async () => {
    const response = await worker.fetch(
      new Request("https://mcp.ekubo.org/"),
      env,
      context,
    );
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      mcp_endpoint: string;
      mcp_endpoints: {
        all: { url: string; tool_count: number; protocols: string[] };
        by_protocol: { protocol: string; url: string; tool_count: number }[];
      };
    };
    expect(document.mcp_endpoint).toBe("https://mcp.ekubo.org/mcp");
    expect(document.mcp_endpoints.all.url).toBe("https://mcp.ekubo.org/mcp");
    expect(document.mcp_endpoints.all.tool_count).toBe(
      bundledToolCatalog.length,
    );
    expect(document.mcp_endpoints.all.protocols).toEqual([...ALL_PROTOCOLS]);
    expect(
      document.mcp_endpoints.by_protocol.map((entry) => entry.url),
    ).toEqual(
      PROTOCOLS.map(
        (protocol) => `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
      ),
    );
    expect(
      document.mcp_endpoints.by_protocol.reduce(
        (total, entry) => total + entry.tool_count,
        0,
      ),
    ).toBe(hostedToolCatalog.length);
  });

  it("advertises every endpoint from the well-known server card", async () => {
    for (const path of [
      "/.well-known/mcp.json",
      "/.well-known/mcp/server-card.json",
    ]) {
      const response = await worker.fetch(
        new Request(`https://mcp.ekubo.org${path}`),
        env,
        context,
      );
      expect(response.status).toBe(200);
      const card = (await response.json()) as {
        description: string;
        transport: { endpoint: string };
        "com.ekubo/protocolEndpoints": {
          protocol: string;
          endpoint: string;
          toolCount: number;
        }[];
      };
      expect(card.transport.endpoint).toBe("https://mcp.ekubo.org/mcp");
      const advertised = card["com.ekubo/protocolEndpoints"];
      expect(advertised.map((entry) => entry.protocol)).toEqual([
        ...PROTOCOL_SLUGS,
      ]);
      for (const protocol of PROTOCOLS) {
        const entry = advertised.find(
          (candidate) => candidate.protocol === protocol.slug,
        );
        expect(entry?.endpoint).toBe(
          `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
        );
        expect(entry?.toolCount).toBe(protocol.tools.length);
        expect(card.description).toContain(
          `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
        );
      }
    }
  });

  it("filters the tool catalog by protocol", async () => {
    for (const protocol of PROTOCOLS) {
      const response = await worker.fetch(
        new Request(`https://mcp.ekubo.org/tools?protocol=${protocol.slug}`),
        env,
        context,
      );
      expect(response.status).toBe(200);
      const document = (await response.json()) as {
        protocol: string;
        mcp_endpoint: string;
        tool_count: number;
        tools: { name: string; protocol: string }[];
      };
      expect(document.protocol).toBe(protocol.slug);
      expect(document.mcp_endpoint).toBe(
        `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
      );
      expect(document.tools.map((tool) => tool.name).sort()).toEqual(
        [...protocol.tools].sort(),
      );
      expect(document.tool_count).toBe(protocol.tools.length);
    }
  });

  it("refuses an unknown protocol filter rather than serving everything", async () => {
    const response = await worker.fetch(
      new Request("https://mcp.ekubo.org/tools?protocol=not-a-protocol"),
      env,
      context,
    );
    expect(response.status).toBe(404);
    const document = (await response.json()) as {
      error: { code: string; message: string };
    };
    expect(document.error.code).toBe("unknown_protocol");
    expect(document.error.message).toContain("aerodrome");
  });

  it("lists every endpoint in llms.txt", async () => {
    const response = await worker.fetch(
      new Request("https://mcp.ekubo.org/llms.txt"),
      env,
      context,
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    for (const protocol of PROTOCOLS) {
      expect(body).toContain(
        `https://mcp.ekubo.org${protocolMcpPath(protocol.slug)}`,
      );
    }
  });
});

describe("Uniswap MCP wallet handoff", () => {
  it("stores executable V3 calldata and decoded read bundles on its own endpoint", async () => {
    const args = { chain_id: "8453", sender: "0x1111111111111111111111111111111111111111", deadline: String(Math.floor(Date.now() / 1000) + 600), token0: "0x4200000000000000000000000000000000000006", token1: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", token_id: "1" };
    const response = await mcpCall("/mcp/uniswap", "tools/call", 99, { name: "prepare_uniswap_v3_collect_fees", arguments: args }) as { result: { isError?: boolean; structuredContent: { execution_plan_reference: { url: string } } } };
    expect(response.result.isError).not.toBe(true);
    const ref = response.result.structuredContent.execution_plan_reference;
    const artifact = await worker.fetch(new Request(ref.url), env, context);
    expect(artifact.status).toBe(200);
    const plan = await artifact.json() as { ordered_steps: { transaction: { to: string } }[] };
    expect(plan.ordered_steps[0].transaction.to).toBe("0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1");
    const reads = await mcpCall("/mcp/uniswap", "tools/call", 100, { name: "prepare_uniswap_reads", arguments: { ...args, owner: args.sender, version: "v3", token_ids: ["1"] } }) as { result: { isError?: boolean; structuredContent: { read_calls_reference: { url: string } } } };
    expect(reads.result.isError).not.toBe(true);
    expect((await worker.fetch(new Request(reads.result.structuredContent.read_calls_reference.url), env, context)).status).toBe(200);
  });
});

describe("Safe endpoint isolation and handoff", () => {
  it("rejects Safe calls on root and serves ERC-8410 signature artifacts only on Safe", async () => {
    const params = { name: "prepare_safe_message_signature", arguments: { chain_id: "1", safe: "0x1111111111111111111111111111111111111111", signer: "0x2222222222222222222222222222222222222222", safe_version: "1.4.1", message: "0x1234" } };
    const root = await mcpCall("/mcp", "tools/call", 110, params) as any;
    expect(root.error !== undefined || root.result?.isError === true).toBe(true);
    const safe = await mcpCall("/mcp/safe", "tools/call", 111, params) as any;
    expect(safe.result.isError).not.toBe(true);
    const result = safe.result.structuredContent;
    expect(result.typed_data_signature_request).toBeUndefined();
    expect(result.typed_data_signature_request_reference.artifact_type).toBe("typed_data_signature_request");
    const artifact = await worker.fetch(new Request(result.typed_data_signature_request_reference.url), env, context);
    expect((await artifact.json() as any).kind).toBe("typed_data_signature_request");
  });
});

describe("Safe 1.5.0 through the MCP boundary", () => {
  const args = { chain_id: "1", safe: "0x251b5afac28c2c5644496a0d36a91b82e6c65b4f", signer: "0x2222222222222222222222222222222222222222", safe_version: "1.5.0" };

  it("lists 1.5.0 in every Safe tool schema and the server instructions", async () => {
    const list = await mcpCall("/mcp/safe", "tools/list", 120, {}) as any;
    const tools = list.result.tools.filter((tool: { name: string }) => tool.name.startsWith("prepare_safe_"));
    expect(tools.length).toBe(6);
    for (const tool of tools) expect(tool.inputSchema.properties.safe_version.enum).toEqual(["1.3.0", "1.4.1", "1.5.0"]);
    const init = await mcpCall("/mcp/safe", "initialize", 121, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }) as any;
    expect(init.result.instructions).toContain("Supported Safe versions are 1.3.0, 1.4.1 and 1.5.0.");
  });

  it("prepares 1.5.0 reads and signature requests and names the message argument for raw bytes", async () => {
    const reads = await mcpCall("/mcp/safe", "tools/call", 122, { name: "prepare_safe_reads", arguments: { chain_id: args.chain_id, safe: args.safe, safe_version: "1.5.0" } }) as any;
    expect(reads.result.isError).not.toBe(true);
    expect(reads.result.structuredContent.read_calls_reference.artifact_type).toBe("read_calls");
    const transaction = { to: args.safe, value: "0", data: "0x", operation: "0", safeTxGas: "0", baseGas: "0", gasPrice: "0", gasToken: "0x0000000000000000000000000000000000000000", refundReceiver: "0x0000000000000000000000000000000000000000", nonce: "0" };
    const tx = await mcpCall("/mcp/safe", "tools/call", 123, { name: "prepare_safe_transaction_signature", arguments: { ...args, transaction } }) as any;
    expect(tx.result.isError).not.toBe(true);
    expect(tx.result.structuredContent.typed_data_signature_request_reference.artifact_type).toBe("typed_data_signature_request");
    const raw = await mcpCall("/mcp/safe", "tools/call", 124, { name: "prepare_safe_message_signature", arguments: { ...args, message: "0x1234" } }) as any;
    expect(raw.error !== undefined || raw.result?.isError === true).toBe(true);
    expect(JSON.stringify(raw)).toContain("message");
    expect(JSON.stringify(raw)).toContain("32-byte digest");
  });
});

describe("Protocol facets of /mcp", () => {
  const facet = (slugs: string) => `/mcp?protocols=${slugs}`;

  it("parses slugs in any order, separator and repetition", () => {
    for (const query of [
      "protocols=uniswap+ekubo",
      "protocols=ekubo%2Buniswap",
      "protocols=uniswap,ekubo,ekubo",
      "protocols=ekubo&protocols=uniswap",
    ]) {
      const parsed = parseProtocolFacet(new URLSearchParams(query));
      expect(parsed !== null && "protocols" in parsed ? [...parsed.protocols].sort() : parsed).toEqual(["ekubo", "uniswap"]);
    }
    expect(parseProtocolFacet(new URLSearchParams(""))).toBeNull();
    expect(parseProtocolFacet(new URLSearchParams("other=1"))).toBeNull();
    for (const query of ["protocols=", "protocols=ekubo+nope", "protocols=ekubo+safe", "protocols=safe"]) {
      expect(parseProtocolFacet(new URLSearchParams(query))).toHaveProperty("error");
    }
  });

  it("writes one canonical URL per selection", () => {
    expect(facetMcpUrl("https://mcp.ekubo.org", new Set(["uniswap", "ekubo-advanced", "ekubo"]))).toBe(
      "https://mcp.ekubo.org/mcp?protocols=ekubo+ekubo-advanced+uniswap",
    );
    expect(facetMcpUrl("https://mcp.ekubo.org", new Set(["lido"]))).toBe("https://mcp.ekubo.org/mcp/lido");
    expect(facetMcpUrl("https://mcp.ekubo.org", ALL_PROTOCOLS)).toBe("https://mcp.ekubo.org/mcp");
  });

  it("refuses unknown slugs and Safe before serving MCP", async () => {
    for (const query of ["ekubo+nope", "ekubo+safe", ""]) {
      const response = await worker.fetch(
        new Request(`https://mcp.ekubo.org${facet(query)}`, {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        context,
      );
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("unknown_protocol");
    }
  });

  it("rejects safe in protocols= with an error naming the separate /mcp/safe server", async () => {
    for (const query of ["ekubo+ekubo-advanced+safe", "safe", "safe+ekubo", "ekubo,safe"]) {
      const response = await worker.fetch(
        new Request(`https://mcp.ekubo.org${facet(query)}`, {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        env,
        context,
      );
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe("unknown_protocol");
      expect(error.message).toBe(
        "Safe cannot go in protocols=. Connect it as a separate MCP server at https://mcp.ekubo.org/mcp/safe and keep this connection without it.",
      );
    }
    const tools = await worker.fetch(new Request("https://mcp.ekubo.org/tools?protocols=ekubo+safe"), env, context);
    expect(tools.status).toBe(404);
    expect(((await tools.json()) as { error: { message: string } }).error.message).toContain(
      "https://mcp.ekubo.org/mcp/safe",
    );
  });

  it("never offers safe as a protocols= value", async () => {
    for (const slugs of [["ekubo", "ekubo-advanced"], ["ekubo", "uniswap"], ["aave", "lido"]]) {
      const { instructions } = await serverInfo(facet(slugs.join("+")));
      expect(instructions).toContain(
        "Safe cannot go in protocols=; connect https://mcp.ekubo.org/mcp/safe as a separate MCP server.",
      );
      expect(instructions).not.toContain("add its slug to protocols= or connect https://mcp.ekubo.org/mcp/<protocol>;");
    }
    const root = (await (await worker.fetch(new Request("https://mcp.ekubo.org/"), env, context)).json()) as {
      mcp_endpoints: { all: { protocols: string[] }; combined: { slugs: string[]; example: string; note: string } };
    };
    expect(root.mcp_endpoints.all.protocols).not.toContain("safe");
    expect(root.mcp_endpoints.combined.slugs).toEqual([...ALL_PROTOCOLS]);
    expect(root.mcp_endpoints.combined.example).not.toContain("safe");
    expect(root.mcp_endpoints.combined.note).toContain("Safe is not a protocols= value");
    const llms = await (await worker.fetch(new Request("https://mcp.ekubo.org/llms.txt"), env, context)).text();
    const combined = llms.split("\n").find((line) => line.startsWith("Combined endpoint:"))!;
    expect(combined).toContain(`Allowed slugs, in this order: ${[...ALL_PROTOCOLS].join(", ")}.`);
    expect(combined).toContain("Safe is not a protocols= value: connect https://mcp.ekubo.org/mcp/safe");
    const parameters = [
      ...(openapi.paths["/mcp"] as { parameters: { name: string; schema: { pattern: string } }[] }).parameters,
      ...(openapi.paths["/tools"].get.parameters as { name: string; schema: { pattern?: string } }[]),
    ].filter((parameter) => parameter.name === "protocols");
    expect(parameters).toHaveLength(2);
    for (const parameter of parameters) {
      const pattern = new RegExp(parameter.schema.pattern!);
      expect(pattern.test([...ALL_PROTOCOLS].join(" "))).toBe(true);
      expect(pattern.test("ekubo ekubo-advanced")).toBe(true);
      expect(pattern.test("ekubo ekubo-advanced safe")).toBe(false);
      expect(pattern.test("safe")).toBe(false);
    }
  });

  it("serves exactly the union of the named endpoints", async () => {
    for (const slugs of [["ekubo", "ekubo-advanced"], ["ekubo", "uniswap"], ["aave", "morpho", "sky", "lido"]]) {
      const union = (await Promise.all(slugs.map((slug) => listedTools(`/mcp/${slug}`)))).flat();
      expect((await listedTools(facet(slugs.join("+")))).sort()).toEqual(union.sort());
      const resources = new Set(
        (await Promise.all(slugs.map((slug) => listedResourceUris(`/mcp/${slug}`)))).flat(),
      );
      expect((await listedResourceUris(facet(slugs.join("+")))).sort()).toEqual([...resources].sort());
    }
  });

  it("states shared text once and names its own scope", async () => {
    const { instructions, serverInfo: info } = await serverInfo(facet("ekubo-advanced+ekubo"));
    expect(info.name).toBe("ekubo");
    expect(instructions).toStartWith(`Tool catalog revision: ${MCP_TOOL_CATALOG_REVISION}.`);
    for (const shared of [QUOTE_JURISDICTION_NOTICE_V2, "Handoff: preparation tools", "Scope: the handoff"]) {
      expect(instructions.split(shared).length).toBe(2);
    }
    expect(instructions).toContain("LP positions move only through prepare_lp_position_transfer.");
    expect(instructions).toContain(
      "Endpoint scope: https://mcp.ekubo.org/mcp?protocols=ekubo+ekubo-advanced serves exactly Ekubo Protocol and Ekubo Protocol advanced.",
    );
    expect(instructions).not.toContain("are in ekubo-advanced");
    expect((await serverInfo(facet("ekubo+uniswap"))).instructions).toContain("TWAMM orders");
    expect(instructions).not.toContain("Pools are addressed by exact PoolKey");
  });

  it("serves /mcp and /mcp/<slug> unchanged when a facet names the same set", async () => {
    expect(await serverInfo(facet([...ALL_PROTOCOLS].join("+")))).toEqual(await serverInfo("/mcp"));
    expect(await serverInfo(facet("lido"))).toEqual(await serverInfo("/mcp/lido"));
  });

  it("reports a per-facet catalog digest", async () => {
    const digest = async (query: string) => {
      const response = await worker.fetch(new Request(`https://mcp.ekubo.org/tools?${query}`), env, context);
      expect(response.status).toBe(200);
      return (await response.json()) as { catalog_digest: string; mcp_endpoint: string; tool_count: number };
    };
    const pair = await digest("protocols=uniswap+ekubo");
    expect(pair.mcp_endpoint).toBe("https://mcp.ekubo.org/mcp?protocols=ekubo+uniswap");
    expect(pair.catalog_digest).toMatch(/^[0-9a-f]{12}$/);
    expect((await digest("protocols=ekubo+uniswap")).catalog_digest).toBe(pair.catalog_digest);
    expect((await digest("protocols=ekubo")).catalog_digest).toBe((await digest("protocol=ekubo")).catalog_digest);
    expect((await digest("protocols=ekubo+ekubo-advanced")).catalog_digest).not.toBe(pair.catalog_digest);
    const response = await worker.fetch(new Request("https://mcp.ekubo.org/tools?protocols=safe"), env, context);
    expect(response.status).toBe(404);
  });
});

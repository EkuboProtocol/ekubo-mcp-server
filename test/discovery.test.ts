import { artifactWriter } from "../src/artifact-database.js";
import { uniswapTools } from "../src/uniswap/tools.js";
import { fakeArtifactStore } from "./fake-d1.js";
import { describe, expect, it, setSystemTime } from "bun:test";
import { keccak256, stringToHex } from "viem";
import worker from "../src/index.js";
import {
  getTokensSchema,
  prepareSwapSchema,
  bundledToolCatalog,
  publicToolCatalog,
  listTokensSchema,
} from "../src/server.js";
import { ARTIFACT_TTL_SECONDS, storeArtifact } from "../src/artifact-store.js";
import {
  MAX_BATCH_LENGTH,
  MAX_MCP_BODY_BYTES,
  MAX_UNITS_PER_REQUEST,
} from "../src/rate-limit.js";
import {
  MCP_SERVER_VERSION,
  MCP_TOOL_CATALOG_REVISION,
} from "../src/version.js";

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

describe("Worker discovery", () => {
  it("publishes an MCP server card at the well-known manifest paths", async () => {
    for (const path of [
      "/.well-known/mcp.json",
      "/.well-known/mcp/server-card.json",
    ]) {
      const response = await worker.fetch(
        new Request(`https://mcp.ekubo.org${path}`),
        env,
        context,
      );
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("access-control-allow-methods")).toBe(
        "GET, HEAD, OPTIONS",
      );

      const preflight = await worker.fetch(
        new Request(`https://mcp.ekubo.org${path}`, { method: "OPTIONS" }),
        env,
        context,
      );
      expect(preflight.status).toBe(200);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

      const card = (await response.json()) as {
        $schema: string;
        version: string;
        protocolVersion: string;
        serverInfo: { name: string; title: string; version: string };
        transport: { type: string; endpoint: string };
        authentication: { required: boolean; schemes: string[] };
        tools: string;
        resources: string;
      };
      expect(card.$schema).toContain("mcp-server-card/v1.json");
      expect(card.version).toBe("1.0");
      expect(card.protocolVersion).toBe("2026-07-28");
      expect(card.serverInfo).toEqual({
        name: "ekubo",
        title: "Ekubo Protocol",
        version: MCP_SERVER_VERSION,
      });
      expect(card.transport).toEqual({
        type: "streamable-http",
        endpoint: "https://mcp.ekubo.org/mcp",
      });
      expect(card.authentication).toEqual({ required: false, schemes: [] });
      expect(card.tools).toBe("dynamic");
      expect(card.resources).toBe("dynamic");
    }
  });

  it("publishes root metadata, OpenAPI, and a deterministic tool catalog", async () => {
    const root = await worker.fetch(
      new Request("https://mcp.ekubo.org/"),
      env,
      context,
    );
    const metadata = (await root.json()) as {
      description: string;
      version: string;
      tool_catalog_revision: string;
      tool_count: number;
      mcp_endpoint: string;
      authentication: string;
      lp_position_workflow_resource: string;
      readiness_url?: string;
      external_market_data: {
        server_role: string;
        aave: { graphql: string };
        morpho: { graphql: string };
      };
      protocol_skills: Record<string, { mcp_resource: string; http: string }>;
      safety: {
        requires_wallet_validation: boolean;
      };
      local_result_decoding: {
        trust_boundary: string;
        decode_kinds: string[];
        custom_bytes: { input: string; raw_return_data_preserved: boolean };
      };
      operational_semantics: {
        rate_limit_contract: {
          quota: string;
          scopes: Record<string, string>;
          response: string;
          client_obligation: string;
          request_limits: {
            max_body_bytes: number;
            max_jsonrpc_messages_per_request: number;
            max_tool_units_per_request: number;
          };
        };
        polling_guidance: { pool_liquidity_depth_seconds: number };
      };
    };
    expect(metadata.mcp_endpoint).toBe("https://mcp.ekubo.org/mcp");
    expect(metadata.description).toContain("non-custodial");
    expect(metadata.description).not.toContain("read-only agent tools");
    // Directory listings copy this text: it must name every bundled protocol,
    // not a hand-typed subset.
    expect(metadata.description).toMatch(/^Primary non-browser, public, unauthenticated, non-custodial tools for Ekubo Protocol:/);
    for (const title of ["Aave V3", "Aerodrome", "Curve", "Lido", "Merkl", "Morpho", "Sky", "Uniswap", "MoonPay", "Coinbase Onramp & Offramp"]) {
      expect(metadata.description).toContain(title);
    }
    expect(metadata.description).toContain("Safe is served from a separate endpoint.");
    expect(metadata.version).toBe(MCP_SERVER_VERSION);
    expect(metadata.tool_catalog_revision).toBe(MCP_TOOL_CATALOG_REVISION);
    expect(metadata.tool_count).toBe(bundledToolCatalog.length);
    expect(metadata.authentication).toBe("none");
    expect(metadata.lp_position_workflow_resource).toBe(
      "ekubo://docs/lp-position-workflow",
    );
    expect(metadata.external_market_data.server_role).toContain(
      "agents call these public APIs directly",
    );
    expect(metadata.external_market_data.aave.graphql).toBe(
      "https://api.v3.aave.com/graphql",
    );
    expect(metadata.external_market_data.morpho.graphql).toBe(
      "https://api.morpho.org/graphql",
    );
    expect(metadata.protocol_skills["use-morpho"]).toEqual({
      mcp_resource: "ekubo://skills/use-morpho",
      http: "https://mcp.ekubo.org/skills/use-morpho/SKILL.md",
    });
    expect(metadata.readiness_url).toBeUndefined();
    expect(metadata.safety.requires_wallet_validation).toBe(true);
    expect(metadata.local_result_decoding).toMatchObject({
      trust_boundary: "user_device",
      decode_kinds: [
        "function_result",
        "multicall3",
        "function_result_bytes_array",
        "semantic_value",
      ],
      custom_bytes: {
        input: "raw_return_data",
        raw_return_data_preserved: true,
      },
    });
    const rateLimitContract =
      metadata.operational_semantics.rate_limit_contract;
    expect(rateLimitContract.response).toContain("Retry-After");
    expect(rateLimitContract.response).toContain("-32029");
    expect(Object.keys(rateLimitContract.scopes).sort()).toEqual([
      "burst",
      "metered_providers",
      "sustained",
      "tool_units",
    ]);
    expect(rateLimitContract.request_limits).toEqual({
      max_body_bytes: MAX_MCP_BODY_BYTES,
      max_jsonrpc_messages_per_request: MAX_BATCH_LENGTH,
      max_tool_units_per_request: MAX_UNITS_PER_REQUEST,
    });
    expect(
      metadata.operational_semantics.polling_guidance
        .pool_liquidity_depth_seconds,
    ).toBe(1800);

    const removedReadiness = await worker.fetch(
      new Request("https://mcp.ekubo.org/ready"),
      env,
      context,
    );
    expect(removedReadiness.status).toBe(404);
    const removedHealth = await worker.fetch(
      new Request("https://mcp.ekubo.org/health"),
      env,
      context,
    );
    expect(removedHealth.status).toBe(404);

    const tools = await worker.fetch(
      new Request("https://mcp.ekubo.org/tools"),
      env,
      context,
    );
    expect(tools.headers.get("cache-control")).toBe("no-store");
    const catalog = (await tools.json()) as {
      server_version: string;
      catalog_revision: string;
      tool_count: number;
      tools: {
        name: string;
        title: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations?: {
          readOnlyHint?: boolean;
          idempotentHint?: boolean;
          openWorldHint?: boolean;
        };
        outputSchema?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      }[];
    };
    expect(catalog.server_version).toBe(MCP_SERVER_VERSION);
    expect(catalog.catalog_revision).toBe(MCP_TOOL_CATALOG_REVISION);
    expect(catalog.tool_count).toBe(bundledToolCatalog.length);
    expect(catalog.tools.map((tool) => tool.name)).toEqual([
      "list_tokens",
      "export_tokens",
      "get_token",
      "get_tokens",
      "get_quotes_with_plans",
      "get_value_transfer_status",
      "get_positions_by_owner",
      "get_pool",
      "get_pool_liquidity",
      "list_pool_keys",
      "derive_pool_id",
      "decode_pool_config",
      "get_position",
      "get_position_pool_candidates",
      "prepare_lp_position_deposit",
      "prepare_lp_position_deposit_any_ratio",
      "prepare_lp_position_earnings_claim",
      "prepare_lp_position_withdraw",
      "prepare_wrap_unwrap",
      "prepare_transfers",
      "prepare_lp_position_transfer",
      "prepare_fix_pool_price",
      "prepare_twamm_order",
      "prepare_twamm_order_collection",
      "prepare_twamm_order_stop",
      "prepare_twamm_virtual_orders",
      "prepare_auction_create",
      "prepare_auction_complete",
      "prepare_auction_creator_proceeds",
      "prepare_manual_pool_boost",
      "prepare_oracle_capacity_expansion",
      "prepare_approval_revocations",
      "get_rewards_claims_by_owner",
      "prepare_rewards_claim",
      "prepare_revenue_buybacks",
      "get_liquidity_opportunities",
      "prepare_pool_initialization",
      "get_aave_v3_markets",
      "prepare_aave_v3_supply",
      "prepare_aave_v3_withdraw",
      "prepare_aave_v3_borrow",
      "prepare_aave_v3_repay",
      "prepare_aave_v3_collateral",
      "prepare_aave_v3_emode",
      "get_morpho_vaults",
      "prepare_morpho_vault_deposit",
      "prepare_morpho_vault_withdraw",
      "prepare_morpho_vault_redeem",
      "get_sky_savings_deployment",
      "prepare_sky_savings_deposit",
      "prepare_sky_savings_withdraw",
      "prepare_sky_savings_redeem",
      "get_merkl_deployment",
      "prepare_merkl_claim",
      "get_aerodrome_deployment",
      "prepare_aerodrome_sugar_reads",
      "prepare_aerodrome_liquidity_deposit",
      "prepare_aerodrome_liquidity_withdraw",
      "prepare_aerodrome_gauge_deposit",
      "prepare_aerodrome_gauge_withdraw",
      "prepare_aerodrome_gauge_claim",
      "prepare_aerodrome_lock",
      "prepare_aerodrome_vote",
      "prepare_aerodrome_incentive_claim",
      "get_limit_order_book",
      "list_limit_orders",
      "get_limit_order",
      "quote_limit_order",
      "quote_limit_order_fill",
      "prepare_limit_order",
      "prepare_limit_order_fill",
      "prepare_limit_order_cancel",
      "prepare_limit_order_collection",
      ...uniswapTools.map(t => t.name),
      "get_curve_deployment",
      "get_curve_pools",
      "get_curve_pool",
      "get_curve_position",
      "prepare_curve_deposit",
      "prepare_curve_gauge_stake",
      "prepare_curve_gauge_unstake",
      "prepare_curve_rewards_claim",
      "prepare_curve_withdraw",
      "get_lido_deployment",
      "prepare_lido_stake",
      "prepare_lido_wrap",
      "prepare_lido_unwrap",
      "prepare_lido_withdrawal_request",
      "prepare_lido_withdrawal_claim",
      "create_moonpay_buy_link",
      "create_moonpay_sell_link",
      "get_moonpay_sell_transaction",
      "create_coinbase_onramp_link",
      "create_coinbase_offramp_link",
      "get_coinbase_offramp_transaction",
    ]);
    expect(
      catalog.tools.every((tool) => !tool.name.startsWith("ekubo_")),
    ).toBe(true);
    expect(JSON.stringify(catalog)).not.toMatch(/dune|8187907|api\.dune/i);
    expect(catalog.catalog_revision).toBe(MCP_TOOL_CATALOG_REVISION);
    expect(catalog.tools.every((tool) => !("_meta" in tool))).toBe(true);
    const swapTool = catalog.tools.find(
      (tool) => tool.name === "get_quotes_with_plans",
    );
    expect(swapTool?.description).toContain("exact-input max_output_loss in output base units");
    expect(swapTool?.description).toContain("All/max: exact wallet balance");
    const slippage = (
      (swapTool?.inputSchema.properties as Record<string, unknown>)
        .slippage_bps as { description?: string }
    ).description;
    expect(slippage).toContain("Honor explicit initial/revised tolerance exactly");
    expect(slippage).toContain("gas-sized budgets are optional if unspecified");
    expect(slippage).toContain("No autonomous widening");
    const annotationFor = (name: string) =>
      catalog.tools.find((tool) => tool.name === name)?.annotations;
    expect(annotationFor("get_pool")).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(annotationFor("prepare_wrap_unwrap")).toMatchObject({
      readOnlyHint: true,
      idempotentHint: false,
    });
    expect(annotationFor("get_quotes_with_plans")).toMatchObject({
      readOnlyHint: true,
      idempotentHint: false,
    });
    expect(
      catalog.tools.every((tool) => tool.annotations?.readOnlyHint === true),
    ).toBe(true);
    for (const name of [
      "derive_pool_id",
      "decode_pool_config",
      "get_aave_v3_markets",
      "get_morpho_vaults",
      "get_sky_savings_deployment",
      "get_lido_deployment",
    ]) {
      expect(annotationFor(name)).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
    }
    for (const name of [
      "get_pool",
      "list_tokens",
      "export_tokens",
      "prepare_wrap_unwrap",
      "get_quotes_with_plans",
      "get_value_transfer_status",
    ]) {
      expect(annotationFor(name)).toMatchObject({ openWorldHint: true });
    }
    const outputSchemaFor = (name: string) =>
      catalog.tools.find((tool) => tool.name === name)?.outputSchema;
    expect(outputSchemaFor("prepare_wrap_unwrap")).toBeDefined();
    expect(outputSchemaFor("get_quotes_with_plans")).toBeDefined();
    expect(outputSchemaFor("get_pool")).toBeDefined();
    expect(outputSchemaFor("list_tokens")).toBeDefined();
    expect(outputSchemaFor("derive_pool_id")).toBeDefined();
    const batchTokens = catalog.tools.find(
      (tool) => tool.name === "get_tokens",
    );
    expect(batchTokens?.description).toContain("one batch request");
    expect(batchTokens?.description).toContain("omitted");
    expect(
      (batchTokens?.inputSchema as { required?: string[] }).required,
    ).toEqual(["tokens"]);
    expect(
      getTokensSchema.safeParse({
        tokens: [
          { chain_id: "1", address: "0x0" },
          { chain_id: "4663", address: "0x1234" },
        ],
      }).success,
    ).toBe(true);
    expect(getTokensSchema.safeParse({ tokens: [] }).success).toBe(false);
    expect(
      listTokensSchema.safeParse({
        chain_id: 4663,
        search: "STONX",
        page_size: 20,
      }).success,
    ).toBe(true);
    expect(
      listTokensSchema.safeParse({
        chain_id: "0x1237",
        search: "STONX",
        page_size: 20,
      }).success,
    ).toBe(true);
    expect(listTokensSchema.safeParse({}).success).toBe(true);
    expect(
      listTokensSchema.safeParse({ min_visibility_priority: -101 }).success,
    ).toBe(false);
    expect(
      listTokensSchema.safeParse({
        after_token: "4663:0x1111111111111111111111111111111111111111",
      }).success,
    ).toBe(true);
    expect(
      listTokensSchema.safeParse({ after_token: "4663" }).success,
    ).toBe(false);
    expect(
      getTokensSchema.safeParse({
        tokens: Array.from({ length: 1_001 }, () => ({
          chain_id: "1",
          address: "0x0",
        })),
      }).success,
    ).toBe(false);
    const swap = catalog.tools.find(
      (tool) => tool.name === "get_quotes_with_plans",
    );
    const listTokens = catalog.tools.find(
      (tool) => tool.name === "list_tokens",
    );
    expect(
      catalog.tools.map((tool) => tool.name).filter((name) =>
        ["get_quote", "prepare_swap"].includes(name),
      ),
    ).toBeEmpty();
    expect(
      (swap?.inputSchema as { properties?: Record<string, unknown> })
        .properties,
    ).not.toHaveProperty("source");
    for (const field of [
      "sender",
      "recipient",
      "slippage_bps",
      "include_raw_quotes",
    ]) {
      expect(
        (swap?.inputSchema as { properties?: Record<string, unknown> })
          .properties,
      ).toHaveProperty(field);
      expect(
        (swap?.inputSchema as { required?: string[] }).required ?? [],
      ).not.toContain(field);
    }
    expect(listTokens?.description).toContain("tokenized stocks and stablecoins");
    expect(
      (listTokens?.inputSchema as { required?: string[] }).required,
    ).toBeUndefined();
    expect(
      (listTokens?.inputSchema as { properties?: Record<string, unknown> })
        .properties,
    ).toHaveProperty("search");
    expect(
      (listTokens?.inputSchema as { properties?: Record<string, unknown> })
        .properties,
    ).toHaveProperty("min_visibility_priority");
    expect(swap?.description).toContain("Quote EVM swaps");
    expect(swap?.description).toContain(
      "Changed terms need fresh plans, validated minimum output and new simulation/authorization",
    );
    const spec = await worker.fetch(
      new Request("https://mcp.ekubo.org/openapi.json"),
      env,
      context,
    );
    const document = (await spec.json()) as {
      openapi: string;
      paths: Record<
        string,
        { post?: { responses?: Record<string, { description?: string }> } }
      >;
    };
    expect(document.openapi).toBe("3.1.0");
    expect(document.paths["/mcp"].post).toBeDefined();
    for (const path of ["/mcp", "/mcp/{protocol}"]) {
      expect(document.paths[path].post?.responses?.["413"]?.description).toBe(
        `Request body larger than ${MAX_MCP_BODY_BYTES} bytes`,
      );
    }
    expect(document.paths["/health"]).toBeUndefined();

    const llms = await worker.fetch(
      new Request("https://mcp.ekubo.org/llms.txt"),
      env,
      context,
    );
    const llmsBody = await llms.text();
    expect(llmsBody).toContain("Direct protocol discovery");
    expect(llmsBody).toContain("https://api.v3.aave.com/graphql");
    expect(llmsBody).toContain("https://api.morpho.org/graphql");
    expect(llmsBody).toContain("ekubo://skills/use-lido");
    expect(llmsBody).toContain("does not proxy, index, cache, authenticate to");

    const robots = await worker.fetch(
      new Request("https://mcp.ekubo.org/robots.txt"),
      env,
      context,
    );
    // Keep crawlers off the POST-only MCP endpoints, and only those.
    expect(await robots.text()).toBe(
      "User-agent: *\nAllow: /\nDisallow: /mcp\n",
    );

    for (const name of ["use-morpho", "use-sky", "use-lido"]) {
      const skill = await worker.fetch(
        new Request(`https://mcp.ekubo.org/skills/${name}/SKILL.md`),
        env,
        context,
      );
      expect(skill.status).toBe(200);
      expect(skill.headers.get("content-type")).toContain("text/markdown");
      expect(await skill.text()).toContain(`name: ${name}`);
    }
  });

  it("serves protocol-native MCP initialization and tool discovery", async () => {
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "mcp.ekubo.org",
      origin: "https://mcp.ekubo.org",
    };
    const initialized = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "ekubo-test", version: "1.0.0" },
          },
        }),
      }),
      env,
      context,
    );
    expect(initialized.status).toBe(200);
    expect(initialized.headers.get("cache-control")).toBe("no-store");
    const initializeResult = (await mcpJson(initialized)) as {
      result: {
        capabilities: { tools?: unknown };
        instructions?: string;
        serverInfo: { version: string };
      };
    };
    expect(initializeResult.result.capabilities.tools).toBeDefined();
    expect(initializeResult.result.serverInfo.version).toBe(MCP_SERVER_VERSION);
    const instructions = String(initializeResult.result.instructions);
    expect(instructions).toContain(
      "does not require exclusive routing",
    );
    expect(instructions.replaceAll("Robinhood Stock Token", "")).not.toContain(
      "Robinhood",
    );
    for (const rule of [
      MCP_TOOL_CATALOG_REVISION,
      "get_quotes_with_plans: sender, slippage_bps or exact-input max_output_loss",
      "Honor initial/revised numeric bounds exactly over defaults",
      "new simulation/authorization",
      "Pass each envelope unchanged as the wallet tool's reference argument",
      "as a value in the code block that received it",
      "add no agent-level confirmation",
      "report a policy rejection verbatim",
      "Scope: the handoff and calldata rules here govern this server's tools",
      "do not substitute hand-built calldata for a prepared plan",
      "ekubo://docs/execution-plan",
      "ekubo://docs/lp-position-workflow",
      "do not infer it from the machine, repository, or keystore",
      "Aave market discovery happens directly between the agent",
      "https://api.v3.aave.com/graphql",
      "ekubo://skills/use-morpho",
    ]) {
      expect(instructions).toContain(rule);
    }
    expect(instructions).not.toContain("receiving explicit user confirmation");
    expect(instructions).not.toMatch(/dune|8187907|api\.dune/i);
    const describes = (name: string) =>
      publicToolCatalog.find((tool) => tool.name === name)!.description;
    for (const [name, rule] of [
      ["get_quotes_with_plans", "All/max: exact wallet balance"],
      ["prepare_lp_position_deposit", "never a quoted output"],
      ["prepare_lp_position_earnings_claim", "expected_owner"],
      ["prepare_lp_position_withdraw", "expected_owner"],
    ] as const) {
      expect(describes(name)).toContain(rule);
    }

    const listed = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      }),
      env,
      context,
    );
    expect(listed.status).toBe(200);
    const listResult = (await mcpJson(listed)) as {
      result: {
        tools: {
          name: string;
          _meta?: Record<string, unknown>;
        }[];
      };
    };
    expect(listResult.result.tools.map((tool) => tool.name)).toEqual(
      bundledToolCatalog.map((tool) => tool.name),
    );
    expect(
      listResult.result.tools.every(
        (tool) => tool._meta?.["com.ekubo/catalogRevision"] === undefined,
      ),
    ).toBe(true);

    const preparedWrap = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "prepare_wrap_unwrap",
            arguments: {
              chain_id: 1,
              sender: "0x1111111111111111111111111111111111111111",
              direction: "wrap",
              amount: "100",
            },
          },
        }),
      }),
      env,
      context,
    );
    expect(preparedWrap.status).toBe(200);
    const preparedWrapResult = (await mcpJson(preparedWrap)) as {
      result: { structuredContent: Record<string, unknown> };
    };
    expect(preparedWrapResult.result.structuredContent).toMatchObject({
      action: "ekubo_wrap_native_token",
      execution_plan_ready: true,
      agent_confirmation_required: false,
    });

    const aaveMarkets = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: {
            name: "get_aave_v3_markets",
            arguments: { chain_id: 8453 },
          },
        }),
      }),
      env,
      context,
    );
    const aaveMarketsResult = (await mcpJson(aaveMarkets)) as {
      result: {
        structuredContent: {
          network_access: string;
          agent_market_data_discovery: { graphql_endpoint: string };
          markets: { chain_id: string }[];
        };
      };
    };
    expect(aaveMarketsResult.result.structuredContent).toMatchObject({
      network_access: "none",
      agent_market_data_discovery: {
        graphql_endpoint: "https://api.v3.aave.com/graphql",
      },
      markets: [{ chain_id: "8453" }],
    });

    const resources = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/list",
          params: {},
        }),
      }),
      env,
      context,
    );
    expect(resources.status).toBe(200);
    const resourceResult = (await mcpJson(resources)) as {
      result: { resources: { uri: string }[] };
    };
    expect(
      resourceResult.result.resources.map((resource) => resource.uri),
    ).toContain("ekubo://docs/quoter-api");
    expect(
      resourceResult.result.resources.map((resource) => resource.uri),
    ).toContain("ekubo://docs/execution-plan");
    expect(
      resourceResult.result.resources.map((resource) => resource.uri),
    ).toContain("ekubo://docs/lp-position-workflow");
    expect(
      resourceResult.result.resources.map((resource) => resource.uri),
    ).toContain("ekubo://contracts/evm");
    for (const name of ["use-morpho", "use-sky", "use-lido"]) {
      expect(
        resourceResult.result.resources.map((resource) => resource.uri),
      ).toContain(`ekubo://skills/${name}`);
      expect(
        resourceResult.result.resources.map((resource) => resource.uri),
      ).toContain(`ekubo://skills/${name}/references/discovery.md`);
    }

    const morphoSkill = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 30,
          method: "resources/read",
          params: { uri: "ekubo://skills/use-morpho" },
        }),
      }),
      env,
      context,
    );
    const morphoSkillResult = (await mcpJson(morphoSkill)) as {
      result: { contents: { text: string }[] };
    };
    expect(morphoSkillResult.result.contents[0].text).toContain(
      "https://api.morpho.org/graphql",
    );

    const templates = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 31,
          method: "resources/templates/list",
          params: {},
        }),
      }),
      env,
      context,
    );
    expect(templates.status).toBe(200);
    const templateResult = (await mcpJson(templates)) as {
      result: { resourceTemplates: { uriTemplate: string }[] };
    };
    expect(
      templateResult.result.resourceTemplates.map(
        (template) => template.uriTemplate,
      ),
    ).toEqual([
      "ekubo://contracts/evm/{chain_id}",
      "ekubo://contracts/evm/{chain_id}/{address}",
    ]);

    const robinhoodContracts = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 32,
          method: "resources/read",
          params: { uri: "ekubo://contracts/evm/4663" },
        }),
      }),
      env,
      context,
    );
    expect(robinhoodContracts.status).toBe(200);
    const robinhoodResult = (await mcpJson(robinhoodContracts)) as {
      result: { contents: { text: string }[] };
    };
    const robinhoodDirectory = JSON.parse(
      robinhoodResult.result.contents[0]?.text ?? "{}",
    ) as {
      contracts: Record<string, { name: string; abi_resource_uri: string }>;
    };
    expect(Object.values(robinhoodDirectory.contracts)).toContainEqual(
      expect.objectContaining({
        name: "YulRouter",
        abi_resource_uri:
          "ekubo://contracts/evm/4663/0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6",
      }),
    );

    const quoterContract = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: "ekubo://docs/quoter-api" },
        }),
      }),
      env,
      context,
    );
    expect(quoterContract.status).toBe(200);
    const contractResult = (await mcpJson(quoterContract)) as {
      result: { contents: { text: string }[] };
    };
    expect(contractResult.result.contents[0]?.text).toContain(
      "GET /{chainId}/{signedAmount}/{specifiedToken}/{otherToken}",
    );

    const missingPlan = await worker.fetch(
      new Request(
        "https://mcp.ekubo.org/artifact/00000000-0000-4000-8000-000000000000",
      ),
      env,
      context,
    );
    expect(missingPlan.status).toBe(404);
    const missingBody = (await missingPlan.json()) as {
      error: { code: string };
    };
    expect(missingBody.error.code).toBe("artifact_not_found_or_expired");

    const mismatchedCaip = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "get_quotes_with_plans",
            arguments: {
              chain_id: "1",
              token_in:
                "eip155:4663:0x1111111111111111111111111111111111111111",
              token_out: "0x2222222222222222222222222222222222222222",
              quote_type: "exact_input",
              amount: "1",
            },
          },
        }),
      }),
      env,
      context,
    );
    const mismatchResult = (await mcpJson(mismatchedCaip)) as {
      result: {
        isError: boolean;
        structuredContent: { error: { code: string } };
      };
    };
    expect(mismatchResult.result.isError).toBe(true);
    expect(mismatchResult.result.structuredContent.error.code).toBe(
      "chain_mismatch",
    );
  });

  it("serves stored read-call bundles byte-for-byte at /artifact/<id>", async () => {
    const bundle = {
      chain_id: "8453",
      block_parameter: "pending",
      calls: [
        {
          id: "pool-state",
          to: "0xF68F25CA6C817733b7B15a42191AE72A34d56a2B",
          data: "0x1234abcd",
          include_raw: true,
        },
      ],
    };
    const reference = await storeArtifact(artifactWriter(env), "https://mcp.ekubo.org", {
      artifactType: "read_calls",
      body: bundle,
    });
    expect(reference.artifact_type).toBe("read_calls");
    expect(reference.url).toMatch(
      /^https:\/\/mcp\.ekubo\.org\/artifact\/v2_[A-Za-z0-9_-]{30}$/,
    );

    const fetched = await worker.fetch(
      new Request(reference.url),
      env,
      context,
    );
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe("application/json");
    expect(fetched.headers.get("cache-control")).toBe("no-store");
    expect(fetched.headers.get("access-control-allow-origin")).toBe("*");
    expect(fetched.headers.get("vary")).toBe("accept-encoding");
    const body = await fetched.text();
    expect(keccak256(stringToHex(body))).toBe(reference.integrity.value);
    expect(new TextEncoder().encode(body).length).toBe(reference.bytes);
    expect(JSON.parse(body)).toEqual(bundle);

    const compressed = await worker.fetch(
      new Request(reference.url, {
        headers: { "accept-encoding": "br, gzip" },
      }),
      env,
      context,
    );
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("content-length")).toBeNull();
    const decompressedBody = await new Response(
      compressed.body?.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    expect(decompressedBody).toBe(body);
    expect(keccak256(stringToHex(decompressedBody))).toBe(
      reference.integrity.value,
    );
    expect(new TextEncoder().encode(decompressedBody).length).toBe(
      reference.bytes,
    );

    const head = await worker.fetch(
      new Request(reference.url, { method: "HEAD" }),
      env,
      context,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const missing = await worker.fetch(
      new Request(
        "https://mcp.ekubo.org/artifact/00000000-0000-4000-8000-000000000000",
      ),
      env,
      context,
    );
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as { error: { code: string } };
    expect(missingBody.error.code).toBe("artifact_not_found_or_expired");

    const badPath = await worker.fetch(
      new Request("https://mcp.ekubo.org/artifact/not-a-uuid"),
      env,
      context,
    );
    expect(badPath.status).toBe(404);
    const badPathBody = (await badPath.json()) as { error: { code: string } };
    expect(badPathBody.error.code).toBe("artifact_not_found_or_expired");
  });

  it("sweeps expired rows in batches only after the 15-minute reuse window", async () => {
    const store = fakeArtifactStore();
    const bindings = { ...env, ARTIFACT_STORE: store };
    const issue = () => storeArtifact(artifactWriter(bindings), "https://mcp.ekubo.org", {
      artifactType: "token_list", body: { name: "fixture", tokens: [] },
    });
    const start = Date.UTC(2026, 0, 1);
    const run = async (minutesAfterExpiry: number) => {
      const scheduledTime = start + ARTIFACT_TTL_SECONDS * 1000 + minutesAfterExpiry * 60_000;
      setSystemTime(scheduledTime);
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime, noRetry() {} }, bindings);
    };
    try {
      setSystemTime(start);
      const [old] = await Promise.all(Array.from({ length: 101 }, issue));
      setSystemTime(start + 30 * 60_000);
      const live = await issue();
      await run(15);
      expect(store.size).toBe(102);
      expect((await worker.fetch(new Request(old.url), bindings, context)).status).toBe(404);
      await run(20);
      expect(store.size).toBe(1);
      expect((await worker.fetch(new Request(live.url), bindings, context)).status).toBe(200);
    } finally {
      setSystemTime();
    }
  });

  it("finishes cleanup in both regions even when one primary fails", async () => {
    const europe = fakeArtifactStore();
    const america = fakeArtifactStore();
    const bindings = { ...env, ARTIFACT_STORE: europe, ARTIFACT_STORE_ENAM: america };
    const run = () => worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry() {} }, bindings);
    const issue = (continent: string) => storeArtifact(artifactWriter(bindings, continent), "https://mcp.ekubo.org", {
      artifactType: "token_list", body: { name: "fixture", tokens: [] },
    });
    try {
      const start = Date.UTC(2026, 0, 1);
      setSystemTime(start);
      await Promise.all([issue("NA"), issue("EU")]);
      setSystemTime(start + 76 * 60_000);
      await run();
      expect([europe.size, america.size]).toEqual([0, 0]);

      await Promise.all(Array.from({ length: 101 }, () => issue("SA")));
      setSystemTime(start + 152 * 60_000);
      europe.sqlite.exec("DROP TABLE artifacts");
      await expect(run()).rejects.toThrow();
      expect(america.size).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  it("returns a retryable 503 during D1 failures and serves the same URL after recovery", async () => {
    const store = fakeArtifactStore();
    const bindings = { ...env, ARTIFACT_STORE: store };
    const ref = await storeArtifact(artifactWriter(bindings), "https://mcp.ekubo.org", {
      artifactType: "token_list", body: { name: "fixture", tokens: [] },
    });
    store.sqlite.exec("ALTER TABLE artifacts RENAME TO unavailable");
    for (const id of ["v2_invalid", "v2_" + "A".repeat(30), "00000000-0000-4000-8000-000000000000"]) {
      const rejected = await worker.fetch(new Request(`https://mcp.ekubo.org/artifact/${id}`), bindings, context);
      expect(rejected.status).toBe(404);
    }
    const failed = await worker.fetch(new Request(ref.url), bindings, context);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(failed.headers.get("retry-after")).toBe("1");
    const message = await failed.text();
    expect(JSON.parse(message)).toMatchObject({ error: { code: "artifact_store_unavailable" } });
    expect(message).not.toContain(ref.url);
    expect(message).not.toContain("no such table");

    store.sqlite.exec("ALTER TABLE unavailable RENAME TO artifacts");
    const recovered = await worker.fetch(new Request(ref.url), bindings, context);
    expect(recovered.status).toBe(200);
    expect(keccak256(stringToHex(await recovered.text()))).toBe(ref.integrity.value);
  });

  it("rejects browser origins outside the explicit allowlist", async () => {
    const response = await worker.fetch(
      new Request("https://mcp.ekubo.org/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          host: "mcp.ekubo.org",
          origin: "https://example.com",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "blocked-test", version: "1.0.0" },
          },
        }),
      }),
      env,
      context,
    );

    expect(response.status).toBe(403);
  });
});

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

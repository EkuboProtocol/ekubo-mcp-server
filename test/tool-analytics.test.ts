import { expect, it, spyOn } from "bun:test";
import worker from "../src/index.js";
import { observeToolCallback } from "../src/tool-analytics.js";
import { fakeArtifactStore } from "./fake-d1.js";

const env = {
  ARTIFACT_STORE: fakeArtifactStore(),
  EKUBO_API_URL: "https://api.test",
  EKUBO_QUOTER_URL: "https://quoter.test",
  ZERO_X_API_KEY: "unused",
  ACROSS_API_KEY: "unused",
  LAYER_ZERO_API_KEY: "unused",
  LI_FI_API_KEY: "unused",
};
const token0 = `0x${"11".repeat(20)}`;
const token1 = `0x${"22".repeat(20)}`;
const config = `0x${"00".repeat(28)}80000001`;
const rpc = (id: number, method: string, params = {}) => ({ jsonrpc: "2.0", id, method, params });
const call = (id: number, name: string, args: object) => rpc(id, "tools/call", { name, arguments: args });
const success = call(11, "decode_pool_config", { config });
const toolError = call(12, "derive_pool_id", { pool_key: { token0: token1, token1: token0, config } });
const invalid = call(13, "decode_pool_config", { config: "private-invalid-input" });

async function post(path: string, body: unknown, bindings: Parameters<typeof worker.fetch>[1] = env) {
  const response = await worker.fetch(new Request(`https://mcp.ekubo.org${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      "user-agent": "private-client-marker",
    },
    body: JSON.stringify(body),
  }), bindings, {} as ExecutionContext);
  const text = await response.text();
  const messages = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter(line => line.startsWith("data:")).flatMap(line => JSON.parse(line.slice(5)))
    : [JSON.parse(text)].flat();
  return { status: response.status, cache: response.headers.get("cache-control"), messages };
}

function recordingBinding() {
  const points: AnalyticsEngineDataPoint[] = [];
  const MCP_TOOL_ANALYTICS = { writeDataPoint(point?: AnalyticsEngineDataPoint) { points.push(point!); } };
  return { points, bindings: { ...env, MCP_TOOL_ANALYTICS } };
}

it("records only executed callbacks, reconciles individual legacy batch items and preserves MCP replies", async () => {
  const { points, bindings } = recordingBinding();
  const path = "/mcp?protocols=ekubo+ekubo-advanced&private=private-query-marker";
  const discovery = await post(path, rpc(10, "tools/list"), bindings);
  expect(discovery.messages[0].result.tools).toContainEqual(expect.objectContaining({ name: "decode_pool_config" }));
  expect(points).toEqual([]);

  const batch = [success, toolError, invalid, call(14, "private-unknown-tool", {})];
  const enabled = await post(path, batch, bindings);
  const disabled = await post(path, batch);
  expect(enabled.status).toBe(200);
  expect(enabled.cache).toBe(disabled.cache);
  const order = (values: typeof enabled.messages) => values.sort((a, b) => a.id - b.id);
  expect(order(enabled.messages)).toEqual(order(disabled.messages));
  expect(enabled.messages.map(message => message.id)).toEqual([11, 12, 13, 14]);
  expect(enabled.messages[0].result.isError).toBeUndefined();
  expect(enabled.messages[1].result.isError).toBe(true);

  const failing = { ...env, MCP_TOOL_ANALYTICS: { writeDataPoint() { throw new Error("sink failed"); } } };
  expect(order((await post(path, batch, failing)).messages)).toEqual(disabled.messages);
  const standalone = "/mcp/ekubo-advanced";
  expect(await post(standalone, success, bindings)).toEqual(await post(standalone, success));
  expect(points).toHaveLength(3);
  expect(points.map(({ blobs }) => blobs)).toContainEqual(["/mcp", "ekubo-advanced", "decode_pool_config", "success"]);
  expect(points.map(({ blobs }) => blobs)).toContainEqual(["/mcp", "ekubo-advanced", "derive_pool_id", "tool_error"]);
  expect(points[2].blobs).toEqual([standalone, "ekubo-advanced", "decode_pool_config", "success"]);
  for (const point of points) {
    expect(Object.keys(point).sort()).toEqual(["blobs", "doubles", "indexes"]);
    expect(point.indexes).toEqual([`${point.blobs![1]}:${point.blobs![2]}`]);
    expect(point.doubles).toHaveLength(1);
    expect(Number.isFinite(point.doubles![0])).toBe(true);
    expect(point.doubles![0]).toBeGreaterThanOrEqual(0);
  }
});

it("covers the separately registered identity tool without recording wallet input", async () => {
  const { points, bindings } = recordingBinding();
  const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("private-upstream-marker"));
  try {
    const reply = await post("/mcp/ekubo", call(15, "lookup_x_identities", {
      chain_id: "8453", addresses: [token0],
    }), { ...bindings, EKUBO_IDENTITY_API_URL: "https://identity.test" });
    expect(reply.messages[0].result.isError).toBe(true);
    expect(points).toEqual([{
      indexes: ["ekubo:lookup_x_identities"],
      blobs: ["/mcp/ekubo", "ekubo", "lookup_x_identities", "tool_error"],
      doubles: [expect.any(Number)],
    }]);
  } finally {
    fetcher.mockRestore();
  }
});

it("records storage failures as retryable tool errors without leaking backend details", async () => {
  const { points, bindings } = recordingBinding();
  const request = call(16, "prepare_transfers", {
    chain_id: "8453", sender: token0,
    transfers: [{ kind: "native", recipient: token1, amount: "1" }],
  });
  const ARTIFACT_STORE = fakeArtifactStore();
  const prepare = spyOn(ARTIFACT_STORE, "prepare").mockImplementation(() => {
    throw new Error("private-storage-marker");
  });
  const path = "/mcp/ekubo";
  const enabled = await post(path, request, { ...bindings, ARTIFACT_STORE });
  expect(enabled).toEqual(await post(path, request, { ...env, ARTIFACT_STORE }));
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(enabled.messages[0].result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: "artifact_store_unavailable", details: { retryable: true } } },
  });
  expect(JSON.stringify(enabled)).not.toContain("private-storage-marker");
  expect(points).toEqual([{
    indexes: ["ekubo:prepare_transfers"],
    blobs: [path, "ekubo", "prepare_transfers", "tool_error"],
    doubles: [expect.any(Number)],
  }]);
});

it("records a thrown callback once and preserves the same exception even when the sink throws", async () => {
  const { points, bindings } = recordingBinding();
  const original = new Error("private-exception-marker");
  const run = async () => { throw original; };
  const failing = { writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
    bindings.MCP_TOOL_ANALYTICS.writeDataPoint(point);
    throw new Error("sink failed");
  } };
  const wrapped = observeToolCallback(failing, "/mcp/safe", "safe", "get_safe_info", run);
  await expect(wrapped()).rejects.toBe(original);
  expect(points).toEqual([{
    indexes: ["safe:get_safe_info"],
    blobs: ["/mcp/safe", "safe", "get_safe_info", "exception"],
    doubles: [expect.any(Number)],
  }]);
  expect(observeToolCallback(undefined, "/mcp/safe", "safe", "get_safe_info", run)).toBe(run);
});

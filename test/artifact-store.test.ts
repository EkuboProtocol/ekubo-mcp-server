import { fakeArtifactStore } from "./fake-d1.js";
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { keccak256, stringToHex } from "viem";
import type { Env } from "../src/core.js";
import { artifactWriter, MAX_RAW_BYTES, MAX_STORED_BYTES, pruneOldRows } from "../src/artifact-database.js";
import {
  ARTIFACT_TTL_SECONDS,
  loadArtifact,
  referenceWalletArtifacts,
  storeArtifact,
} from "../src/artifact-store.js";

const ORIGIN = "https://mcp.ekubo.org";

function planFixture(chainId = "1") {
  return {
    schema_version: "1",
    chain_id: chainId,
    caip2_chain_id: `eip155:${chainId}`,
    sender: "0x1111111111111111111111111111111111111111",
    ordered_steps: [
      {
        step: 1,
        kind: "execution",
        transaction: {
          chain_id: chainId,
          from: "0x1111111111111111111111111111111111111111",
          to: "0x2222222222222222222222222222222222222222",
          data: "0xabcdef",
          value: "0",
        },
      },
    ],
  };
}

function readCallsFixture(chainId = "1") {
  return {
    chain_id: chainId,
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
}

function testEnv() {
  const store = fakeArtifactStore();
  return { env: { ARTIFACT_STORE: store } as unknown as Env, store };
}

interface ReferenceShape {
  kind: string;
  artifact_type: string;
  url: string;
  integrity: { algorithm: string; value: `0x${string}` };
  bytes: number;
  instruction: string;
}

async function storedBody(env: Env, reference: ReferenceShape | undefined) {
  const id = reference?.url.split("/artifact/")[1] ?? "";
  return JSON.parse((await loadArtifact(env, id)) ?? "null") as {
    chain_id?: string;
  } | null;
}

describe("artifact store", () => {
  it("replaces a top-level execution_plan with a fetchable reference envelope", async () => {
    const { env, store } = testEnv();
    const prepare = spyOn(store, "prepare");
    const { value, replaced } = await referenceWalletArtifacts(artifactWriter(env), ORIGIN, {
      action: "example",
      execution_plan: planFixture(),
    });
    expect(replaced).toBe(1);
    const result = value as {
      execution_plan?: unknown;
      execution_plan_reference: ReferenceShape;
    };
    expect(result.execution_plan).toBeUndefined();
    const reference = result.execution_plan_reference;
    expect(reference.kind).toBe("artifact_reference");
    expect(reference.artifact_type).toBe("execution_plan");
    expect(reference.instruction).toContain("unchanged");
    expect(reference).not.toHaveProperty("expires_at");
    expect(reference).not.toHaveProperty("valid_until");
    expect(reference).not.toHaveProperty("summary");

    const id = reference.url.split("/artifact/")[1] ?? "";
    expect(reference.url).toBe(`${ORIGIN}/artifact/${id}`);
    expect(prepare).toHaveBeenCalledTimes(1);
    const stored = (await loadArtifact(env, id)) ?? "";
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(stored).not.toBe("");
    expect(reference.integrity.algorithm).toBe("keccak256");
    expect(keccak256(stringToHex(stored))).toBe(reference.integrity.value);
    expect(reference.bytes).toBe(new TextEncoder().encode(stored).length);
    expect(JSON.parse(stored)).toEqual(planFixture());
    expect(store.size).toBe(1);
    const row = store.sqlite.query<{ k: string; body: string }, []>("SELECT k, body FROM artifacts").get()!;
    expect(row.k).not.toContain(id);
    expect(row.body).not.toContain(planFixture().sender);
    expect(row.body).not.toContain("ordered_steps");
  });

  it("replaces read_calls with a reference bound to the exact bytes", async () => {
    const { env, store } = testEnv();
    const { value, replaced } = await referenceWalletArtifacts(artifactWriter(env), ORIGIN, {
      action: "example",
      read_calls: readCallsFixture(),
    });
    expect(replaced).toBe(1);
    const result = value as {
      read_calls?: unknown;
      read_calls_reference: ReferenceShape;
    };
    expect(result.read_calls).toBeUndefined();
    const reference = result.read_calls_reference;
    expect(reference.kind).toBe("artifact_reference");
    expect(reference.artifact_type).toBe("read_calls");
    expect(reference).not.toHaveProperty("summary");
    expect(reference.instruction).toContain("wallet_batch_eth_call");
    expect(reference.instruction).toContain("unchanged");

    const id = reference.url.split("/artifact/")[1] ?? "";
    const stored = (await loadArtifact(env, id)) ?? "";
    expect(stored).not.toBe("");
    expect(keccak256(stringToHex(stored))).toBe(reference.integrity.value);
    expect(reference.bytes).toBe(new TextEncoder().encode(stored).length);
    expect(JSON.parse(stored)).toEqual(readCallsFixture());
    expect(store.size).toBe(1);
  });

  it("rewrites every nested quote candidate plan independently", async () => {
    const { env } = testEnv();
    const { value, replaced } = await referenceWalletArtifacts(artifactWriter(env), ORIGIN, {
      quotes: [
        { execution: { execution_plan: planFixture("1") } },
        { execution: { execution_plan: planFixture("8453") } },
        { execution: null, execution_unavailable: { code: "x" } },
      ],
    });
    expect(replaced).toBe(2);
    const result = value as {
      quotes: {
        execution: {
          execution_plan?: unknown;
          execution_plan_reference?: ReferenceShape;
        } | null;
      }[];
    };
    const firstPlan = await storedBody(
      env,
      result.quotes[0]?.execution?.execution_plan_reference,
    );
    const secondPlan = await storedBody(
      env,
      result.quotes[1]?.execution?.execution_plan_reference,
    );
    expect(firstPlan?.chain_id).toBe("1");
    expect(secondPlan?.chain_id).toBe("8453");
    expect(result.quotes[0]?.execution?.execution_plan).toBeUndefined();
    expect(result.quotes[2]?.execution).toBeNull();
    const urls = result.quotes
      .map((quote) => quote.execution)
      .filter(
        (execution): execution is NonNullable<typeof execution> =>
          execution !== null,
      )
      .map((execution) => execution.execution_plan_reference?.url);
    expect(new Set(urls).size).toBe(2);
  });

  it("rewrites nested read bundles and coexists with plan references", async () => {
    const { env } = testEnv();
    const { value, replaced } = await referenceWalletArtifacts(artifactWriter(env), ORIGIN, {
      execution_plan: planFixture(),
      pools: [
        { current_state_query: { read_calls: readCallsFixture("1") } },
        { current_state_query: { read_calls: readCallsFixture("8453") } },
      ],
    });
    expect(replaced).toBe(3);
    const result = value as {
      execution_plan_reference?: ReferenceShape;
      pools: {
        current_state_query: {
          read_calls?: unknown;
          read_calls_reference?: ReferenceShape;
        };
      }[];
    };
    expect(result.execution_plan_reference?.url).toContain("/artifact/");
    expect(result.execution_plan_reference?.artifact_type).toBe(
      "execution_plan",
    );
    const firstBundle = await storedBody(
      env,
      result.pools[0]?.current_state_query.read_calls_reference,
    );
    const secondBundle = await storedBody(
      env,
      result.pools[1]?.current_state_query.read_calls_reference,
    );
    expect(firstBundle?.chain_id).toBe("1");
    expect(secondBundle?.chain_id).toBe("8453");
    expect(result.pools[0]?.current_state_query.read_calls).toBeUndefined();
    const urls = result.pools.map(
      (pool) => pool.current_state_query.read_calls_reference?.url,
    );
    expect(new Set(urls).size).toBe(2);
  });

  it("leaves results without wallet payloads untouched and stores nothing", async () => {
    const { env, store } = testEnv();
    const input = {
      tokens: [{ symbol: "ETH" }],
      execution_plan: { schema_version: "2", ordered_steps: [] },
      nested: { execution_plan: "not a plan" },
    };
    const { value, replaced } = await referenceWalletArtifacts(
      artifactWriter(env),
      ORIGIN,
      input,
    );
    expect(replaced).toBe(0);
    expect(value).toEqual(input);
    expect(store.size).toBe(0);
  });

  it("leaves invalid read bundles inline and stores nothing", async () => {
    const { env, store } = testEnv();
    const oversized = {
      chain_id: "1",
      calls: Array.from({ length: 4097 }, (_, index) => ({
        id: `call-${index}`,
        to: "0xF68F25CA6C817733b7B15a42191AE72A34d56a2B",
        data: "0x1234",
      })),
    };
    const input = {
      read_calls: { chain_id: "1", calls: [], fork_id: "smuggled" },
      unknown_field: {
        read_calls: { ...readCallsFixture(), extra_field: true },
      },
      no_chain: { read_calls: { calls: readCallsFixture().calls } },
      bad_address: {
        read_calls: {
          chain_id: "1",
          calls: [{ to: "0x123", data: "0x" }],
        },
      },
      oversized: { read_calls: oversized },
      not_an_object: { read_calls: "fetch these calls" },
    };
    const { value, replaced } = await referenceWalletArtifacts(
      artifactWriter(env),
      ORIGIN,
      input,
    );
    expect(replaced).toBe(0);
    expect(value).toEqual(input);
    expect(store.size).toBe(0);
  });
});

describe("D1 artifact lifetime and integrity", () => {
  afterEach(() => setSystemTime());

  const issue = (env: Env, chainId = "1") =>
    storeArtifact(artifactWriter(env), ORIGIN, { artifactType: "execution_plan", body: planFixture(chainId) });
  const idOf = (reference: ReferenceShape) => reference.url.slice(`${ORIGIN}/artifact/`.length);

  it("gives identical bodies independent lifetimes and reuses only expired rows", async () => {
    const { env, store } = testEnv();
    const now = Date.now();
    setSystemTime(now);
    const first = await issue(env);
    setSystemTime(now + 60_000);
    const second = await issue(env);
    expect(second.integrity).toEqual(first.integrity);
    expect(second.url).not.toBe(first.url);
    expect(store.size).toBe(2);

    setSystemTime(now + ARTIFACT_TTL_SECONDS * 1000);
    expect(await storedBody(env, first)).toEqual(planFixture());
    const third = await issue(env, "8453");
    expect(store.size).toBe(3);
    setSystemTime(now + ARTIFACT_TTL_SECONDS * 1000 + 1);
    const prepare = spyOn(store, "prepare");
    expect(await loadArtifact(env, idOf(first))).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
    const fourth = await issue(env, "10");
    expect(store.size).toBe(3);
    expect(await storedBody(env, second)).toEqual(planFixture());
    expect(await storedBody(env, third)).toEqual(planFixture("8453"));
    expect(await storedBody(env, fourth)).toEqual(planFixture("10"));
  });

  it("confirms a lagging replica miss once on the primary and serves replica hits directly", async () => {
    const replica = fakeArtifactStore({ isReplica: true });
    const store = fakeArtifactStore({ replica });
    const env = { ARTIFACT_STORE: store } as unknown as Env;
    const ref = await issue(env);
    expect(store.size).toBe(1);
    expect(replica.size).toBe(0);
    const session = spyOn(store, "withSession");
    const primaryRead = spyOn(store, "prepare");
    const replicaRead = spyOn(replica, "prepare");
    expect(await storedBody(env, ref)).toEqual(planFixture());
    expect(session).toHaveBeenCalledWith("first-unconstrained");
    expect(replicaRead).toHaveBeenCalledTimes(1);
    expect(primaryRead).toHaveBeenCalledTimes(1);

    const { k, body } = store.sqlite.query<{ k: string; body: string }, []>("SELECT k, body FROM artifacts").get()!;
    replica.sqlite.query("INSERT INTO artifacts(k, body) VALUES(?1, ?2)").run(k, body);
    expect(await storedBody(env, ref)).toEqual(planFixture());
    expect(replicaRead).toHaveBeenCalledTimes(2);
    expect(primaryRead).toHaveBeenCalledTimes(1);

    // Even a replica that still has the expired bytes is never queried.
    setSystemTime(Date.now() + ARTIFACT_TTL_SECONDS * 1000 + 1);
    expect(await loadArtifact(env, idOf(ref))).toBeNull();
    expect(session).toHaveBeenCalledTimes(2);
  });

  it("does not retry a primary miss, and never converts a failed confirmation to a 404", async () => {
    const { env, store } = testEnv();
    const ref = await issue(env);
    store.clear();
    const prepare = spyOn(store, "prepare");
    expect(await loadArtifact(env, idOf(ref))).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(1);

    const lagging = fakeArtifactStore({ replica: fakeArtifactStore({ isReplica: true }) });
    lagging.sqlite.exec("ALTER TABLE artifacts RENAME TO unavailable");
    await expect(loadArtifact({ ...env, ARTIFACT_STORE: lagging }, idOf(ref))).rejects.toThrow();
  });

  it("prunes idle expired rows in bounded batches without deleting a valid reference", async () => {
    const { env, store } = testEnv();
    const now = Date.now();
    setSystemTime(now);
    await Promise.all(Array.from({ length: 101 }, () => issue(env)));
    setSystemTime(now + 1);
    const live = await issue(env);
    const boundary = now + ARTIFACT_TTL_SECONDS * 1000;
    await pruneOldRows(store, boundary);
    expect(store.size).toBe(102);
    await pruneOldRows(store, boundary + 1);
    expect(store.size).toBe(2);
    await pruneOldRows(store, boundary + 1);
    expect(store.size).toBe(1);
    expect(await storedBody(env, live)).toEqual(planFixture());
  });

  it("rejects a changed URL, noncanonical encoding and a substituted ciphertext", async () => {
    const { env, store } = testEnv();
    const ref = await issue(env);
    const id = idOf(ref);
    const altered = id.slice(0, 12) + (id[12] === "A" ? "B" : "A") + id.slice(13);
    expect(await loadArtifact(env, altered)).toBeNull();
    // The last four base64url bits are padding. An alias would decode to the same bytes.
    const noncanonical = id.slice(0, -1) + ({ A: "B", Q: "R", g: "h", w: "x" }[id.slice(-1)]);
    expect(await loadArtifact(env, noncanonical)).toBeNull();
    const { body } = store.sqlite.query<{ body: string }, []>("SELECT body FROM artifacts").get()!;
    const other = await issue(env, "8453");
    store.sqlite.query("UPDATE artifacts SET body = ?1").run(body);
    await expect(loadArtifact(env, idOf(other))).rejects.toThrow();
    expect(await storedBody(env, ref)).toEqual(planFixture());
  });

  it("issues no reference if SQLite does not confirm insertion", async () => {
    const { env, store } = testEnv();
    store.sqlite.exec("CREATE TRIGGER decline BEFORE INSERT ON artifacts BEGIN SELECT RAISE(IGNORE); END");
    await expect(issue(env)).rejects.toMatchObject({ code: "artifact_store_unavailable" });
    expect(store.size).toBe(0);
  });

  it("round-trips compressible Unicode JSON larger than the D1 row limit byte-for-byte", async () => {
    const { env, store } = testEnv();
    const body = { name: "プール✨".repeat(180_000), tokens: [] };
    const ref = await storeArtifact(artifactWriter(env), ORIGIN, { artifactType: "token_list", body });
    expect(ref.bytes).toBeGreaterThan(2_000_000);
    const row = store.sqlite.query<{ n: number }, []>("SELECT length(body) AS n FROM artifacts").get()!;
    expect(row.n).toBeLessThanOrEqual(MAX_STORED_BYTES);
    const text = await loadArtifact(env, idOf(ref));
    expect(text).toBe(JSON.stringify(body));
    expect(keccak256(stringToHex(text!))).toBe(ref.integrity.value);
  });

  for (const [description, name] of [
    ["incompressible data beyond the D1 record budget", () => randomBytes(1_600_000).toString("base64")],
    ["compressible data beyond the raw byte limit", () => "€".repeat(Math.ceil(MAX_RAW_BYTES / 3))],
  ] as const) {
    it(`rejects ${description} before writing`, async () => {
      const { env, store } = testEnv();
      const prepare = spyOn(store, "prepare");
      const body = { name: name(), tokens: [] };
      await expect(storeArtifact(artifactWriter(env), ORIGIN, { artifactType: "token_list", body }))
        .rejects.toMatchObject({ code: "artifact_too_large" });
      expect(prepare).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });
  }
});

describe("token list artifacts", () => {
  it("stores a list and commits to the exact bytes served", async () => {
    const env = { ARTIFACT_STORE: fakeArtifactStore() } as unknown as Env;
    const body = {
      name: "Ekubo canonical token list",
      tokens: [
        {
          chain_id: "1",
          address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
          symbol: "USDC",
          name: "USD Coin",
          decimals: 6,
        },
      ],
    };
    const reference = await storeArtifact(artifactWriter(env), ORIGIN, {
      artifactType: "token_list",
      body,
    });

    expect(reference.kind).toBe("artifact_reference");
    expect(reference.artifact_type).toBe("token_list");
    expect(reference.instruction).toContain("propose-tokens");

    const stored = await loadArtifact(
      env,
      reference.url.slice(`${ORIGIN}/artifact/`.length),
    );
    expect(stored).not.toBeNull();
    expect(reference.integrity.value).toBe(
      keccak256(stringToHex(stored as string)),
    );
    expect(reference.bytes).toBe(
      new TextEncoder().encode(stored as string).length,
    );
    expect(JSON.parse(stored as string)).toEqual(body);
  });

  it("does not share an instruction with the other artifact types", async () => {
    const env = { ARTIFACT_STORE: fakeArtifactStore() } as unknown as Env;
    const list = await storeArtifact(artifactWriter(env), ORIGIN, {
      artifactType: "token_list",
      body: { name: "L", tokens: [] },
    });
    const plan = await storeArtifact(artifactWriter(env), ORIGIN, {
      artifactType: "execution_plan",
      body: planFixture(),
    });
    expect(list.instruction).not.toBe(plan.instruction);
  });
});

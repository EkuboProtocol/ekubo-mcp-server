import { describe, expect, it } from "bun:test";
import { getAddress, zeroAddress } from "viem";
import { type Env, ServiceError } from "../src/core.js";
import { getPairOhlc, type PairOhlcInput } from "../src/pair-ohlc.js";

const env = { EKUBO_API_URL: "https://api.test" } as Env;
const usdc = getAddress("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const hour = 3600;
const start = 1_728_000_000;
const pair = { chainId: "1", baseToken: zeroAddress, quoteToken: usdc };
const request = { ...pair, start, end: start + hour };
const native = { address: zeroAddress, chain_id: "0x1", decimals: 18 };
const usd = { address: usdc.toLowerCase(), chain_id: "0x1", decimals: 6 };
const tokens = [usd, native];

function candle(at = start) {
  return {
    start: new Date(at * 1000).toISOString(),
    open: 2.6394e-9, high: 2.6502e-9, low: 2.6372e-9, close: 2.6448e-9,
    volume_base: "137964328940192001", volume_quote: "370862000", swap_count: 4,
  };
}

function history(url: URL) {
  return {
    base_token: "0x0", quote_token: usdc.toLowerCase(),
    timestamp: (start + 86_400) * 1000 + 444,
    interval: Number(url.searchParams.get("interval")),
    start: Number(url.searchParams.get("start")) * 1000,
    end: Number(url.searchParams.get("end")) * 1000,
    data: [] as unknown[],
  };
}

function api(overrides: Record<string, unknown> = {}, metadata: unknown = tokens, seen: URL[] = []) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    seen.push(url);
    if (url.pathname === "/tokens/batch") return Response.json(metadata);
    return Response.json({ ...history(url), ...overrides });
  }) as typeof fetch;
}

async function expectFailure(promise: Promise<unknown>, code: string, field?: string) {
  const error = await promise.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ServiceError);
  const failure = error as ServiceError;
  expect(failure.code).toBe(code);
  if (field) expect(failure.message).toContain(field);
  expect(failure.message + JSON.stringify(failure.details)).not.toContain("secret");
}

describe("get_pair_ohlc", () => {
  it("keeps raw volume exact and scales API prices and timestamps for EVM charts", async () => {
    const seen: URL[] = [];
    const page = await getPairOhlc(env, request, api({ data: [candle()] }, tokens, seen));
    expect(seen.map((url) => url.pathname)).toContain(`/price/1/${zeroAddress}/${usdc}/ohlc`);
    expect(seen.find((url) => url.pathname === "/tokens/batch")?.searchParams.getAll("id")).toEqual([
      `1:${zeroAddress}`, `1:${usdc}`,
    ]);
    expect(page).toMatchObject({
      chain_id: "1", base_token: zeroAddress, quote_token: usdc, base_decimals: 18, quote_decimals: 6,
      base_multiplier: "1", quote_multiplier: "1", as_of: start + 86400,
      start, end: start + hour, interval_seconds: hour, next_end: null,
    });
    expect(page.candles).toEqual([{
      start, swap_count: 4,
      open: "0.0000000026394", high: "0.0000000026502", low: "0.0000000026372", close: "0.0000000026448",
      volume_base: "137964328940192001", volume_quote: "370862000",
      display: {
        open: "2639.4", high: "2650.2", low: "2637.2", close: "2644.8",
        volume_base: "0.137964328940192001", volume_quote: "370.862",
      },
    }]);
  });

  it("keeps the API's reversed orientation and applies quote over base multipliers only once", async () => {
    const result = await getPairOhlc(env, { ...request, baseToken: usd.address, quoteToken: zeroAddress }, api({
      base_token: usd.address, quote_token: "0x0",
      data: [{
        ...candle(),
        open: 400000000, high: 500000000, low: 300000000, close: 450000000,
        volume_base: "370862000", volume_quote: "137964328940192001",
      }],
    }, [{ ...native, multiplier: "2" }, { ...usd, multiplier: "0.5" }]));
    expect(result.base_token).toBe(usdc);
    expect(result.candles[0].display).toEqual({
      open: "0.0016", high: "0.002", low: "0.0012", close: "0.0018",
      volume_base: "185.431", volume_quote: "0.275928657880384002",
    });
  });

  it("keeps tiny prices and all 18 decimals of a multiplier through chart conversion", async () => {
    const row = { ...candle(), open: 1e-32, high: 1e-32, low: 1e-32, close: 1e-32, volume_quote: "1" };
    const page = await getPairOhlc(env, request, api({ data: [row] }, [
      native, { ...usd, multiplier: "1.000000000000000001" },
    ]));
    expect(page.candles[0].open).toBe("0." + "0".repeat(31) + "1");
    expect(page.candles[0].display.open).toBe("0." + "0".repeat(19) + "1000000000000000001");
    expect(page.candles[0].display.volume_quote).toBe("0.000001000000000000000001");
  });

  it("defaults to 60 hourly buckets, and caps each page at 120 buckets and 30 days", async () => {
    const latest = await getPairOhlc(env, pair, api());
    expect(latest.end - latest.start).toBe(60 * hour);
    expect(latest.end % hour).toBe(0);
    expect(latest.candles).toEqual([]);
    expect(latest.next_end).toBe(latest.start);
    const wide = { ...pair, pageSize: 120, end: start };
    const seconds = await getPairOhlc(env, { ...wide, intervalSeconds: 60 }, api());
    expect(seconds.end - seconds.start).toBe(120 * 60);
    const days = await getPairOhlc(env, { ...wide, intervalSeconds: 86400 }, api());
    expect(days.end - days.start).toBe(30 * 86400);
  });

  it("accepts the API's inclusive 121st boundary row on a full 120-bucket page", async () => {
    const data = Array.from({ length: 121 }, (_, i) => candle(start + i * hour));
    const page = await getPairOhlc(env, { ...request, end: start + 120 * hour, pageSize: 120 }, api({ data }));
    expect(page.candles).toHaveLength(120);
    expect(page.candles.at(-1)?.start).toBe(start + 119 * hour);
    expect(page.next_end).toBeNull();
  });

  it("rounds outward from the API's 2000 origin for arbitrary bucket sizes", async () => {
    const boundary = 946_684_800 + 61 * 100000;
    const page = await getPairOhlc(env, {
      ...pair, intervalSeconds: 61, start: boundary + 7, end: boundary + 62,
    }, api({ data: [candle(boundary)] }));
    expect(page.start).toBe(boundary);
    expect(page.end).toBe(boundary + 122);
    expect(page.next_end).toBeNull();
  });

  it("pages back through empty windows and removes the inclusive SQL endpoint without filling gaps", async () => {
    const window = { ...pair, start, end: start + 5 * hour, pageSize: 2 };
    const first = await getPairOhlc(env, window, api({ data: [candle(start + 3 * hour), candle(window.end)] }));
    expect(first.candles.map((row) => row.start)).toEqual([start + 3 * hour]);
    expect(first.next_end).toBe(start + 3 * hour);
    const second = await getPairOhlc(env, { ...window, end: first.next_end! }, api({ data: [candle(first.start)] }));
    expect(second.candles).toEqual([]);
    expect(second.next_end).toBe(start + hour);
    const last = await getPairOhlc(env, { ...window, end: second.next_end! }, api({ data: [candle()] }));
    expect(last.candles.map((row) => row.start)).toEqual([start]);
    expect(last.next_end).toBeNull();
  });

  it("rejects unsupported chains, malformed pair identifiers and invalid time windows before fetching", async () => {
    const seen: URL[] = [];
    const cases: [Partial<PairOhlcInput>, string, string][] = [
      [{ chainId: "4326" }, "unsupported_chain", "chain_id"],
      [{ baseToken: "0x0" }, "invalid_address", "base_token"],
      [{ quoteToken: "../tokens" }, "invalid_address", "quote_token"],
      [{ quoteToken: zeroAddress }, "invalid_pair", "quote_token"],
      [{ intervalSeconds: 59 }, "invalid_range", "interval_seconds"],
      [{ intervalSeconds: 30 * 86400 + 1 }, "invalid_range", "interval_seconds"],
      [{ start: -1 }, "invalid_range", "start"],
      [{ end: start }, "invalid_range", "end"],
      [{ end: start * 1000 }, "invalid_range", "end"],
      [{ pageSize: 121 }, "invalid_range", "page_size"],
      [{ pageSize: 0.5 }, "invalid_range", "page_size"],
    ];
    for (const [input, code, field] of cases) {
      await expectFailure(getPairOhlc(env, { ...request, ...input }, api({}, tokens, seen)), code, field);
    }
    expect(seen).toHaveLength(0);
  });

  it("rejects crossed pairs, incorrect ranges, malformed candles and invalid token identities", async () => {
    const row = candle();
    for (const invalid of [
      { base_token: usd.address }, { quote_token: "0x0" }, { interval: 301 }, { start }, { end: request.end },
      { data: [row, row] }, { data: [candle(start - hour)] }, { data: [candle(start + 1)] },
      { data: [{ ...row, volume_base: 9999999999999999 }] }, { data: [{ ...row, volume_quote: "secret" }] },
      { data: [{ ...row, swap_count: -1 }] }, { data: [{ ...row, high: row.low }] },
      { data: [{ ...row, low: 0 }] }, { data: [{ ...row, open: "secret" }] },
    ]) {
      await expectFailure(getPairOhlc(env, request, api(invalid)), "invalid_upstream_response");
    }
    for (const invalid of [
      [native, native], [{ ...native, chain_id: "0x2" }, usd], [native, { ...usd, address: "0x1" }],
      [native, { ...usd, decimals: -1 }], [native, { ...usd, multiplier: "0" }],
      [native, { ...usd, multiplier: "1.0000000000000000001" }],
    ]) {
      await expectFailure(getPairOhlc(env, request, api({}, invalid)), "invalid_upstream_response");
    }
    await expectFailure(getPairOhlc(env, request, api({}, [native])), "token_not_found", "quote_token");
  });

  it("sanitizes HTTP, JSON, network and timeout failures on both upstream requests", async () => {
    const errors: [() => Response, string][] = [
      [() => Response.json({ error: "secret", code: "secret" }, { status: 503 }), "upstream_error"],
      [() => new Response("secret"), "invalid_upstream_response"],
      [() => { throw new Error("secret"); }, "upstream_error"],
      [() => { throw new DOMException("secret", "TimeoutError"); }, "upstream_timeout"],
    ];
    for (const [fail, code] of errors) {
      for (const failTokens of [true, false]) {
        const fetcher = (async (url: RequestInfo | URL) => {
          if (String(url).includes("/tokens/batch") === failTokens) return fail();
          return api()(url);
        }) as typeof fetch;
        await expectFailure(getPairOhlc(env, request, fetcher), code);
      }
    }
  });
});

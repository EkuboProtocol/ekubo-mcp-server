import { formatUnits, getAddress, isAddress } from "viem";
import { z } from "zod";
import { EVM_HISTORY_CHAINS } from "./chain-support.js";
import { type Env, getTokens, ServiceError } from "./core.js";

export interface PairOhlcInput {
  chainId: string;
  baseToken: string;
  quoteToken: string;
  intervalSeconds?: number;
  start?: number;
  end?: number;
  pageSize?: number;
}

const MAX_WINDOW = 30 * 86_400;
const BUCKET_ORIGIN = 946_684_800; // PostgreSQL date_bin origin, 2000-01-01 UTC
const MAX_SECONDS = 999_999_999_999;

function bounded(value: number, min: number, max: number, label: string) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ServiceError("invalid_range", `${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function pageWindow(input: PairOhlcInput) {
  const interval = bounded(input.intervalSeconds ?? 3600, 60, MAX_WINDOW, "interval_seconds");
  const size = bounded(input.pageSize ?? 60, 1, 120, "page_size");
  const from = bounded(input.start ?? 0, 0, MAX_SECONDS, "start");
  const until = bounded(input.end ?? Math.ceil(Date.now() / 1000), 1, MAX_SECONDS, "end");
  if (from >= until) {
    throw new ServiceError("invalid_range", "start must be before end. Use Unix seconds.");
  }

  // Align before paging. The API widens partial buckets to these boundaries.
  const first = Math.max(0, BUCKET_ORIGIN + Math.floor((from - BUCKET_ORIGIN) / interval) * interval);
  const end = BUCKET_ORIGIN + Math.ceil((until - BUCKET_ORIGIN) / interval) * interval;
  const count = Math.min(size, Math.floor(MAX_WINDOW / interval));
  const start = Math.max(first, end - count * interval);
  return { start, end, interval, nextEnd: start > first ? start : null };
}

function address(value: string, label: string) {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new ServiceError("invalid_address", `${label} must be a 20-byte EVM address. Use the zero address for native currency.`);
  }
  return getAddress(value);
}

function parseRequest(input: PairOhlcInput) {
  if (!EVM_HISTORY_CHAINS.has(input.chainId)) {
    throw new ServiceError("unsupported_chain", `Use a supported EVM chain_id for pair history (${[...EVM_HISTORY_CHAINS].join(", ")}).`);
  }
  const base = address(input.baseToken, "base_token");
  const quote = address(input.quoteToken, "quote_token");
  if (base === quote) throw new ServiceError("invalid_pair", "quote_token must differ from base_token.");
  return { chainId: input.chainId, base, quote, ...pageWindow(input) };
}

type PairRequest = ReturnType<typeof parseRequest>;

const apiAddress = z.string().regex(/^0x[0-9a-fA-F]{1,40}$/).transform((v) => BigInt(v));
const price = z.number().positive();
const volume = z.string().regex(/^[1-9]\d{0,99}$/);
const candleSchema = z.object({
  start: z.iso.datetime(),
  open: price, high: price, low: price, close: price,
  volume_base: volume, volume_quote: volume,
  swap_count: z.number().int().positive(),
});
const historySchema = z.object({
  timestamp: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  interval: z.number().int().positive(),
  base_token: apiAddress, quote_token: apiAddress,
  data: z.array(candleSchema).max(121),
});
const tokenSchema = z.object({
  chain_id: z.string(),
  address: apiAddress,
  decimals: z.number().int().min(0).max(255),
  multiplier: z.string().regex(/^\d{1,78}(?:\.\d{1,18})?$/),
});

function invalidResponse(): never {
  throw new ServiceError("invalid_upstream_response", "Pair history or token metadata was inconsistent. Retry get_pair_ohlc.");
}

async function loadHistory(env: Env, request: PairRequest, fetcher: typeof fetch) {
  const { chainId, base, quote, start, end, interval } = request;
  const url = new URL(`/price/${chainId}/${base}/${quote}/ohlc`, env.EKUBO_API_URL);
  url.search = new URLSearchParams({ interval: String(interval), start: String(start), end: String(end) }).toString();
  const signal = AbortSignal.timeout(20_000);
  try {
    const [response, tokens] = await Promise.all([
      fetcher(url, { headers: { accept: "application/json" }, signal, redirect: "manual" }),
      getTokens(env, { tokens: [{ chainId, address: base }, { chainId, address: quote }] }, fetcher),
    ]);
    if (response.ok) return { body: await response.json(), tokens };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) {
      throw new ServiceError("upstream_timeout", "Pair history request timed out. Retry get_pair_ohlc.", { retryable: true });
    }
    if (error instanceof SyntaxError || (error instanceof ServiceError && error.code === "invalid_upstream_response")) {
      invalidResponse();
    }
  }
  throw new ServiceError("upstream_error", "Could not fetch pair history and token metadata. Retry get_pair_ohlc.");
}

function tokenScale(token: z.infer<typeof tokenSchema>) {
  const [whole, fraction = ""] = token.multiplier.split(".");
  const scaled = BigInt(whole + fraction.padEnd(18, "0"));
  if (scaled === 0n) invalidResponse();
  return { decimals: token.decimals, multiplier: token.multiplier, scaled };
}

function tokenUnits(rows: unknown, request: PairRequest) {
  const result = z.array(tokenSchema).max(2).safeParse(rows);
  if (!result.success) invalidResponse();
  const pair = [BigInt(request.base), BigInt(request.quote)];
  const units = new Map<bigint, ReturnType<typeof tokenScale>>();
  for (const token of result.data) {
    if (token.chain_id !== request.chainId || !pair.includes(token.address) || units.has(token.address)) {
      invalidResponse();
    }
    units.set(token.address, tokenScale(token));
  }
  const base = units.get(pair[0]);
  const quote = units.get(pair[1]);
  if (!base || !quote) {
    const missing = base ? "quote_token" : "base_token";
    throw new ServiceError("token_not_found", `No metadata for ${missing}. Check chain_id and ${missing} with get_token.`);
  }
  return { base, quote };
}

type Units = ReturnType<typeof tokenUnits>;

function verifyHistory(body: unknown, request: PairRequest) {
  const parsed = historySchema.safeParse(body);
  if (!parsed.success) invalidResponse();
  const history = parsed.data;
  if (
    history.base_token !== BigInt(request.base) || history.quote_token !== BigInt(request.quote) ||
    history.interval !== request.interval || history.start !== request.start * 1000 || history.end !== request.end * 1000
  ) invalidResponse();
  return history;
}

// The API already emits IEEE-754 prices. Use each number's shortest round-trip
// decimal for the raw price and integer arithmetic for subsequent scaling.
function priceStrings(value: number, { base, quote }: Units) {
  const [mantissa, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = fraction.length - Number(exponent);
  const digits = BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -scale));
  const places = Math.max(0, scale);
  const numerator = digits * quote.scaled * 10n ** BigInt(base.decimals);
  const denominator = base.scaled * 10n ** BigInt(quote.decimals + places);
  // Preserve sub-unit prices, including very small values. Multiplier ratios
  // can repeat indefinitely, so retain at least 18 significant digits.
  const precision = 18 + Math.max(0, denominator.toString().length - numerator.toString().length);
  const rounded = (numerator * 10n ** BigInt(precision) + denominator / 2n) / denominator;
  return { raw: formatUnits(digits, places), display: formatUnits(rounded, precision) };
}

function formatCandle(row: z.infer<typeof candleSchema>, start: number, units: Units) {
  if (row.low > Math.min(row.open, row.close) || row.high < Math.max(row.open, row.close)) invalidResponse();
  const open = priceStrings(row.open, units);
  const high = priceStrings(row.high, units);
  const low = priceStrings(row.low, units);
  const close = priceStrings(row.close, units);
  return {
    start, swap_count: row.swap_count,
    open: open.raw, high: high.raw, low: low.raw, close: close.raw,
    volume_base: row.volume_base, volume_quote: row.volume_quote,
    display: {
      open: open.display, high: high.display, low: low.display, close: close.display,
      volume_base: formatUnits(BigInt(row.volume_base) * units.base.scaled, units.base.decimals + 18),
      volume_quote: formatUnits(BigInt(row.volume_quote) * units.quote.scaled, units.quote.decimals + 18),
    },
  };
}

function pageCandles(rows: z.infer<typeof candleSchema>[], request: PairRequest, units: Units) {
  const candles = [];
  let previous = -1;
  for (const row of rows) {
    const start = Date.parse(row.start) / 1000;
    if (start <= previous || start < request.start || start > request.end || (start - BUCKET_ORIGIN) % request.interval !== 0) {
      invalidResponse();
    }
    previous = start;
    // SQL uses an inclusive upper bound. A swap exactly at end belongs on
    // the newer page, whose first bucket also includes the rest of its trades.
    if (start < request.end) candles.push(formatCandle(row, start, units));
  }
  return candles;
}

export async function getPairOhlc(env: Env, input: PairOhlcInput, fetcher: typeof fetch = fetch) {
  const request = parseRequest(input);
  const { body, tokens } = await loadHistory(env, request, fetcher);
  const history = verifyHistory(body, request);
  const units = tokenUnits(tokens, request);
  return {
    chain_id: request.chainId, base_token: request.base, quote_token: request.quote,
    base_decimals: units.base.decimals, quote_decimals: units.quote.decimals,
    base_multiplier: units.base.multiplier, quote_multiplier: units.quote.multiplier,
    as_of: Math.floor(history.timestamp / 1000),
    start: request.start, end: request.end, interval_seconds: request.interval,
    next_end: request.nextEnd,
    candles: pageCandles(history.data, request, units),
    units: "OHLC prices are in raw quote units per raw base unit at API precision. Volumes are exact base units. Display values use current decimals and cached multipliers. Use these prices for historical charts only.",
    paging: "Unix seconds, rounded outward to whole buckets. End is exclusive. The current bucket can be partial. Reuse next_end as end for older windows. Empty buckets are omitted and a cursor does not guarantee older trades.",
  };
}

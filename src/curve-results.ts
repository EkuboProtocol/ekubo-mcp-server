import { decodeFunctionResult, type Abi } from "viem";
import { z } from "zod";
import type { ReadCall } from "./abi-decode.js";
import { ServiceError } from "./core.js";
import { catalogSummary } from "./mcp-catalog.js";

/**
 * Decodes the user's wallet_batch_eth_call results for a Curve read bundle
 * and runs the bundle's checks on the server, so an agent never hand-decodes
 * an ABI word (a raw `0x00…00` is `false`, not `"0"`). The server re-derives
 * the bundle it issued, so only ids it asked for are read and each is decoded
 * with that call's own ABI.
 */

/** One quote bundle holds at most ~30 calls (identity, eight balances or the reward list). */
const MAX_WALLET_RESULTS = 64;

export const walletResultsInput = z
  .array(
    catalogSummary(
      z.looseObject({
        id: z.string().min(1).max(128),
        success: z.boolean().optional(),
        return_data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/, "must be 0x-prefixed hex bytes"),
      }),
      "{id, success, return_data}",
    ),
  )
  .min(1)
  .max(MAX_WALLET_RESULTS);

export type WalletResults = z.output<typeof walletResultsInput>;
export type DecodedValue = string | boolean | readonly DecodedValue[];
export type DecodedResults = ReadonlyMap<string, DecodedValue>;
export type PoolCheck =
  | { call_id: string; equals: string | boolean | readonly string[] }
  | { call_id: string; one_of: readonly string[] };

const RERUN =
  "Pass the results array of wallet_batch_eth_call, run on this call's read_calls_reference, unchanged.";

function normalize(value: unknown): DecodedValue {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "boolean" || typeof value === "string") return value;
  throw new Error("unsupported decoded value");
}

function decodeOne(call: ReadCall, returnData: string): DecodedValue {
  const plan = call.decode as { abi: Abi; function_name: string };
  return normalize(
    decodeFunctionResult({ abi: plan.abi, functionName: plan.function_name, data: returnData as `0x${string}` } as never),
  );
}

function indexResults(results: WalletResults) {
  const byId = new Map<string, WalletResults[number]>();
  for (const result of results) {
    if (byId.has(result.id)) {
      throw new ServiceError("invalid_input", `results lists id ${result.id} twice. ${RERUN}`, {
        argument: "results",
        retryable: false,
      });
    }
    byId.set(result.id, result);
  }
  return byId;
}

type Unreadable = { call_id: string; reason: string };

function readOne(call: ReadCall, result: WalletResults[number] | undefined): DecodedValue | Unreadable {
  if (result === undefined) return { call_id: call.id, reason: "missing from results" };
  if (result.success === false) return { call_id: call.id, reason: "the call failed in the wallet" };
  try {
    return decodeOne(call, result.return_data);
  } catch {
    return { call_id: call.id, reason: `return_data (${(result.return_data.length - 2) / 2} bytes) does not decode as this call's result` };
  }
}

function isUnreadable(value: DecodedValue | Unreadable): value is Unreadable {
  return typeof value === "object" && !Array.isArray(value) && "reason" in value;
}

/** Decodes every call of the bundle; any missing, failed or undecodable result refuses the whole set. */
export function decodeWalletResults(calls: readonly ReadCall[], results: WalletResults): DecodedResults {
  const byId = indexResults(results);
  const decoded = new Map<string, DecodedValue>();
  const unreadable: Unreadable[] = [];
  for (const call of calls) {
    const value = readOne(call, byId.get(call.id));
    if (isUnreadable(value)) unreadable.push(value);
    else decoded.set(call.id, value);
  }
  if (unreadable.length > 0) {
    throw new ServiceError(
      "curve_read_failed",
      `${unreadable.map((entry) => `${entry.call_id}: ${entry.reason}`).join("; ")}. Nothing was prepared. ${RERUN} If a call fails again on a fresh run, the pool does not accept this request: stop.`,
      { argument: "results", unreadable, retryable: false },
    );
  }
  return decoded;
}

function sameValue(expected: DecodedValue, actual: DecodedValue | undefined): boolean {
  if (actual === undefined) return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((value, i) => sameValue(value, actual[i]));
  }
  if (typeof expected === "string" && typeof actual === "string") return expected.toLowerCase() === actual.toLowerCase();
  return expected === actual;
}

function holds(check: PoolCheck, actual: DecodedValue | undefined): boolean {
  if ("one_of" in check) return check.one_of.some((value) => sameValue(value, actual));
  return sameValue(check.equals, actual);
}

export type FailedCheck = { call_id: string; expected: unknown; actual: DecodedValue | null };

function show(value: unknown): string {
  return JSON.stringify(value);
}

/** Runs each check against the decoded results and refuses with call id, expected and actual for every failure. */
export function requireChecks(pool: string, checks: readonly PoolCheck[], decoded: DecodedResults) {
  const failed: FailedCheck[] = checks.flatMap((check) => {
    const actual = decoded.get(check.call_id);
    if (holds(check, actual)) return [];
    const expected = "one_of" in check ? { one_of: check.one_of } : check.equals;
    return [{ call_id: check.call_id, expected, actual: actual ?? null }];
  });
  if (failed.length === 0) return;
  throw new ServiceError(
    "curve_check_failed",
    `On-chain check failed for ${pool}: ${failed.map((entry) => `${entry.call_id} expected ${show(entry.expected)}, got ${show(entry.actual)}`).join("; ")}. The pool is not what Curve's API reports. Nothing was prepared; stop and do not act on this pool.`,
    { pool, argument: "results", failed_checks: failed, retryable: false },
  );
}

export function decodedString(decoded: DecodedResults, id: string): string {
  return decoded.get(id) as string;
}

export function decodedStrings(decoded: DecodedResults, id: string): string[] {
  return [...(decoded.get(id) as readonly string[])];
}

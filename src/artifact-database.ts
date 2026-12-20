import { Buffer } from "node:buffer";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { type Env, ServiceError } from "./core.js";

export const ARTIFACT_TTL_SECONDS = 3600;
export const MAX_RAW_BYTES = 16 * 1024 * 1024;
// D1 limits a whole row to 2,000,000 bytes. Leave room for its key and framing.
export const MAX_STORED_BYTES = 1_900_000;

type Stores = Pick<Env, "ARTIFACT_STORE" | "ARTIFACT_STORE_ENAM">;
export type ArtifactWriter = { db: D1Database; prefix: "v2_" | "na_" };

// Select once per MCP request. All pre-existing v2_ links belong to Europe.
export function artifactWriter(env: Stores, continent?: unknown): ArtifactWriter {
  if (env.ARTIFACT_STORE_ENAM && (continent === "NA" || continent === "SA")) {
    return { db: env.ARTIFACT_STORE_ENAM, prefix: "na_" };
  }
  return { db: env.ARTIFACT_STORE, prefix: "v2_" };
}

// Reuse the oldest expired row in the same atomic statement as issuance.
// The expiry prefix lets the primary key serve both queries without another
// index. Moving an expired key costs one row write, as does a fresh insert.
const WRITE_SQL = `
  INSERT INTO artifacts(k, body)
  VALUES (
    COALESCE((SELECT k FROM artifacts WHERE k < ?1 ORDER BY k LIMIT 1), ?2),
    ?3
  )
  ON CONFLICT(k) DO UPDATE SET k = ?2, body = excluded.body
  WHERE artifacts.k < ?1
  RETURNING k`;
const READ_SQL = "SELECT body FROM artifacts WHERE k = ?1";
const PRUNE_SQL = `DELETE FROM artifacts WHERE k IN
  (SELECT k FROM artifacts WHERE k < ?1 ORDER BY k LIMIT 100)`;

function clockKey(ms: number) {
  return ms.toString(16).padStart(12, "0");
}

// The URL carries a six-byte expiry and a fresh 128-bit decryption key.
// D1 (including Time Travel) only sees a digest and authenticated ciphertext.
async function credentials(raw: Buffer<ArrayBuffer>, use: "encrypt" | "decrypt") {
  const [digest, key] = await Promise.all([
    crypto.subtle.digest("SHA-256", raw),
    crypto.subtle.importKey("raw", raw.subarray(6), "AES-GCM", false, [use]),
  ]);
  const k = raw.subarray(0, 6).toString("hex") + Buffer.from(digest).toString("hex");
  return { k, key, additionalData: Buffer.from("ekubo-artifact-v2|" + k) };
}

function parseId(id: string, now: number) {
  const match = /^(v2_|na_)([0-9a-zA-Z_-]{30})$/.exec(id);
  if (!match) return null;
  const raw = Buffer.from(match[2], "base64url");
  if (raw.toString("base64url") !== match[2] || raw.readUIntBE(0, 6) < now) return null;
  return { prefix: match[1], raw };
}

function tooLarge() {
  return new ServiceError(
    "artifact_too_large",
    "The wallet payload is too large. Reduce the page size or narrow the request and run the tool again.",
    { retryable: false },
  );
}

function pack(bytes: Buffer) {
  if (bytes.length > MAX_RAW_BYTES) throw tooLarge();
  const compressed = bytes.length > 8192 ? deflateRawSync(bytes, { level: 1 }) : bytes;
  const data = compressed.length < bytes.length ? compressed : bytes;
  // One codec byte, a 12-byte IV and a 16-byte tag, then base64 for D1.
  if (4 * Math.ceil((data.length + 29) / 3) > MAX_STORED_BYTES) throw tooLarge();
  return Buffer.concat([Buffer.from([data === bytes ? 0 : 1]), data]);
}

function unpack(bytes: Buffer) {
  if (bytes[0] === 0) return bytes.subarray(1).toString("utf8");
  if (bytes[0] !== 1) throw new Error("Unknown artifact encoding");
  return inflateRawSync(bytes.subarray(1), { maxOutputLength: MAX_RAW_BYTES }).toString("utf8");
}

export async function putArtifact({ db, prefix }: ArtifactWriter, bytes: Buffer) {
  const now = Date.now();
  const raw = Buffer.from(crypto.getRandomValues(new Uint8Array(22)));
  raw.writeUIntBE(now + ARTIFACT_TTL_SECONDS * 1000, 0, 6);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { k, key, additionalData } = await credentials(raw, "encrypt");
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData }, key, pack(bytes),
  );
  const body = Buffer.concat([iv, Buffer.from(ciphertext)]).toString("base64");
  const result = await db.prepare(WRITE_SQL).bind(clockKey(now), k, body).all<{ k: string }>();
  if (!result.success || result.results[0]?.k !== k) throw new Error("Artifact commit unconfirmed");
  return prefix + raw.toString("base64url");
}

export async function getArtifact(env: Stores, id: string) {
  const parsed = parseId(id, Date.now());
  if (!parsed) return null;
  const { prefix, raw } = parsed;
  // A wallet can fetch from anywhere. Only the issuing database owns this ID.
  const db = prefix === "na_" ? env.ARTIFACT_STORE_ENAM : env.ARTIFACT_STORE;
  if (!db) throw new Error("Regional artifact database unavailable");
  const { k, key, additionalData } = await credentials(raw, "decrypt");
  // A link's bytes never change. A nearby replica can serve a hit, but a
  // missing row may be replication lag. Only the primary can confirm absence.
  const lookup = (source: D1DatabaseSession | D1Database) =>
    source.prepare(READ_SQL).bind(k).all<{ body: string }>();
  let result = await lookup(db.withSession("first-unconstrained"));
  if (result.success && result.results.length === 0 && !result.meta.served_by_primary) {
    result = await lookup(db);
  }
  if (!result.success) throw new Error("Artifact read failed");
  if (result.results.length === 0) return null;
  const stored = Buffer.from(result.results[0].body, "base64");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: stored.subarray(0, 12), additionalData }, key, stored.subarray(12),
  );
  return unpack(Buffer.from(plaintext));
}

export async function pruneOldRows(db: D1Database, cutoff = Date.now()) {
  return db.prepare(PRUNE_SQL).bind(clockKey(cutoff)).run();
}

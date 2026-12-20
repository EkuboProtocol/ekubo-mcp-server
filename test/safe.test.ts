import { artifactWriter } from "../src/artifact-database.js";
import { describe, expect, it } from "bun:test";
import { decodeFunctionData, encodeAbiParameters, parseAbi, keccak256, parseAbiParameters, stringToHex, concatHex, zeroAddress } from "viem";
import { prepareSafeTransaction, safeTools, SAFE_ABI } from "../src/safe.js";
import { loadArtifact, referenceWalletArtifacts } from "../src/artifact-store.js";
import type { Env } from "../src/core.js";
import { fakeArtifactStore } from "./fake-d1.js";

const input = {
  chain_id: "1", safe: "0x1111111111111111111111111111111111111111", safe_version: "1.4.1" as const,
  signer: "0x2222222222222222222222222222222222222222",
  transaction: { to: "0x3333333333333333333333333333333333333333", value: "123", data: "0x1234", operation: "0" as const,
    safeTxGas: "456", baseGas: "789", gasPrice: "12", gasToken: zeroAddress, refundReceiver: zeroAddress, nonce: "3" },
};
function run(name: string, args: unknown) {
  const tool = safeTools.find((tool) => tool.name === name);
  if (!tool) throw new Error(name);
  return tool.handler(args) as any;
}

describe("Safe preparation", () => {
  it("matches Safe's Solidity domain/struct encoding and binds request constraints separately", () => {
    const result = prepareSafeTransaction(input);
    const domain = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256,address"), [
      keccak256(stringToHex("EIP712Domain(uint256 chainId,address verifyingContract)")), 1n, input.safe as `0x${string}`,
    ]));
    const struct = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,address,uint256,bytes32,uint8,uint256,uint256,uint256,address,address,uint256"), [
      keccak256(stringToHex("SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)")),
      input.transaction.to as `0x${string}`, 123n, keccak256("0x1234"), 0, 456n, 789n, 12n, zeroAddress, zeroAddress, 3n,
    ]));
    expect(result.signing_digest).toBe(keccak256(concatHex(["0x1901", domain, struct])));
    const cutoff = prepareSafeTransaction({ ...input, valid_until: "1900000000" });
    expect(cutoff.signing_digest).toBe(result.signing_digest);
    expect(cutoff.request_digest).not.toBe(result.request_digest);
    expect(prepareSafeTransaction({ ...input, chain_id: "8453" }).signing_digest).not.toBe(result.signing_digest);
    expect(prepareSafeTransaction({ ...input, signer: input.safe }).request_digest).not.toBe(result.request_digest);
  });

  it("stores typed data and read bundles as integrity-bound references", async () => {
    const env = { ARTIFACT_STORE: fakeArtifactStore() } as unknown as Env;
    const { value, replaced } = await referenceWalletArtifacts(artifactWriter(env), "https://mcp.ekubo.org", prepareSafeTransaction(input));
    expect(replaced).toBe(2);
    const result = value as any;
    expect(result.typed_data_signature_request).toBeUndefined();
    const ref = result.typed_data_signature_request_reference;
    expect(ref.artifact_type).toBe("typed_data_signature_request");
    const text = (await loadArtifact(env, new URL(ref.url).pathname.slice("/artifact/".length)))!;
    expect(ref.integrity.value).toBe(keccak256(stringToHex(text)));
    expect(ref.bytes).toBe(new TextEncoder().encode(text).length);
    const request = JSON.parse(text);
    expect(Object.keys(request).sort()).toEqual(["schema_version", "kind", "signer", "typed_data"].sort());
    expect(request.typed_data.message.operation).toBe("0");
    expect(request.typed_data.domain.chainId).toBe("1");
  });

  it("encodes owner changes as signed Safe self-calls", () => {
    const result = run("prepare_safe_owner_change", { ...input, nonce: "3", change: { action: "add_owner", owner: input.transaction.to, threshold: "2" } });
    const message = result.typed_data_signature_request.typed_data.message;
    expect(message.to).toBe(input.safe);
    expect(message.operation).toBe("0");
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: message.data });
    expect(decoded.functionName).toBe("addOwnerWithThreshold");
    expect(decoded.args).toEqual([input.transaction.to as `0x${string}`, 2n]);
    expect(result.execution_plan).toBeUndefined();
  });

  it("encodes onchain approval and execution for the owner's wallet", () => {
    const approval = run("prepare_safe_approve_hash", { ...input, sender: input.signer });
    const step = approval.execution_plan.ordered_steps[0].transaction;
    expect(step.from).toBe(input.signer);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: step.data }).args).toEqual([prepareSafeTransaction(input).signing_digest]);
    const execution = run("prepare_safe_execution", { ...input, sender: input.signer, signatures: `0x${"11".repeat(65)}` });
    expect(execution.expected_nonce).toBe("3");
    expect(execution.signing_digest).toBe(prepareSafeTransaction(input).signing_digest);
    expect(execution.read_calls.from).toBe(input.signer);
    const signatureRead = execution.read_calls.calls.find((call: { id: string }) => call.id === "check_signatures");
    const signatureArgs = decodeFunctionData({ abi: SAFE_ABI, data: signatureRead.data }).args as readonly [`0x${string}`, `0x${string}`, `0x${string}`];
    expect(signatureArgs[0]).toBe(execution.signing_digest);
    expect(keccak256(signatureArgs[1])).toBe(execution.signing_digest);
    expect(signatureArgs[2]).toBe(`0x${"11".repeat(65)}`);
    expect(decodeFunctionData({ abi: SAFE_ABI, data: execution.execution_plan.ordered_steps[0].transaction.data }).functionName).toBe("execTransaction");
  });

  it("prepares SafeMessage bytes without pretending it is a transaction", () => {
    const result = run("prepare_safe_message_signature", { ...input, message: "0xABCD" });
    expect(result.typed_data_signature_request.typed_data.primaryType).toBe("SafeMessage");
    expect(result.typed_data_signature_request.typed_data.message.message).toBe("0xabcd");
    expect(result.execution_plan).toBeUndefined();
  });

  it("uses Safe 1.5.0's explicit-executor checkSignatures and keeps the legacy read for earlier versions", () => {
    const signatures = `0x${"11".repeat(65)}`;
    const v150 = run("prepare_safe_execution", { ...input, safe_version: "1.5.0", sender: input.signer, signatures });
    const v141 = run("prepare_safe_execution", { ...input, sender: input.signer, signatures });
    expect(v150.signing_digest).toBe(v141.signing_digest);
    const read = v150.read_calls.calls.find((call: { id: string }) => call.id === "check_signatures");
    const abi = parseAbi(["function checkSignatures(address executor,bytes32 dataHash,bytes signatures) view"]);
    expect(decodeFunctionData({ abi, data: read.data }).args as readonly string[]).toEqual([input.signer, v150.signing_digest, signatures]);
    expect(read.decode.function_name).toBe("checkSignatures");
    expect(v150.validation).toContain("checkSignatures(executor,dataHash,signatures)");
    expect(v141.validation).not.toContain("1.5.0");
    for (const version of ["1.3.0", "1.4.1"] as const) {
      const legacy = run("prepare_safe_execution", { ...input, safe_version: version, sender: input.signer, signatures });
      const legacyRead = legacy.read_calls.calls.find((call: { id: string }) => call.id === "check_signatures");
      expect(decodeFunctionData({ abi: SAFE_ABI, data: legacyRead.data }).args[0]).toBe(legacy.signing_digest);
    }
  });

  it("requires a 32-byte SafeMessage digest only for Safe 1.5.0", () => {
    const digest = `0x${"ab".repeat(32)}`;
    expect(() => run("prepare_safe_message_signature", { ...input, safe_version: "1.5.0", message: "0xabcd" })).toThrow("32-byte digest");
    const v150 = run("prepare_safe_message_signature", { ...input, safe_version: "1.5.0", message: digest });
    const v141 = run("prepare_safe_message_signature", { ...input, message: digest });
    expect(v150.signing_digest).toBe(v141.signing_digest);
    expect(v150.validation).toContain("isValidSignature(bytes32,bytes)");
    expect(v141.validation).not.toContain("1.5.0");
    for (const version of ["1.3.0", "1.4.1"] as const) {
      expect(() => run("prepare_safe_message_signature", { ...input, safe_version: version, message: "0xabcd" })).not.toThrow();
    }
  });

  it("rejects unsupported versions, noncanonical integers, overflow and malformed bytes", () => {
    for (const safe_version of ["1.1.1", "1.4.0", "1.5", "1.6.0"]) {
      expect(() => prepareSafeTransaction({ ...input, safe_version: safe_version as any })).toThrow();
    }
    for (const nonce of ["01", "-1", (2n ** 256n).toString()]) {
      expect(() => prepareSafeTransaction({ ...input, transaction: { ...input.transaction, nonce } })).toThrow();
    }
    expect(() => prepareSafeTransaction({ ...input, transaction: { ...input.transaction, data: "0x1" } })).toThrow();
    expect(() => prepareSafeTransaction({ ...input, valid_until: (2n ** 64n).toString() })).toThrow();
  });

  it("rejects owner changes that are invalid without needing chain state", () => {
    const invalid = [
      { action: "add_owner", owner: input.safe, threshold: "1" },
      { action: "remove_owner", owner: input.signer, prev_owner: zeroAddress, threshold: "1" },
      { action: "remove_owner", owner: input.signer, prev_owner: input.signer, threshold: "1" },
      { action: "remove_owner", owner: input.signer, prev_owner: input.safe, threshold: "1" },
      { action: "swap_owner", old_owner: input.signer, new_owner: input.safe, prev_owner: input.transaction.to },
      { action: "swap_owner", old_owner: input.signer, new_owner: input.signer, prev_owner: input.transaction.to },
      { action: "swap_owner", old_owner: input.signer, new_owner: input.transaction.to, prev_owner: input.transaction.to },
    ];
    for (const change of invalid) {
      expect(() => run("prepare_safe_owner_change", { ...input, nonce: "0", change })).toThrow();
    }
    expect(() => run("prepare_safe_owner_change", { ...input, nonce: "0", change: {
      action: "remove_owner", owner: input.signer, prev_owner: "0x0000000000000000000000000000000000000001", threshold: "1",
    } })).not.toThrow();
  });

  it("rejects zero execution senders, truncated signature bundles and incomplete hash reads", () => {
    expect(() => run("prepare_safe_execution", { ...input, sender: zeroAddress, signatures: `0x${"11".repeat(65)}` })).toThrow();
    expect(() => run("prepare_safe_execution", { ...input, sender: input.signer, signatures: `0x${"11".repeat(64)}` })).toThrow();
    expect(() => run("prepare_safe_reads", { ...input, transaction_hash: `0x${"11".repeat(32)}` })).toThrow("owner is required");
  });
});

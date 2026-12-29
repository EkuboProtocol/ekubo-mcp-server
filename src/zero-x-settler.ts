import { type Address, concatHex, getAddress, type Hex, keccak256, numberToHex } from "viem";

/** 0x's deployer and registry, at the same address on every chain. */
const DEPLOYER = "0x00000000000004533Fe15556B1E086BB1A72cEae";
/** `_SHIM_INITHASH` in 0x-settler's `src/utils/Create3.sol`. */
const SHIM_INIT_HASH =
  "0x3bf3f97f0be1e2c00023033eefeb4fc062ac552ff36778b17060d90b6764902f";
/** The registry's id for Settlers that the taker calls. */
const TAKER_SUBMITTED = 2n;
/** Deployments so far number 10 to 24 a chain (December 2026). */
const MAX_DEPLOYMENTS = 256n;

const lastTwentyBytes = (hash: Hex): Hex => `0x${hash.slice(26)}`;

/** The registry's `Create3.predict(salt(feature, nonce))`. */
function settlerAddress(chainId: bigint, nonce: bigint): Address {
  const salt = numberToHex(
    (TAKER_SUBMITTED << 128n) | (chainId << 64n) | nonce,
    { size: 32 },
  );
  const shim = lastTwentyBytes(
    keccak256(concatHex(["0xff", DEPLOYER, salt, SHIM_INIT_HASH])),
  );
  return getAddress(
    lastTwentyBytes(keccak256(concatHex(["0xd694", shim, "0x01"]))),
  );
}

/**
 * Whether only 0x's deployer can have put code at this address, as a Settler
 * for this chain. A Settler reverts unless the recipient gets the minimum in
 * its calldata; any other contract could ignore it.
 *
 * Settlers are replaced every few weeks, so their addresses are derived rather
 * than listed, which also needs no RPC call. This does not tell a current Settler
 * from a replaced one: only the registry's `ownerOf(2)` and `prev(2)` can, and
 * this server reads no chain state. Which one to use is left to 0x's API. An
 * address not deployed yet has no code, and AllowanceHolder reverts on it.
 */
export function isSettler(chainId: string, address: Address): boolean {
  for (let nonce = 1n; nonce <= MAX_DEPLOYMENTS; nonce++) {
    if (settlerAddress(BigInt(chainId), nonce) === getAddress(address)) {
      return true;
    }
  }
  return false;
}

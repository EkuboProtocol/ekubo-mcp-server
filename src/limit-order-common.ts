import { getAddress, isAddress, zeroAddress } from "viem";
import { ServiceError } from "./core.js";
import { MAX_LIMIT_ORDER_LEVEL, MIN_LIMIT_ORDER_LEVEL } from "./yul-router.js";

import { LIMIT_ORDER_CHAINS } from "./limit-order-deployments.js";
export * from "./limit-order-deployments.js";

export function assertLimitOrderChain(chainId: string): void {
  if (!LIMIT_ORDER_CHAINS.some((id) => id === chainId)) {
    throw new ServiceError(
      "unsupported_chain",
      `No supported limit order book for chain_id ${chainId}. Use ${LIMIT_ORDER_CHAINS.join(", ")}.`,
    );
  }
}

export function limitOrderAddress(value: string, label: string) {
  if (!isAddress(value, { strict: false })) {
    throw new ServiceError("invalid_address", `${label} must be a 20-byte EVM address.`);
  }
  return getAddress(value);
}

export function limitOrderAccount(value: string, label: "owner" | "sender") {
  const account = limitOrderAddress(value, label);
  if (account === zeroAddress) {
    throw new ServiceError("invalid_address", `${label} must be a nonzero wallet address.`);
  }
  return account;
}

export function limitOrderPair(sellToken: string, buyToken: string) {
  const sell = limitOrderAddress(sellToken, "sell_token");
  const buy = limitOrderAddress(buyToken, "buy_token");
  if (sell === buy) {
    throw new ServiceError("invalid_pair", "buy_token must differ from sell_token.");
  }
  const isToken1 = BigInt(sell) > BigInt(buy);
  return {
    sellToken: sell,
    buyToken: buy,
    token0: isToken1 ? buy : sell,
    token1: isToken1 ? sell : buy,
    isToken1,
  };
}

export function limitTokenId(tokenId: string): bigint {
  if (!/^(?:0|[1-9][0-9]{0,77}|0x[0-9a-fA-F]{1,64})$/.test(tokenId) || BigInt(tokenId) >= 1n << 256n) {
    throw new ServiceError("invalid_token_id", "token_id must be an unsigned uint256 in decimal or 0x hex.");
  }
  return BigInt(tokenId);
}

export function requireLimitLevel(level: number, label = "level"): number {
  if (!Number.isInteger(level) || level < MIN_LIMIT_ORDER_LEVEL || level > MAX_LIMIT_ORDER_LEVEL) {
    throw new ServiceError("invalid_level", `${label} must be an integer from ${MIN_LIMIT_ORDER_LEVEL} to ${MAX_LIMIT_ORDER_LEVEL}.`);
  }
  return level;
}

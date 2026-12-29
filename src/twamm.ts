import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  parseAbi,
} from "viem";
import type { PreparedTransaction } from "./execution-plan.js";

export const TWAMM_V3 = getAddress(
  "0xd47f1B1eDCfEaBb08F6eBd8FC337c27E636C75BA",
);
export const OLD_TWAMM_V3 = getAddress(
  "0xd4F1060cB9c1A13e1d2d20379b8aa2cF7541eD9b",
);

const TWAMM_ABI = parseAbi([
  "function lockAndExecuteVirtualOrders((address token0,address token1,bytes32 config) poolKey)",
]);

/**
 * Settles the pool's due orders and leaves the price where that puts it. Null
 * for a pool without the TWAMM extension.
 */
export function settleOrdersTransaction(
  chainId: string,
  poolKey: { token0: Address; token1: Address; config: Hex },
): PreparedTransaction | null {
  const extension = getAddress(`0x${poolKey.config.slice(2, 42)}`);
  if (extension !== TWAMM_V3 && extension !== OLD_TWAMM_V3) return null;
  return {
    chain_id: chainId,
    to: extension,
    data: encodeFunctionData({
      abi: TWAMM_ABI,
      functionName: "lockAndExecuteVirtualOrders",
      args: [poolKey],
    }),
    value: "0",
  };
}

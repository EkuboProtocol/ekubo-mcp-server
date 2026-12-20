import { z } from "zod";
import {
  DEFAULT_SWAP_DEADLINE_MINUTES,
  MAX_SWAP_DEADLINE_MINUTES,
} from "./swap-deadline.js";

function isPositiveBigInt(value: string | number): boolean {
  try {
    return BigInt(value) > 0n;
  } catch {
    return false;
  }
}

export const chainId = z
  .union(
    [
      z.number().int(),
      z
        .string()
        .regex(
          /^(?:[1-9][0-9]*|0x[0-9a-fA-F]+)$/,
          "chain_id must be a positive decimal or hexadecimal integer",
        ),
    ],
    {
      error: (issue) =>
        issue.input === undefined
          ? "chain_id is required"
          : "chain_id must be an integer or a decimal or 0x-hex string",
    },
  )
  .refine(isPositiveBigInt, "chain_id must be positive")
  .describe("EVM chain ID");
export const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte EVM address");
export const tokenAddressSchema = address.describe("Token; zero address = native");
export const uintString = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/, "must be an unsigned decimal integer");
export const uintLikeString = z
  .string()
  .regex(
    /^(?:(?:0|[1-9][0-9]*)|0x[0-9a-fA-F]+)$/,
    "must be an unsigned decimal or hexadecimal integer",
  );
export const swapDeadlineMinutes = z
  .number()
  .int()
  .min(1)
  .max(MAX_SWAP_DEADLINE_MINUTES)
  .optional()
  .describe(
    `Ekubo router route deadline; default ${DEFAULT_SWAP_DEADLINE_MINUTES}`,
  );

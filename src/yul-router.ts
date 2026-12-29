import {
  type Address,
  concatHex,
  encodeFunctionData,
  getAddress,
  type Hex,
  hexToBigInt,
  maxInt128,
  minInt128,
  numberToHex,
  padHex,
  size,
} from "viem";

export const MIN_SQRT_RATIO = 4611797791050542631n;
export const MAX_SQRT_RATIO = 79227682466138141934206691491n;
export const MIN_CALCULATED_AMOUNT_THRESHOLD = minInt128;
export const MAX_CALCULATED_AMOUNT_THRESHOLD = maxInt128;
export const MAX_MULTIHOP_LENGTH = 256;
export const MAX_HOP_LENGTH = 256;
export const MIN_LIMIT_ORDER_LEVEL = -887228;
export const MAX_LIMIT_ORDER_LEVEL = 887228;
export const YUL_ROUTER_ADDRESS: Address =
  "0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6";

export const YUL_ROUTER_ABI = [
  {
    type: "function",
    name: "quote",
    stateMutability: "nonpayable",
    inputs: [{ name: "route", type: "bytes" }],
    outputs: [
      { name: "specifiedToken", type: "address" },
      { name: "calculatedToken", type: "address" },
      { name: "specifiedAmount", type: "int256" },
      { name: "calculatedAmount", type: "int256" },
    ],
  },
] as const;

export interface PoolKey {
  token0: Address;
  token1: Address;
  config: Hex;
}

export interface CoreHop {
  type: "core";
  poolKey: PoolKey;
  sqrtRatioLimit?: bigint;
  skipAhead?: number;
  /**
   * Accept a partial fill and account for the amount actually swapped.
   * Only valid for single-hop paths with a nonzero specified amount.
   */
  allowPartial?: boolean;
}

export interface ForwardedHop {
  type: "forwarded";
  /**
   * Core forward target. Defaults to the extension encoded in poolKey.config.
   * Set this when routing through an adapter instead of the pool extension.
   */
  forwardee?: Address;
  poolKey: PoolKey;
  sqrtRatioLimit?: bigint;
  skipAhead?: number;
  /**
   * Accept a partial fill and account for the amount actually swapped.
   * Only valid for single-hop paths with a nonzero specified amount.
   */
  allowPartial?: boolean;
}

export interface SignedExclusiveSwapHop {
  type: "signedExclusiveSwap";
  /**
   * Core forward target. Defaults to the extension encoded in poolKey.config.
   */
  forwardee?: Address;
  poolKey: PoolKey;
  meta: bigint | Hex;
  minBalanceUpdate: Hex;
  signature: Hex;
  sqrtRatioLimit?: bigint;
  skipAhead?: number;
}

export interface WrapperHop {
  type: "wrapper";
  underlying: Address;
  wrapped: Address;
}

export interface LimitOrdersHop {
  type: "limitOrders";
  /**
   * The LimitOrders contract that holds the book. It is the Core forward target.
   */
  forwardee: Address;
  token0: Address;
  token1: Address;
  /**
   * First price level the take may fill. A level is 100 ticks, so level `n` is
   * the price `1.000001 ** (100 * n)` of token0 in token1: one basis point per
   * level. A take that receives token0 fills asks from `startLevel` up to
   * `limitLevel`; a take that receives token1 fills bids from `startLevel` down
   * to `limitLevel`.
   */
  startLevel: number;
  /**
   * Last price level the take may fill, inclusive. It is the worst price the
   * hop accepts.
   */
  limitLevel: number;
  /**
   * Accept a partial fill and account for the amount actually taken.
   * Only valid for single-hop paths with a nonzero specified amount.
   */
  allowPartial?: boolean;
}

export type Hop =
  | CoreHop
  | ForwardedHop
  | SignedExclusiveSwapHop
  | WrapperHop
  | LimitOrdersHop;

export interface MultiHop {
  specifiedAmount: bigint;
  hops: readonly Hop[];
}

export interface EncodeRoutesParameters {
  specifiedToken: Address;
  calculatedToken: Address;
  /**
   * Minimum output for exact-in routes or maximum input for exact-out routes.
   * Pass false to explicitly use the legacy unbounded threshold.
   */
  calculatedAmountThreshold: bigint | false;
  recipient?: Address;
  /**
   * Last unix timestamp, in seconds, at which the route may execute (inclusive).
   * Omitting it encodes a route that never expires.
   */
  deadline?: number;
  multiHops: readonly MultiHop[];
}

export interface EncodeRouteParameters {
  specifiedToken: Address;
  calculatedToken: Address;
  specifiedAmount: bigint;
  /**
   * Minimum output for exact-in routes or maximum input for exact-out routes.
   * Pass false to explicitly use the legacy unbounded threshold.
   */
  calculatedAmountThreshold: bigint | false;
  recipient?: Address;
  /**
   * Last unix timestamp, in seconds, at which the route may execute (inclusive).
   * Omitting it encodes a route that never expires.
   */
  deadline?: number;
  hops: readonly Hop[];
}

export interface EncodeSignedSwapMetaParameters {
  authorizedLocker?: Address;
  deadline: number;
  fee?: number;
  nonce: bigint;
}

export type EvmQuoterPoolKey = PoolKey;

export interface EvmQuoterSwapNode {
  type: "core" | "forwarded";
  pool_key: EvmQuoterPoolKey;
  sqrt_ratio_limit: Hex;
  skip_ahead: number;
  forwardee?: Address;
  allow_partial?: boolean;
}

export interface EvmQuoterLimitOrdersNode {
  forwardee: Address;
  token0: Address;
  token1: Address;
  start_level: number;
  limit_level: number;
  allow_partial?: boolean;
}

export type EvmQuoterRouteNode =
  | {
      swap: EvmQuoterSwapNode;
      wrapped_token?: never;
      limit_orders?: never;
    }
  | {
      wrapped_token: {
        underlying: Address;
        wrapped: Address;
      };
      swap?: never;
      limit_orders?: never;
    }
  | {
      limit_orders: EvmQuoterLimitOrdersNode;
      swap?: never;
      wrapped_token?: never;
    };

export type EvmQuoterQuoteType = "exact_input" | "exact_output";

export interface EvmQuoterQuote {
  block_number: number | string | bigint;
  block_hash: Hex;
  total_calculated: string;
  estimated_gas_cost: number;
  price_impact: number | null;
  splits: readonly {
    amount_specified: string;
    amount_calculated: string;
    route: readonly EvmQuoterRouteNode[];
  }[];
}

export interface BuildQuoterQuoteUrlParameters {
  quoterUrl: string;
  chainId: number | string | bigint;
  tokenIn: Address;
  tokenOut: Address;
  quoteType: EvmQuoterQuoteType;
  amount: string | bigint;
}

export interface PrepareSwapFromQuoteParameters {
  quote: EvmQuoterQuote;
  tokenIn: Address;
  tokenOut: Address;
  quoteType: EvmQuoterQuoteType;
  amount: string | bigint;
  slippageBps: number | bigint;
  maxOutputLoss?: string;
  recipient?: Address;
  deadline: number;
  routerAddress?: Address;
}

export interface PreparedSwap {
  quoteType: EvmQuoterQuoteType;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  minimumAmountOut: bigint | null;
  maximumAmountIn: bigint | null;
  calculatedAmountThreshold: bigint;
  slippageBps: bigint;
  block: {
    number: bigint;
    hash: Hex;
  };
  route: Hex;
  quoteCalldata: Hex;
  transaction: {
    to: Address;
    data: Hex;
    value: bigint;
  };
  approval: {
    token: Address;
    spender: Address;
    amount: bigint;
    transaction: {
      to: Address;
      data: Hex;
      value: bigint;
    };
  } | null;
  recipient: Address | null;
  deadline: number;
  estimatedRouteGas: number;
  priceImpact: number | null;
}

export function encodeRoute(params: EncodeRouteParameters): Hex {
  const { specifiedAmount, hops, ...shared } = params;
  return encodeRoutes({
    ...shared,
    multiHops: [{ specifiedAmount, hops }],
  });
}

export function generateCalldata(params: EncodeRoutesParameters): Hex {
  return encodeRoutes(params);
}

export function encodeQuoteCalldata(route: Hex): Hex {
  return encodeFunctionData({
    abi: YUL_ROUTER_ABI,
    functionName: "quote",
    args: [route],
  });
}

export function generateQuoteCalldata(params: EncodeRoutesParameters): Hex {
  return encodeQuoteCalldata(encodeRoutes(params));
}

export function encodeRoutes(params: EncodeRoutesParameters): Hex {
  const { specifiedToken, calculatedToken, multiHops } = params;

  if (multiHops.length < 1 || multiHops.length > MAX_MULTIHOP_LENGTH) {
    throw new Error(
      `multiHops length must be between 1 and ${MAX_MULTIHOP_LENGTH}`,
    );
  }

  const specified = getAddress(specifiedToken);
  const calculated = getAddress(calculatedToken);
  let isExactOut: boolean | undefined;
  const encodedMultiHops: Hex[] = [];

  for (const multiHop of multiHops) {
    const { specifiedAmount } = multiHop;
    assertSdkInt128(specifiedAmount, "specifiedAmount");

    if (specifiedAmount !== 0n) {
      const multiHopExactOut = specifiedAmount < 0n;
      if (isExactOut !== undefined && isExactOut !== multiHopExactOut) {
        throw new Error("mixed exact-out / exact-in multi-hops");
      }
      isExactOut = multiHopExactOut;
    }

    encodedMultiHops.push(encodeMultiHop(multiHop, specified, calculated));
  }

  const header = encodeRouteHeader(params, specified, calculated, isExactOut);
  return concatHex([header, ...encodedMultiHops]);
}

function hopAllowsPartial(hop: Hop): boolean {
  return "allowPartial" in hop && Boolean(hop.allowPartial);
}

function encodeMultiHop(
  { specifiedAmount, hops }: MultiHop,
  specified: Address,
  calculated: Address,
): Hex {
  if (hops.length < 1 || hops.length > MAX_HOP_LENGTH) {
    throw new Error(`each multi-hop needs between 1 and ${MAX_HOP_LENGTH} hops`);
  }

  if (hops.some(hopAllowsPartial) && (hops.length !== 1 || specifiedAmount === 0n)) {
    throw new Error(
      "allowPartial is only valid for single-hop paths with a nonzero specifiedAmount",
    );
  }

  let currentToken = specified;
  const encodedHops: Hex[] = [];

  for (const hop of hops) {
    const { encoded, nextToken } = encodeHop(hop, currentToken, specifiedAmount);
    encodedHops.push(encoded);
    currentToken = nextToken;
  }

  if (currentToken !== calculated) {
    throw new Error("calculatedToken does not match multi-hop output");
  }

  return concatHex([
    encodeInt128(specifiedAmount),
    numberToHex(hops.length - 1, { size: 1 }),
    ...encodedHops,
  ]);
}

function encodeHop(
  hop: Hop,
  currentToken: Address,
  specifiedAmount: bigint,
): { encoded: Hex; nextToken: Address } {
  switch (hop.type) {
    case "core": {
      const { nextToken } = resolvePoolHop(currentToken, hop.poolKey);
      return {
        encoded: encodeSwapHop(
          "00",
          hop.poolKey,
          hop.sqrtRatioLimit,
          hop.skipAhead,
          hop.allowPartial,
        ),
        nextToken,
      };
    }
    case "forwarded": {
      const { poolKey } = hop;
      const forwardee = resolveForwardee(poolKey, hop.forwardee);
      const { nextToken } = resolvePoolHop(currentToken, poolKey);
      return {
        encoded: concatHex([
          "0x01",
          encodeAddress(forwardee),
          encodePoolKey(poolKey),
          encodeSqrtRatioLimit(hop.sqrtRatioLimit),
          encodeSwapControl(hop.skipAhead, hop.allowPartial),
        ]),
        nextToken,
      };
    }
    case "signedExclusiveSwap":
      return encodeSignedExclusiveSwapHop(hop, currentToken);
    case "wrapper":
      return encodeWrapperHop(hop, currentToken);
    case "limitOrders":
      return encodeLimitOrdersHop(hop, currentToken, specifiedAmount);
  }
}

function encodeSignedExclusiveSwapHop(
  hop: SignedExclusiveSwapHop,
  currentToken: Address,
): { encoded: Hex; nextToken: Address } {
  const { poolKey } = hop;
  const forwardee = resolveForwardee(poolKey, hop.forwardee);
  const { nextToken } = resolvePoolHop(currentToken, poolKey);
  return {
    encoded: concatHex([
      "0x04",
      encodeAddress(forwardee),
      encodePoolKey(poolKey),
      encodeSqrtRatioLimit(hop.sqrtRatioLimit),
      encodeSwapControl(hop.skipAhead),
      encodeUint256(hop.meta, "meta"),
      encodeBytes32(hop.minBalanceUpdate, "minBalanceUpdate"),
      encodeSignature(hop.signature),
    ]),
    nextToken,
  };
}

function encodeLimitOrdersHop(
  hop: LimitOrdersHop,
  currentToken: Address,
  specifiedAmount: bigint,
): { encoded: Hex; nextToken: Address } {
  const forwardee = getAddress(hop.forwardee);
  if (hexToBigInt(forwardee) === 0n) {
    throw new Error("limit orders hop needs a nonzero forwardee");
  }
  const token0 = getAddress(hop.token0);
  const token1 = getAddress(hop.token1);
  const { nextToken } = resolvePoolHop(currentToken, { token0, token1 });
  const { startLevel, limitLevel } = hop;

  // An exact-out amount is denominated in the token the take receives, so the
  // take fills asks, in increasing level order, when that token is token0.
  const isExactOut = specifiedAmount < 0n;
  const increasing = isExactOut !== (currentToken === token1);
  validateLimitOrderWindow(specifiedAmount, increasing, startLevel, limitLevel);

  return {
    encoded: concatHex([
      "0x03",
      encodeAddress(forwardee),
      encodeAddress(token0),
      encodeAddress(token1),
      encodeLevel(startLevel, "startLevel"),
      encodeLevel(limitLevel, "limitLevel"),
      // Flag bit 0 accepts a partial fill; the other bits are reserved.
      hop.allowPartial ? "0x01" : "0x00",
    ]),
    nextToken,
  };
}

function validateLimitOrderWindow(
  specifiedAmount: bigint,
  increasing: boolean,
  startLevel: number,
  limitLevel: number,
) {
  if (specifiedAmount === 0n) return;
  const emptyWindow = increasing
    ? startLevel > limitLevel
    : startLevel < limitLevel;
  if (emptyWindow) {
    throw new Error(
      `limit orders hop must have startLevel ${increasing ? "<=" : ">="} limitLevel`,
    );
  }
}

function encodeLevel(level: number, name: string): Hex {
  if (
    !Number.isInteger(level) ||
    level < MIN_LIMIT_ORDER_LEVEL ||
    level > MAX_LIMIT_ORDER_LEVEL
  ) {
    throw new Error(
      `${name} must be an integer between ${MIN_LIMIT_ORDER_LEVEL} and ${MAX_LIMIT_ORDER_LEVEL}`,
    );
  }
  return numberToHex(BigInt.asUintN(24, BigInt(level)), { size: 3 });
}

function encodeWrapperHop(
  hop: WrapperHop,
  currentToken: Address,
): { encoded: Hex; nextToken: Address } {
  const underlying = getAddress(hop.underlying);
  const wrapped = getAddress(hop.wrapped);
  if (hexToBigInt(underlying) === hexToBigInt(wrapped)) {
    throw new Error("underlying and wrapped token must differ");
  }
  let nextToken: Address;
  if (currentToken === underlying) {
    nextToken = wrapped;
  } else if (currentToken === wrapped) {
    nextToken = underlying;
  } else {
    throw new Error("wrapper hop is disconnected");
  }
  return {
    encoded: concatHex([
      "0x02",
      encodeAddress(underlying),
      encodeAddress(wrapped),
    ]),
    nextToken,
  };
}

function encodeRouteHeader(
  params: EncodeRoutesParameters,
  specified: Address,
  calculated: Address,
  isExactOut: boolean | undefined,
): Hex {
  const { recipient, deadline, multiHops } = params;
  const threshold = resolveThreshold(
    params.calculatedAmountThreshold,
    isExactOut,
  );

  // Flag bit 0 appends the recipient; bit 1 appends the deadline after it.
  const flags = (recipient ? 1 : 0) | (deadline === undefined ? 0 : 2);
  return concatHex([
    numberToHex(flags, { size: 1 }),
    numberToHex(multiHops.length - 1, { size: 1 }),
    encodeAddress(specified),
    encodeAddress(calculated),
    encodeInt128(threshold),
    ...(recipient ? [encodeAddress(recipient)] : []),
    ...(deadline === undefined ? [] : [encodeDeadline(deadline)]),
  ]);
}

function defaultThreshold(isExactOut: boolean | undefined): bigint {
  return isExactOut === true ? MIN_CALCULATED_AMOUNT_THRESHOLD : 0n;
}

function resolveThreshold(
  calculatedAmountThreshold: bigint | false,
  isExactOut: boolean | undefined,
): bigint {
  if (calculatedAmountThreshold === undefined) {
    throw new Error("calculatedAmountThreshold is required");
  }

  const threshold =
    calculatedAmountThreshold === false
      ? defaultThreshold(isExactOut)
      : calculatedAmountThreshold;
  assertSdkInt128(threshold, "calculatedAmountThreshold");

  if (
    threshold !== 0n &&
    isExactOut !== undefined &&
    (threshold < 0n) !== isExactOut
  ) {
    throw new Error(
      "calculatedAmountThreshold sign and specified amount signs have to match",
    );
  }
  return threshold;
}

function encodeDeadline(deadline: number): Hex {
  if (!Number.isInteger(deadline) || deadline < 0 || deadline > 0xffffffff) {
    throw new Error("deadline must fit into uint32");
  }
  return numberToHex(deadline, { size: 4 });
}

function resolvePoolHop(
  currentToken: Address,
  poolKey: Pick<PoolKey, "token0" | "token1">,
) {
  const token0 = getAddress(poolKey.token0);
  const token1 = getAddress(poolKey.token1);
  if (hexToBigInt(token0) >= hexToBigInt(token1)) {
    throw new Error("poolKey tokens must be sorted");
  }

  if (currentToken === token0) {
    return { nextToken: token1 };
  }
  if (currentToken === token1) {
    return { nextToken: token0 };
  }

  throw new Error("pool hop is disconnected");
}

function resolveForwardee(
  poolKey: PoolKey,
  forwardee: Address | undefined,
): Address {
  const resolved =
    forwardee === undefined
      ? getAddress(`0x${padHex(poolKey.config, { size: 32 }).slice(2, 42)}`)
      : getAddress(forwardee);
  if (hexToBigInt(resolved) === 0n) {
    throw new Error(
      "forwarded hop needs a forwardee or a nonzero pool extension",
    );
  }
  return resolved;
}

function encodeSwapHop(
  kind: "00",
  poolKey: PoolKey,
  sqrtRatioLimit?: bigint,
  skipAhead?: number,
  allowPartial?: boolean,
): Hex {
  return concatHex([
    `0x${kind}`,
    encodePoolKey(poolKey),
    encodeSqrtRatioLimit(sqrtRatioLimit),
    encodeSwapControl(skipAhead, allowPartial),
  ]);
}

function encodePoolKey(poolKey: PoolKey): Hex {
  const token0 = getAddress(poolKey.token0);
  const token1 = getAddress(poolKey.token1);
  if (hexToBigInt(token0) >= hexToBigInt(token1)) {
    throw new Error("poolKey tokens must be sorted");
  }
  const config = padHex(poolKey.config, { size: 32 });
  return concatHex([encodeAddress(token0), encodeAddress(token1), config]);
}

function encodeAddress(address: Address): Hex {
  return getAddress(address);
}

function encodeUint256(value: bigint | Hex, name: string): Hex {
  if (typeof value === "bigint") {
    if (value < 0n || value > (1n << 256n) - 1n) {
      throw new Error(`${name} must fit into uint256`);
    }
    return numberToHex(value, { size: 32 });
  }
  return encodeBytes32(value, name);
}

function encodeBytes32(value: Hex, name: string): Hex {
  if (size(value) > 32) {
    throw new Error(`${name} must fit into bytes32`);
  }
  return padHex(value, { size: 32 });
}

function encodeSignature(signature: Hex): Hex {
  const signatureLength = size(signature);
  if (signatureLength > 0xffffffff) {
    throw new Error("signature length must fit into uint32");
  }
  return concatHex([numberToHex(signatureLength, { size: 4 }), signature]);
}

function encodeSqrtRatioLimit(value: bigint | undefined): Hex {
  if (value === undefined || value === 0n) {
    return "0x000000000000000000000000";
  }
  if (value < MIN_SQRT_RATIO || value > MAX_SQRT_RATIO) {
    throw new Error("invalid sqrtRatioLimit");
  }
  return numberToHex(value, { size: 12 });
}

function encodeSwapControl(skipAhead = 0, allowPartial = false): Hex {
  if (!Number.isInteger(skipAhead) || skipAhead < 0 || skipAhead > 0x7fffffff) {
    throw new Error("skipAhead must fit into uint31");
  }
  const encoded = BigInt(skipAhead) | (allowPartial ? 0x80000000n : 0n);
  return numberToHex(encoded, { size: 4 });
}

function assertSdkInt128(value: bigint, name: string) {
  if (value < minInt128 || value > maxInt128) {
    throw new Error(`${name} must fit into int128`);
  }
}

function encodeInt128(value: bigint): Hex {
  assertSdkInt128(value, "value");
  return numberToHex(BigInt.asUintN(128, value), { size: 16 });
}

export function encodePoolBalanceUpdate(delta0: bigint, delta1: bigint): Hex {
  assertSdkInt128(delta0, "delta0");
  assertSdkInt128(delta1, "delta1");
  return numberToHex(
    (BigInt.asUintN(128, delta0) << 128n) | BigInt.asUintN(128, delta1),
    { size: 32 },
  );
}

function validateUint32Field(value: number, name: string) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must fit into uint32`);
  }
}

export function encodeSignedSwapMeta(
  params: EncodeSignedSwapMetaParameters,
): Hex {
  const {
    authorizedLocker = "0x0000000000000000000000000000000000000000",
    deadline,
    fee = 0,
    nonce,
  } = params;

  validateUint32Field(deadline, "deadline");
  validateUint32Field(fee, "fee");

  if (typeof nonce !== "bigint") {
    throw new Error("nonce must be a bigint");
  }
  if (nonce < 0n || nonce > (1n << 64n) - 1n) {
    throw new Error("nonce must fit into uint64");
  }

  const lockerLow128 =
    hexToBigInt(getAddress(authorizedLocker)) & ((1n << 128n) - 1n);
  const meta =
    (BigInt(deadline) << 224n) |
    (BigInt(fee) << 192n) |
    (nonce << 128n) |
    lockerLow128;

  return numberToHex(meta, { size: 32 });
}

export function calldataSize(data: Hex): number {
  return size(data);
}

export function buildQuoterQuoteUrl({
  quoterUrl,
  chainId,
  tokenIn,
  tokenOut,
  quoteType,
  amount,
}: BuildQuoterQuoteUrlParameters): string {
  const chain = parseUnsignedRawAmount(chainId, "chainId");
  if (chain === 0n) throw new Error("chainId must be greater than zero");
  if (quoteType !== "exact_input" && quoteType !== "exact_output") {
    throw new Error(`unsupported quote type: ${String(quoteType)}`);
  }

  const input = getAddress(tokenIn);
  const output = getAddress(tokenOut);
  if (input === output) {
    throw new Error("quote input and output tokens must differ");
  }

  const positiveAmount = parsePositiveAmount(amount, "amount");
  const exactOutput = quoteType === "exact_output";
  const signedAmount = exactOutput ? -positiveAmount : positiveAmount;
  assertQuoterInt128(signedAmount, "signed quote amount");
  const specifiedToken = exactOutput ? output : input;
  const otherToken = exactOutput ? input : output;
  const base = quoterUrl.replace(/\/+$/, "");
  if (base.length === 0) throw new Error("quoterUrl must not be empty");

  return `${base}/${chain}/${signedAmount}/${specifiedToken}/${otherToken}`;
}

export function routeNodeAllowsPartial(node: EvmQuoterRouteNode): boolean {
  if (node.limit_orders !== undefined) {
    return node.limit_orders.allow_partial === true;
  }
  if (node.swap !== undefined) {
    return node.swap.allow_partial === true;
  }
  return false;
}

export function isSingleHopExactInPartialQuote(
  isExactOutput: boolean,
  splits: EvmQuoterQuote["splits"],
  specifiedTotal: bigint,
  expectedSpecified: bigint,
): boolean {
  if (isExactOutput || splits.length !== 1) return false;
  const [split] = splits;
  if (split.route.length !== 1 || !routeNodeAllowsPartial(split.route[0])) {
    return false;
  }
  return specifiedTotal > 0n && specifiedTotal < expectedSpecified;
}

export function resolveQuotedExactInAmount(
  quote: Pick<EvmQuoterQuote, "splits">,
  requestedAmount: bigint,
): bigint {
  if (!Array.isArray(quote.splits) || quote.splits.length !== 1) {
    return requestedAmount;
  }
  const [split] = quote.splits;
  if (!/^-?[0-9]+$/.test(split.amount_specified)) {
    return requestedAmount;
  }
  const specified = BigInt(split.amount_specified);
  return isSingleHopExactInPartialQuote(
    false,
    quote.splits,
    specified,
    requestedAmount,
  )
    ? specified
    : requestedAmount;
}

function validateQuoteHeader(
  quote: EvmQuoterQuote,
  quoteType: EvmQuoterQuoteType,
) {
  if (quoteType !== "exact_input" && quoteType !== "exact_output") {
    throw new Error(`unsupported quote type: ${String(quoteType)}`);
  }
  if (!Array.isArray(quote.splits) || quote.splits.length === 0) {
    throw new Error("quote must contain at least one split");
  }
  if (
    !Number.isSafeInteger(quote.estimated_gas_cost) ||
    quote.estimated_gas_cost < 0
  ) {
    throw new Error("estimated_gas_cost must be a nonnegative safe integer");
  }
  if (
    quote.price_impact !== null &&
    (typeof quote.price_impact !== "number" ||
      !Number.isFinite(quote.price_impact))
  ) {
    throw new Error("price_impact must be a finite number or null");
  }
}

function resolveQuotedSwapAmounts(
  quote: EvmQuoterQuote,
  isExactOutput: boolean,
  requestedAmount: bigint,
): { amountIn: bigint; amountOut: bigint } {
  const expectedSpecified = isExactOutput ? -requestedAmount : requestedAmount;
  assertQuoterInt128(expectedSpecified, "specified amount");
  const quotedCalculated = parseSignedRawAmount(
    quote.total_calculated,
    "total_calculated",
  );
  const wrongSign = isExactOutput
    ? quotedCalculated >= 0n
    : quotedCalculated <= 0n;
  if (wrongSign) {
    throw new Error("total_calculated has the wrong sign for the quote type");
  }

  const specifiedTotal = quote.splits.reduce(
    (total, split) =>
      total + parseSignedRawAmount(split.amount_specified, "amount_specified"),
    0n,
  );
  const calculatedTotal = quote.splits.reduce(
    (total, split) =>
      total +
      parseSignedRawAmount(split.amount_calculated, "amount_calculated"),
    0n,
  );
  const partialExactIn = isSingleHopExactInPartialQuote(
    isExactOutput,
    quote.splits,
    specifiedTotal,
    expectedSpecified,
  );
  if (specifiedTotal !== expectedSpecified && !partialExactIn) {
    throw new Error(
      `quote split specified total ${specifiedTotal} does not match ${expectedSpecified}`,
    );
  }
  if (calculatedTotal !== quotedCalculated) {
    throw new Error(
      `quote split calculated total ${calculatedTotal} does not match ${quotedCalculated}`,
    );
  }

  return {
    amountIn: isExactOutput ? -quotedCalculated : specifiedTotal,
    amountOut: isExactOutput ? requestedAmount : quotedCalculated,
  };
}

function buildInputApproval(
  isNativeInput: boolean,
  tokenIn: Address,
  router: Address,
  inputLimit: bigint,
): PreparedSwap["approval"] {
  if (isNativeInput) return null;
  return {
    token: tokenIn,
    spender: router,
    amount: inputLimit,
    transaction: {
      to: tokenIn,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: "approve",
        args: [router, inputLimit],
      }),
      value: 0n,
    },
  };
}

export function prepareSwapFromQuote({
  quote,
  tokenIn: requestedTokenIn,
  tokenOut: requestedTokenOut,
  quoteType,
  amount,
  slippageBps,
  maxOutputLoss,
  recipient,
  deadline,
  routerAddress = YUL_ROUTER_ADDRESS,
}: PrepareSwapFromQuoteParameters): PreparedSwap {
  validateQuoteHeader(quote, quoteType);

  const tokenIn = getAddress(requestedTokenIn);
  const tokenOut = getAddress(requestedTokenOut);
  if (tokenIn === tokenOut) {
    throw new Error("quote input and output tokens must differ");
  }

  const requestedAmount = parsePositiveAmount(amount, "amount");
  const bps = parseSlippageBps(slippageBps);
  const isExactOutput = quoteType === "exact_output";
  const { amountIn, amountOut } = resolveQuotedSwapAmounts(
    quote,
    isExactOutput,
    requestedAmount,
  );

  const calculatedAmountThreshold = swapAmountThreshold({
    isExactOutput,
    amountIn,
    amountOut,
    bps,
    maxOutputLoss,
  });
  assertQuoterInt128(calculatedAmountThreshold, "calculatedAmountThreshold");

  const route = encodeRoutes({
    specifiedToken: isExactOutput ? tokenOut : tokenIn,
    calculatedToken: isExactOutput ? tokenIn : tokenOut,
    calculatedAmountThreshold,
    recipient,
    deadline,
    multiHops: quote.splits.map((split) => ({
      specifiedAmount: BigInt(split.amount_specified),
      hops: split.route.map(quoterNodeToHop),
    })),
  });

  const router = getAddress(routerAddress);
  const inputLimit = isExactOutput ? -calculatedAmountThreshold : amountIn;
  const isNativeInput = hexToBigInt(tokenIn) === 0n;

  return {
    quoteType,
    tokenIn,
    tokenOut,
    amountIn,
    amountOut,
    minimumAmountOut: isExactOutput ? null : calculatedAmountThreshold,
    maximumAmountIn: isExactOutput ? inputLimit : null,
    calculatedAmountThreshold,
    slippageBps: bps,
    block: {
      number: parseUnsignedRawAmount(quote.block_number, "block_number"),
      hash: normalizeBlockHash(quote.block_hash),
    },
    route,
    quoteCalldata: encodeQuoteCalldata(route),
    transaction: {
      to: router,
      data: route,
      value: isNativeInput ? inputLimit : 0n,
    },
    approval: buildInputApproval(isNativeInput, tokenIn, router, inputLimit),
    recipient: recipient === undefined ? null : getAddress(recipient),
    deadline,
    estimatedRouteGas: quote.estimated_gas_cost,
    priceImpact: quote.price_impact,
  };
}

const ERC20_APPROVE_ABI = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export function quoterNodeToHop(node: EvmQuoterRouteNode): Hop {
  if (node.wrapped_token !== undefined) {
    return {
      type: "wrapper",
      underlying: node.wrapped_token.underlying,
      wrapped: node.wrapped_token.wrapped,
    };
  }
  if (node.limit_orders !== undefined) {
    return {
      type: "limitOrders",
      forwardee: node.limit_orders.forwardee,
      token0: node.limit_orders.token0,
      token1: node.limit_orders.token1,
      startLevel: node.limit_orders.start_level,
      limitLevel: node.limit_orders.limit_level,
      ...(node.limit_orders.allow_partial === undefined
        ? {}
        : { allowPartial: node.limit_orders.allow_partial }),
    };
  }
  if (node.swap === undefined) {
    throw new Error("unknown EVM quoter route node");
  }
  return swapNodeToHop(node.swap);
}

function swapNodeToHop(swap: EvmQuoterSwapNode): Hop {
  const common = {
    poolKey: swap.pool_key,
    sqrtRatioLimit: BigInt(swap.sqrt_ratio_limit),
    skipAhead: swap.skip_ahead,
    ...(swap.allow_partial === undefined
      ? {}
      : { allowPartial: swap.allow_partial }),
  };
  if (swap.type === "core") {
    if (swap.forwardee !== undefined) {
      throw new Error("core EVM quoter swap node cannot specify forwardee");
    }
    return { type: "core", ...common };
  }
  if (swap.type === "forwarded") {
    return {
      type: "forwarded",
      ...common,
      ...(swap.forwardee === undefined ? {} : { forwardee: swap.forwardee }),
    };
  }
  throw new Error(`unsupported EVM quoter swap type: ${String(swap.type)}`);
}

function parsePositiveAmount(value: string | bigint, name: string): bigint {
  const amount =
    typeof value === "bigint" ? value : parseSignedRawAmount(value, name);
  if (amount <= 0n) throw new Error(`${name} must be greater than zero`);
  return amount;
}

function parseSignedRawAmount(value: string, name: string): bigint {
  if (!/^-?[0-9]+$/.test(value)) {
    throw new Error(`${name} must be a base-10 integer string`);
  }
  return BigInt(value);
}

function parseUnsignedRawAmount(
  value: number | string | bigint,
  name: string,
): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a nonnegative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    if (!/^[0-9]+$/.test(value)) {
      throw new Error(`${name} must be a nonnegative base-10 integer`);
    }
    return BigInt(value);
  }
  if (value < 0n) throw new Error(`${name} must be nonnegative`);
  return value;
}

function parseSlippageBps(value: number | bigint): bigint {
  const bps = parseUnsignedRawAmount(value, "slippageBps");
  if (bps > 10_000n) {
    throw new Error("slippageBps must be at most 10000");
  }
  return bps;
}

function swapAmountThreshold(input: {
  isExactOutput: boolean;
  amountIn: bigint;
  amountOut: bigint;
  bps: bigint;
  maxOutputLoss?: string;
}): bigint {
  if (input.maxOutputLoss !== undefined) {
    if (input.isExactOutput || input.bps !== 0n) {
      throw new Error("max_output_loss requires exact_input without slippage_bps");
    }
    const loss = parseUnsignedRawAmount(input.maxOutputLoss, "max_output_loss");
    if (loss >= input.amountOut) {
      throw new Error(
        "max_output_loss must be less than quoted amount_out; reduce the budget and re-quote",
      );
    }
    return input.amountOut - loss;
  }
  return input.isExactOutput
    ? -divideRoundingUp(input.amountIn * (10_000n + input.bps), 10_000n)
    : maxBigInt(
        // What the tolerance keeps at least. The quotient below is above it
        // except where rounding it down loses more than that margin.
        maxBigInt(
          1n,
          divideRoundingUp(input.amountOut * (10_000n - input.bps), 10_000n),
        ),
        (input.amountOut * 10_000n) / (10_000n + input.bps),
      );
}

function assertQuoterInt128(value: bigint, name: string) {
  if (value < minInt128 || value > maxInt128) {
    throw new Error(`${name} does not fit in int128`);
  }
}

function divideRoundingUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

function maxBigInt(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

function normalizeBlockHash(hash: Hex): Hex {
  try {
    return numberToHex(BigInt(hash), { size: 32 });
  } catch {
    throw new Error("block_hash must fit into bytes32");
  }
}

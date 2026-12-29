import { quoteJurisdiction } from "./token-restrictions.js";
import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  keccak256,
  stringToHex,
} from "viem";
import {
  buildQuoterQuoteUrl,
  type EvmQuoterQuote,
  type EvmQuoterQuoteType,
  prepareSwapFromQuote,
  resolveQuotedExactInAmount,
  quoterNodeToHop,
} from "./yul-router.js";
import {
  chainSupports,
  unsupportedIntegrationMessage,
} from "./chain-support.js";
import { canUseYulRouter } from "./contracts.js";
import { swapDeadline } from "./swap-deadline.js";
import {
  type PreparedTransaction,
  transactionIdentity,
  executionPlan,
} from "./execution-plan.js";
import { MCP_SERVER_VERSION } from "./version.js";

/**
 * Bindings declared in `wrangler.jsonc`, which makes the generated types
 * require them, that the code treats as absent-tolerant on purpose.
 *
 * The rate limiters are the original case: `wrangler dev` and any deployment
 * that has not provisioned the namespaces must still serve, with abuse
 * protection degraded rather than the endpoint down. `LI_FI_INTEGRATOR` is the
 * same shape of claim — a deployment that has not named an integration still
 * quotes LI.FI, it simply attributes nothing. Widening them back to optional
 * here keeps that contract in the type system instead of only in the comments.
 */
type OptionalBindings =
  | "ARTIFACT_STORE_ENAM"
  | "MCP_TOOL_ANALYTICS"
  | "RATE_LIMITER"
  | "RATE_LIMITER_BURST"
  | "RATE_LIMITER_TOOLS"
  | "RATE_LIMITER_METERED"
  | "LI_FI_INTEGRATOR"
  | "EKUBO_IDENTITY_API_URL"
  | "ONRAMP_MODE";

export type Env = Omit<Cloudflare.Env, OptionalBindings> &
  Partial<Pick<Cloudflare.Env, OptionalBindings>> & {
    ZERO_X_API_URL?: string;
    ACROSS_API_URL?: string;
    LAYER_ZERO_API_URL?: string;
    LI_FI_API_URL?: string;
    ALLOWED_HOSTNAMES?: string;
    ALLOWED_ORIGINS?: string;
    MOONPAY_PUBLISHABLE_KEY?: string;
    MOONPAY_SECRET_KEY?: string;
    COINBASE_CDP_API_KEY_ID?: string;
    COINBASE_CDP_API_KEY_SECRET?: string;
    ONRAMP_LINK_SECRET?: string;
    ONRAMP_RPC_URLS?: string;
  };

export type QuoteSource = "ekubo" | "0x" | "across" | "layerzero" | "lifi";

type QuoteCollectionSource = QuoteSource | "all";

export interface QuoteIntent {
  chainId: string;
  destinationChainId?: string;
  tokenIn: Address;
  tokenOut: Address;
  quoteType: EvmQuoterQuoteType;
  amount: string;
  /** Comma-separated 0x source names its route must not use. */
  zeroXExcludedSources?: string;
  /** Asks 0x for this, in parts per million, in place of `slippageBps`. */
  zeroXSlippagePpm?: bigint;
  /**
   * For swaps that must be executable and arrive in full. Refuses an Ekubo
   * quote that cannot be executed on the chain, and fails the whole request,
   * whatever other sources offer, when 0x reports a tax on transfers of either
   * token.
   */
  fundsDeposit?: boolean;
}

export interface SwapPreparationIntent extends QuoteIntent {
  slippageBps?: number;
  maxOutputLoss?: string;
  recipient?: Address;
  sender: Address;
  swapDeadlineMinutes?: number;
}

export interface PrepareSwapIntent extends SwapPreparationIntent {
  source: QuoteSource;
}

export interface QuoteDiscoveryIntent extends QuoteIntent {
  slippageBps?: number;
  maxOutputLoss?: string;
  recipient?: Address;
  sender?: Address;
  swapDeadlineMinutes?: number;
  includeRawQuotes?: boolean;
}

type QuoteSelectionIntent = QuoteIntent & {
  source: QuoteCollectionSource;
  slippageBps?: number;
  maxOutputLoss?: string;
  sender?: Address;
  recipient?: Address;
};

interface UnsignedTransaction {
  chainId: string;
  to: Address;
  data: Hex;
  value: bigint;
  gas?: bigint;
}

export interface QuoteCandidate {
  source: QuoteSource;
  sourceUrl: string;
  raw: unknown;
  /**
   * The provider's own identifier for this quote, for providers that issue one
   * that outlives the quote. LayerZero's quote id becomes the transfer id once
   * the transfer is broadcast, so it is what `get_value_transfer_status` is
   * polled with. It has to reach the caller through the normalized fields
   * because raw provider responses are off by default, and a transfer whose id
   * was never returned cannot be tracked at all.
   */
  providerQuoteId: string | null;
  amountIn: bigint;
  amountOut: bigint;
  minimumAmountOut: bigint | null;
  maximumAmountIn: bigint | null;
  estimatedGas: number | null;
  priceImpact: number | null;
  transaction: UnsignedTransaction | null;
  approvalRequired: boolean;
  approvalSpender: Address | null;
  approvalActual: bigint | null;
  approvalTransactions: UnsignedTransaction[];
  quoteExpiryTimestamp: number | null;
  expectedFillTime: number | null;
}

interface PreparedCandidate {
  planId: Hex;
  recipient: Address;
  transaction: PreparedTransaction;
  approvals: PreparedTransaction[];
  postExecutionTransactions: PreparedTransaction[];
  minimumAmountOut: bigint | null;
  maximumAmountIn: bigint | null;
  blockNumber: string | null;
  blockHash: Hex | null;
  quoteExpiryTimestamp: number | null;
  estimatedRouteGas: number | null;
  priceImpact: number | null;
  executionPlan: ReturnType<typeof executionPlan> & { extensions: { "ekubo.jurisdiction": ReturnType<typeof quoteJurisdiction> } };
}

export interface CandidateFailure {
  source: QuoteSource;
  code: string;
  message: string;
  retry_recommended: boolean;
}

interface ZeroXQuote {
  liquidityAvailable?: unknown;
  buyAmount?: string;
  sellAmount?: string | null;
  estimatedNetSellAmount?: string | null;
  minBuyAmount?: string;
  maxSellAmount?: string | null;
  allowanceTarget?: Address;
  issues?: {
    allowance?: { actual: string; spender: Address } | null;
  };
  // Firm /quote responses carry the gas limit on the transaction; indicative
  // /price responses carry it at the top level. Both are nullable upstream.
  gas?: unknown;
  transaction?: {
    to: Address;
    data: Hex;
    value: string;
    gas?: string | null;
  };
  [key: string]: unknown;
}

// Across API (https://api.across.to/v1). Only the fields this adapter reads
// are typed; the full response is kept as the raw quote.
interface AcrossQuote {
  orderId?: string;
  expiresAt?: string;
  expectedFillTimeMs?: number;
  origin: { token: AcrossTokenRef; amount: string; maxAmount: string };
  destination: { token: AcrossTokenRef; amount: string; minAmount: string };
  nextActions?: AcrossAction[];
  [key: string]: unknown;
}

interface AcrossTokenRef {
  chainId: number;
  address: string;
}

interface AcrossAction {
  kind: string;
  id: string;
  chainId?: number;
  ecosystem?: string;
  tokenAddress?: string;
  spender?: string;
  amount?: string;
  to?: string;
  data?: Hex;
  value?: string;
  estimatedOriginGas?: { gasUnits?: string };
}

interface AcrossExecution {
  approvals: UnsignedTransaction[];
  spender: Address | null;
  transaction: UnsignedTransaction;
  gas: number | null;
}

interface LayerZeroChain {
  chainKey: string;
  chainType?: string;
  chainId?: number;
}

interface LayerZeroChainsResponse {
  chains?: LayerZeroChain[];
  pagination?: { nextToken?: string };
}

interface LayerZeroEncodedTransaction {
  to: Address;
  data: Hex;
  value?: string;
  chainId?: number;
  from?: Address;
  gasLimit?: string;
}

interface LayerZeroUserStep {
  type?: string;
  description?: string;
  chainKey?: string;
  chainType?: string;
  transaction?: { encoded?: LayerZeroEncodedTransaction };
}

interface LayerZeroQuote {
  id?: string;
  srcAmount?: string;
  dstAmount?: string;
  dstAmountMin?: string;
  feeUsd?: string;
  duration?: { estimated?: string | number | null };
  userSteps?: LayerZeroUserStep[];
  expiresAt?: string;
  [key: string]: unknown;
}

interface LayerZeroQuotesResponse {
  error?: { status?: number; message?: string; issues?: unknown } | null;
  quotes?: LayerZeroQuote[];
  [key: string]: unknown;
}

interface LayerZeroStatusResponse {
  status?: string;
  explorerUrl?: string;
  executionHistory?: {
    event?: string;
    transaction?: { chainKey?: string; hash?: string; timestamp?: number };
  }[];
  [key: string]: unknown;
}

interface LiFiQuote {
  id?: string;
  tool?: string;
  estimate?: {
    fromAmount?: string;
    toAmount?: string;
    toAmountMin?: string;
    approvalAddress?: Address;
    executionDuration?: number;
  };
  transactionRequest?: LiFiTransactionRequest;
  [key: string]: unknown;
}

interface LiFiTransactionRequest {
  to?: Address;
  data?: Hex;
  value?: string;
  chainId?: number;
  gasLimit?: string;
}

interface LiFiStatusResponse {
  status?: string;
  substatus?: string;
  substatusMessage?: string;
  tool?: string;
  lifiExplorerLink?: string;
  bridgeExplorerLink?: string;
  sending?: LiFiStatusTransaction;
  receiving?: LiFiStatusTransaction;
  [key: string]: unknown;
}

interface LiFiStatusTransaction {
  txHash?: string;
  chainId?: number;
  timestamp?: number;
}

export const ZERO_X_NATIVE_TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ZERO_X_DEFAULT_URL = "https://api.0x.org";
const ACROSS_DEFAULT_URL = "https://api.across.to";
const ACROSS_PREVIEW_DEPOSITOR = "0x0000000000000000000000000000000000000001";
const LAYERZERO_DEFAULT_URL = "https://transfer.layerzero-api.com/v1";
const LAYERZERO_NATIVE_TOKEN = ZERO_X_NATIVE_TOKEN;
const LAYERZERO_PREVIEW_WALLET = "0x0000000000000000000000000000000000000001";
const LAYERZERO_CHAINS_TTL_MS = 10 * 60 * 1000;
const LAYERZERO_CHAINS_MAX_PAGES = 20;
const LIFI_DEFAULT_URL = "https://li.quest/v1";
const LIFI_PREVIEW_SENDER = "0x0000000000000000000000000000000000000001";

/**
 * Workers send no User-Agent unless one is set, and LayerZero's edge answers a
 * request without one with a 403 HTML page rather than JSON. Naming the client
 * is what keeps the API reachable from a Worker at all, so this is load-bearing
 * rather than courtesy, and every third-party API is given the same name for
 * the same reason.
 */
const MCP_USER_AGENT = `ekubo-mcp/${MCP_SERVER_VERSION}`;

function layerZeroHeaders(apiKey?: string): Record<string, string> {
  return {
    "user-agent": MCP_USER_AGENT,
    ...(apiKey === undefined ? {} : { "x-api-key": apiKey }),
  };
}

function liFiHeaders(apiKey: string): Record<string, string> {
  return { "user-agent": MCP_USER_AGENT, "x-lifi-api-key": apiKey };
}
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

type Fetcher = typeof fetch;

export function failureCode(error: unknown): string {
  if (error instanceof ServiceError) return error.code;
  if (error instanceof Error && error.name === "TimeoutError") {
    return "upstream_timeout";
  }
  return "unexpected_error";
}

export async function listTokens(
  env: Env,
  input: {
    chainId?: string;
    search?: string;
    pageSize: number;
    afterToken?: string;
    minVisibilityPriority: number;
  },
  fetcher: Fetcher = fetch,
) {
  const url = new URL("/tokens", normalizedBase(env.EKUBO_API_URL));
  if (input.chainId !== undefined) {
    url.searchParams.set("chainId", input.chainId);
  }
  if (input.search !== undefined) {
    url.searchParams.set("search", input.search);
  }
  url.searchParams.set("pageSize", input.pageSize.toString());
  if (input.afterToken !== undefined) {
    url.searchParams.set("afterToken", input.afterToken);
  }
  url.searchParams.set(
    "minVisibilityPriority",
    input.minVisibilityPriority.toString(),
  );
  const tokens = withTokenMultipliers(
    normalizeResponseChainIds(
      await fetchJson<Record<string, unknown>[]>(url.toString(), fetcher),
    ),
  );
  const normalizedQuery = input.search?.trim().toLowerCase() ?? "";
  return [...tokens].sort((left, right) => {
    const priorityDifference =
      visibilityPriority(right) - visibilityPriority(left);
    if (priorityDifference !== 0) return priorityDifference;

    if (normalizedQuery.length > 0) {
      const leftExact = tokenSymbol(left) === normalizedQuery ? 1 : 0;
      const rightExact = tokenSymbol(right) === normalizedQuery ? 1 : 0;
      if (leftExact !== rightExact) return rightExact - leftExact;
    }

    return tokenSymbol(left).localeCompare(tokenSymbol(right));
  });
}

export const CANONICAL_TOKEN_LIST_NAME = "Ekubo canonical token list";

export function tokenListEntries(
  tokens: Record<string, unknown>[],
): { chain_id: string; address: string; symbol: string; name: string; decimals: number }[] {
  return tokens.flatMap((token) => {
    const { chain_id, address, symbol, name, decimals } = token;
    if (
      typeof chain_id !== "string" ||
      typeof address !== "string" ||
      typeof symbol !== "string" ||
      typeof decimals !== "number"
    ) {
      return [];
    }
    return [
      {
        chain_id,
        address,
        symbol,
        name: typeof name === "string" ? name : symbol,
        decimals,
      },
    ];
  });
}

export async function getToken(
  env: Env,
  input: { chainId: string; address: string },
  fetcher: Fetcher = fetch,
) {
  const url = new URL(
    `/tokens/${encodeURIComponent(input.chainId)}/${encodeURIComponent(input.address)}`,
    normalizedBase(env.EKUBO_API_URL),
  );
  return withTokenMultiplier(
    normalizeResponseChainIds(
      await fetchJson<Record<string, unknown>>(url.toString(), fetcher),
    ),
  );
}

export async function getTokens(
  env: Env,
  input: { tokens: { chainId: string; address: string }[] },
  fetcher: Fetcher = fetch,
) {
  const url = new URL("/tokens/batch", normalizedBase(env.EKUBO_API_URL));
  for (const token of input.tokens) {
    url.searchParams.append("id", `${token.chainId}:${token.address}`);
  }
  const tokens = await fetchJson<unknown>(url.toString(), fetcher);
  if (!Array.isArray(tokens) || !tokens.every(isRecord)) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Batch token response must be an array of objects",
    );
  }
  return withTokenMultipliers(normalizeResponseChainIds(tokens));
}

/** Display scale for tokens with no on-chain UI multiplier. */
export const DEFAULT_TOKEN_MULTIPLIER = "1";

/** How agents turn raw token amounts and prices into share units. */
export const TOKEN_MULTIPLIER_NOTE =
  "Amount ÷ 10^decimals is in raw-token units and usd_price is per raw token. multiplier (exact decimal string, default \"1\") is the display scale, e.g. shares after a stock split or dividend: share units = raw-token units × multiplier; per-share price = usd_price ÷ multiplier. It is cached display metadata and this server never applies it, so before acting on a share price read uiMultiplier(), newUIMultiplier() and effectiveAt() on the token yourself (18-decimal values; newUIMultiplier applies from effectiveAt).";

/**
 * Pass the API's `multiplier` through unchanged and fill the documented
 * default when an upstream token object omits it. The server never applies it:
 * amounts and prices stay per raw token.
 */
function withTokenMultiplier<T>(token: T): T {
  if (!isRecord(token) || (token.multiplier !== undefined && token.multiplier !== null)) {
    return token;
  }
  return { ...token, multiplier: DEFAULT_TOKEN_MULTIPLIER } as T;
}

function withTokenMultipliers<T>(tokens: T[]): T[] {
  return Array.isArray(tokens) ? tokens.map(withTokenMultiplier) : tokens;
}

export async function getQuotesWithPlans(
  env: Env,
  intent: QuoteDiscoveryIntent,
  fetcher: Fetcher = fetch,
) {
  const preparation = swapPreparationIntent(intent);
  const result = await collectQuotes(
    env,
    { ...intent, source: "all" },
    fetcher,
  );
  return {
    request: quoteDiscoveryRequest(intent),
    jurisdiction: swapJurisdiction(intent),
    quotes: result.candidates.map((candidate) =>
      serializeCompleteQuote(
        intent,
        candidate,
        preparation,
        intent.includeRawQuotes,
      ),
    ),
    unavailable_sources: result.failures,
    comparison: quoteComparison(intent, result),
    execution: quoteExecutionGuidance(preparation),
  };
}

/** The best indicative output, for sizing a swap before asking for calldata. */
export async function indicativeSwap(
  env: Env,
  intent: QuoteIntent,
  fetcher: Fetcher = fetch,
) {
  const { candidates } = await collectQuotes(
    env,
    { ...intent, source: "all" },
    fetcher,
  );
  return candidates.reduce((best, next) =>
    next.amountOut > best.amountOut ? next : best,
  );
}

export type ExecutableSwap = {
  candidate: QuoteCandidate;
  prepared: PreparedCandidate;
  minimumAmountOut: bigint;
};

/**
 * Every same-chain exact-input quote that yields a plan with an enforced
 * minimum, highest minimum first. `check` can refuse a prepared candidate by
 * throwing; a refused one is reported like any other source failure.
 */
export async function executableSwaps(
  env: Env,
  intent: SwapPreparationIntent,
  check: (swap: ExecutableSwap) => void,
  fetcher: Fetcher = fetch,
) {
  const { candidates, failures } = await collectQuotes(
    env,
    { ...intent, source: "all" },
    fetcher,
  );
  const swaps: ExecutableSwap[] = [];
  for (const candidate of candidates) {
    try {
      const prepared = prepareCandidate(intent, candidate);
      const minimumAmountOut = prepared.minimumAmountOut ?? 0n;
      if (minimumAmountOut <= 0n) {
        throw new ServiceError(
          "invalid_upstream_response",
          `${candidate.source} did not return a positive minimum output`,
        );
      }
      const swap = { candidate, prepared, minimumAmountOut };
      check(swap);
      swaps.push(swap);
    } catch (error) {
      failures.push({
        source: candidate.source,
        code: failureCode(error),
        message: error instanceof Error ? error.message : String(error),
        retry_recommended: true,
      });
    }
  }
  swaps.sort((a, b) =>
    a.minimumAmountOut === b.minimumAmountOut
      ? 0
      : a.minimumAmountOut > b.minimumAmountOut
        ? -1
        : 1,
  );
  return { swaps, failures };
}

function swapPreparationIntent(
  intent: QuoteDiscoveryIntent,
): SwapPreparationIntent | null {
  validateSwapProtection(intent);
  if (intent.sender === undefined && intent.slippageBps === undefined && intent.maxOutputLoss === undefined) {
    return null;
  }
  if (intent.sender === undefined || (intent.slippageBps === undefined && intent.maxOutputLoss === undefined)) {
    throw new ServiceError(
      "incomplete_execution_request",
      "Supply sender with exactly one of slippage_bps or max_output_loss (output-token base units) for execution plans, or omit all three for an indicative comparison.",
    );
  }
  return { ...intent, sender: intent.sender };
}

function validateSwapProtection(intent: QuoteDiscoveryIntent) {
  if (intent.maxOutputLoss === undefined) return;
  if (!/^(0|[1-9][0-9]{0,77})$/.test(intent.maxOutputLoss)) {
    throw new ServiceError("invalid_input", "max_output_loss must be a nonnegative decimal integer string in output-token base units (at most 78 digits)");
  }
  if (intent.slippageBps !== undefined || intent.quoteType !== "exact_input") {
    throw new ServiceError("invalid_input", "max_output_loss requires quote_type=exact_input and omission of slippage_bps; never combine protection modes");
  }
}

function quoteExecutionGuidance(preparation: SwapPreparationIntent | null) {
  return preparation === null
    ? {
        execution_plans_included: false,
        instruction:
          "Indicative quotes carry no calldata. Once the user decides to swap, call again with sender and exactly one of slippage_bps or exact-input max_output_loss for execution plans.",
        client_execution: null,
      }
    : {
        execution_plans_included: true,
        instruction:
          "Each quote carries the execution_plan_reference that executes it. Choose one option and pass that quote's execution.execution_plan_reference envelope unchanged as the wallet's reference argument, which fetches and verifies the plan body itself. Do not call this tool again for the option you just chose: it would buy a fresh quote and restart the clock on a plan you already hold. Call it again only after a revert, an expiry, or a change to the amount, tokens, sender, recipient, or slippage.",
        sender: getAddress(preparation.sender),
        recipient: getAddress(preparation.recipient ?? preparation.sender),
        ...serializedProtection(preparation),
        client_execution: clientExecution(),
      };
}

export async function prepareSwap(
  env: Env,
  intent: PrepareSwapIntent,
  fetcher: Fetcher = fetch,
) {
  swapPreparationIntent(intent);
  const quoted = await selectQuote(env, intent, fetcher);
  const selected = quoted.selected;
  const selection = quoteSelection(intent, quoted);
  const prepared = prepareCandidate(intent, selected);
  return {
    schema_version: "2",
    action:
      (intent.destinationChainId ?? intent.chainId) === intent.chainId
        ? "ekubo_swap"
        : "ekubo_bridge",
    source: selected.source,
    plan_id: prepared.planId,
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: quoteRequest(intent, intent.source),
    selection,
    unavailable_sources: quoted.failures,
    quote_source_url: selected.sourceUrl,
    jurisdiction: swapJurisdiction(intent),
    quote: {
      ...preparedQuote(intent, selected, prepared),
      raw: selected.raw,
    },
    wallet_handoff: {
      instruction:
        "Pass the execution_plan_reference envelope unchanged as the wallet's reference argument for simulation and authorization; the wallet fetches and verifies the plan body itself. Do not ask the user for a separate agent-level approval; the wallet presents the simulated result and collects authorization or signature. Simulate once and send that simulation rather than simulating the same plan twice. Re-prepare after any change or stale quote.",
      recipient: prepared.recipient,
      sender: getAddress(intent.sender),
    },
    execution_plan: prepared.executionPlan,
    client_execution: clientExecution(),
  };
}

function prepareCandidate(
  intent: SwapPreparationIntent,
  selected: QuoteCandidate,
): PreparedCandidate {
  validateOutputLoss(intent, selected.amountOut);
  const recipient = getAddress(intent.recipient ?? intent.sender);
  let mainTransaction: UnsignedTransaction;
  let approvals: UnsignedTransaction[];
  let minimumAmountOut = selected.minimumAmountOut;
  let maximumAmountIn = selected.maximumAmountIn;
  let blockNumber: string | null = null;
  let blockHash: Hex | null = null;
  let estimatedRouteGas = selected.estimatedGas;
  let priceImpact = selected.priceImpact;
  let approvalSpender = selected.approvalSpender;
  let quoteExpiryTimestamp = selected.quoteExpiryTimestamp;

  if (selected.source === "ekubo") {
    const prepared = prepareSwapFromQuote({
      quote: selected.raw as EvmQuoterQuote,
      tokenIn: intent.tokenIn,
      tokenOut: intent.tokenOut,
      quoteType: intent.quoteType,
      amount: intent.amount,
      slippageBps: intent.slippageBps ?? 0,
      maxOutputLoss: intent.maxOutputLoss,
      recipient,
      deadline: swapDeadline(intent.swapDeadlineMinutes),
    });
    mainTransaction = {
      chainId: intent.chainId,
      to: prepared.transaction.to,
      data: prepared.transaction.data,
      value: prepared.transaction.value,
    };
    approvals =
      prepared.approval === null
        ? []
        : [
            {
              chainId: intent.chainId,
              to: prepared.approval.transaction.to,
              data: prepared.approval.transaction.data,
              value: prepared.approval.transaction.value,
            },
          ];
    approvalSpender = prepared.approval?.spender ?? null;
    minimumAmountOut = prepared.minimumAmountOut;
    maximumAmountIn = prepared.maximumAmountIn;
    blockNumber = prepared.block.number.toString();
    blockHash = prepared.block.hash;
    quoteExpiryTimestamp = prepared.deadline;
    estimatedRouteGas = prepared.estimatedRouteGas;
    priceImpact = prepared.priceImpact;
  } else {
    if (selected.transaction === null) {
      throw new ServiceError(
        "firm_quote_required",
        `${selected.source} did not return executable calldata; provide sender and request a fresh quote`,
      );
    }
    mainTransaction = selected.transaction;
    approvals = selected.approvalTransactions.length
      ? selected.approvalTransactions
      : buildApprovalTransactions(intent, selected);
  }

  const cleanupTransactions =
    intent.quoteType === "exact_output" &&
    selected.source !== "across" &&
    BigInt(intent.tokenIn) !== 0n &&
    approvalSpender !== null &&
    approvals.length > 0
      ? [erc20Approval(intent.chainId, intent.tokenIn, approvalSpender, 0n)]
      : [];

  const serializedTransaction = serializeTransaction(mainTransaction);
  const serializedApprovals = approvals.map(serializeTransaction);
  const serializedCleanupTransactions =
    cleanupTransactions.map(serializeTransaction);

  const identity = {
    source: selected.source,
    chain_id: mainTransaction.chainId,
    destination_chain_id: intent.destinationChainId ?? intent.chainId,
    block_number: blockNumber,
    block_hash: blockHash,
    quote_expiry_timestamp: quoteExpiryTimestamp,
    sender: getAddress(intent.sender),
    recipient,
    approvals: serializedApprovals.map(transactionIdentity),
    transaction: transactionIdentity(serializedTransaction),
    post_execution_transactions:
      serializedCleanupTransactions.map(transactionIdentity),
  };

  return {
    planId: keccak256(stringToHex(JSON.stringify(identity))),
    recipient,
    transaction: serializedTransaction,
    approvals: serializedApprovals,
    postExecutionTransactions: serializedCleanupTransactions,
    minimumAmountOut,
    maximumAmountIn,
    blockNumber,
    blockHash,
    quoteExpiryTimestamp,
    estimatedRouteGas,
    priceImpact,
    executionPlan: { ...executionPlan({
      chainId: intent.chainId,
      sender: intent.sender,
      approvals: serializedApprovals,
      transaction: serializedTransaction,
      postExecutionTransactions: serializedCleanupTransactions,
      atomicBatchRequired:
        serializedApprovals.length > 0 ||
        serializedCleanupTransactions.length > 0,
      simulationFailurePolicy: {
        rpc_error: {
          action: "retry_same_plan",
          instruction:
            "The quote and calldata remain usable after a transient RPC or local simulation infrastructure failure. Retry the same wallet plan once the service recovers, provided the quote has not expired.",
        },
        execution_reverted: {
          action: "reprepare_plan",
          instruction:
            "The swap or bridge reverted against current state, including slippage or price movement. Do not retry these bytes or widen autonomously. A user-authorized bound change requires a fresh quote/plan, validated minimum output and new wallet simulation/authorization.",
        },
        simulation_setup_error: {
          action: "user_review",
          instruction:
            "Check that the wallet and network match this plan and that the wallet simulation environment is healthy before requesting new calldata.",
        },
      },
    }), extensions: { "ekubo.jurisdiction": swapJurisdiction(intent) } },
  };
}

function preparedQuote(
  intent: SwapPreparationIntent,
  selected: QuoteCandidate,
  prepared: PreparedCandidate,
) {
  return {
    provider_quote_id: selected.providerQuoteId,
    amount_in: selected.amountIn.toString(),
    amount_out: selected.amountOut.toString(),
    minimum_amount_out: prepared.minimumAmountOut?.toString() ?? null,
    maximum_amount_in: prepared.maximumAmountIn?.toString() ?? null,
    native_fee: nativeFee(intent, selected)?.toString() ?? null,
    total_native_input: selected.transaction?.value.toString() ?? null,
    ...serializedProtection(intent),
    price_impact: prepared.priceImpact,
    estimated_route_gas: prepared.estimatedRouteGas,
    block_number: prepared.blockNumber,
    block_hash: prepared.blockHash,
    quote_expiry_timestamp: prepared.quoteExpiryTimestamp,
    expected_fill_time_seconds: selected.expectedFillTime,
  };
}

function serializedProtection(intent: SwapPreparationIntent) {
  return {
    slippage_bps: intent.slippageBps?.toString() ?? null,
    ...(intent.maxOutputLoss === undefined ? {} : { max_output_loss: intent.maxOutputLoss }),
  };
}

function validateOutputLoss(intent: SwapPreparationIntent, amountOut: bigint) {
  if (intent.maxOutputLoss !== undefined && BigInt(intent.maxOutputLoss) >= amountOut) {
    throw new ServiceError("invalid_swap_protection", "max_output_loss must be less than quoted amount_out; reduce the budget and re-quote");
  }
}

function clientExecution() {
  return {
    wallet:
      "Use the user's wallet or signature tooling; never send credentials to this MCP server",
    provider:
      "Use the user's connected provider to validate the transaction, estimate gas, submit, and confirm receipts",
    must_revalidate_before_signing: true,
    steps: [
      "Pass the chosen option's execution_plan_reference envelope unchanged as the wallet's reference argument and let its own simulation establish current state, including whether an approval step is still required; the wallet fetches and verifies the plan body itself, and a separate allowance read or validation call beforehand buys nothing the simulation does not already cover and spends time this quote does not have",
      "Simulate once, present that simulated result, and submit that same simulation rather than paying for an identical one immediately before signing; do not request a separate agent-level confirmation",
      "Have the wallet collect authorization or signature and submit; this MCP server must not receive a private key or seed phrase",
      "If the plan carries an allowance_cleanup step, submit it only after the execution step has a successful receipt",
    ],
  };
}

async function selectQuote(
  env: Env,
  intent: PrepareSwapIntent,
  fetcher: Fetcher,
): Promise<{
  selected: QuoteCandidate;
  candidates: QuoteCandidate[];
  failures: CandidateFailure[];
}> {
  const result = await collectQuotes(env, intent, fetcher);
  return { ...result, selected: result.candidates[0] };
}

// A source that answered definitively: asking again returns the same answer
// until the pools or the request change, so an agent must not be told to retry.
const NON_RETRYABLE_QUOTE_FAILURES = new Set([
  "unsupported_swap_protection",
  "insufficient_liquidity",
  "unsupported_chain",
  "invalid_request",
]);

async function collectQuotes(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
): Promise<{
  candidates: QuoteCandidate[];
  failures: CandidateFailure[];
}> {
  const destinationChainId = intent.destinationChainId ?? intent.chainId;
  const source = intent.source;
  const isCrossChain = destinationChainId !== intent.chainId;

  if (isCrossChain && source !== "all" && !isCrossChainSource(source)) {
    throw new ServiceError(
      "invalid_quote_source",
      `cross-chain requests require source=across, source=layerzero, or source=lifi, received ${source}`,
    );
  }
  if (!isCrossChain && isCrossChainSource(source)) {
    throw new ServiceError(
      "invalid_quote_source",
      `source=${source} requires different origin and destination chain IDs`,
    );
  }

  const requestedSources: QuoteSource[] = isCrossChain
    ? source === "all"
      ? [
          "across",
          ...(env.LAYER_ZERO_API_KEY ? (["layerzero"] as const) : []),
          ...(env.LI_FI_API_KEY ? (["lifi"] as const) : []),
        ]
      : [source]
    : source === "all"
      ? [
          "ekubo",
          // Only offer 0x where it can answer: on a chain it does not cover it
          // rejects the request as invalid input, which reads as a transient
          // failure and tells the agent to retry.
          ...(env.ZERO_X_API_KEY && chainSupports(intent.chainId, "zero_x")
            ? (["0x"] as const)
            : []),
        ]
      : [source];

  const settled = await Promise.allSettled(
    requestedSources.map(async (requestedSource) => {
      if (intent.maxOutputLoss !== undefined && requestedSource !== "ekubo" && requestedSource !== "0x") {
        throw new ServiceError("unsupported_swap_protection", `${requestedSource} cannot enforce max_output_loss through this adapter. Choose an Ekubo exact-input route; do not substitute 0 bps, widen without user authorization, or modify provider calldata.`);
      }
      switch (requestedSource) {
        case "ekubo":
          return quoteEkubo(env, intent, fetcher);
        case "0x":
          return quoteZeroXWithProtection(env, intent, fetcher);
        case "across":
          return quoteAcross(env, intent, fetcher);
        case "layerzero":
          return quoteLayerZero(env, intent, fetcher);
        case "lifi":
          return quoteLiFi(env, intent, fetcher);
      }
    }),
  );
  const taxed = settled.find(
    (result) =>
      result.status === "rejected" && failureCode(result.reason) === TAXED_TOKEN,
  );
  if (taxed?.status === "rejected") throw taxed.reason;
  const candidates: QuoteCandidate[] = [];
  const failures: CandidateFailure[] = [];
  settled.forEach((result, index) => {
    const requestedSource = requestedSources[index];
    if (result.status === "fulfilled") {
      candidates.push(result.value);
      return;
    }
    failures.push({
      source: requestedSource,
      code: failureCode(result.reason),
      message:
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason),
      retry_recommended:
        !NON_RETRYABLE_QUOTE_FAILURES.has(failureCode(result.reason)) &&
        (requestedSource === "ekubo" || requestedSource === "0x"),
    });
  });

  if (candidates.length === 0) {
    throw new ServiceError(
      "quote_unavailable",
      failures.some((failure) => failure.retry_recommended)
        ? "No requested quote source returned a usable route; tell the user to retry because an Ekubo or 0x quote failed"
        : "No requested quote source returned a usable route",
      failures,
    );
  }

  return { candidates, failures };
}

function quoteComparison(
  intent: QuoteIntent,
  result: {
    candidates: QuoteCandidate[];
    failures: CandidateFailure[];
  },
) {
  const retryRecommended =
    result.candidates.length === 0 &&
    result.failures.some((failure) => failure.retry_recommended);
  const surcharged = result.candidates.filter((candidate) => {
    const fee = nativeFee(intent, candidate);
    return fee !== null && fee > 0n;
  });
  const outputIsNative = BigInt(intent.tokenOut) === 0n;
  const exactOutput = intent.quoteType === "exact_output";
  const basis = exactOutput
    ? "lowest_calculated_amount_in"
    : surcharged.length > 0 && outputIsNative
      ? "highest_calculated_amount_out_net_of_native_fee"
      : "highest_calculated_amount_out";
  const basisOmitsFee = surcharged.length > 0 && !outputIsNative;
  return {
    comparison_basis: basis,
    compared_sources: result.candidates.map((candidate) => candidate.source),
    comparison_complete: result.failures.length === 0 && !basisOmitsFee,
    ...(surcharged.length > 0
      ? {
          native_fee_sources: surcharged.map((candidate) => candidate.source),
          native_fee_instruction: basisOmitsFee
            ? `${surcharged.map((candidate) => candidate.source).join(", ")} charge a native fee on top of the input, in a different token than the output. Compare native_fee and total_native_input alongside amount_out; ranking on amount_out alone understates their cost.`
            : `${surcharged.map((candidate) => candidate.source).join(", ")} charge a native fee on top of the input. The basis nets it out, so rank on amount_out minus native_fee rather than on amount_out.`,
        }
      : {}),
    retry_recommended: retryRecommended,
    retry_instruction: retryRecommended
      ? "No provider returned a usable quote; retry before relying on this result."
      : null,
  };
}

function quoteSelection(
  intent: QuoteIntent,
  result: {
    selected: QuoteCandidate;
    candidates: QuoteCandidate[];
    failures: CandidateFailure[];
  },
) {
  return {
    ...quoteComparison(intent, result),
    selected_source: result.selected.source,
  };
}

async function quoteEkubo(
  env: Env,
  intent: QuoteIntent,
  fetcher: Fetcher,
): Promise<QuoteCandidate> {
  if (intent.fundsDeposit && !canUseYulRouter(intent.chainId)) {
    // Without code at its address the call would succeed and swap nothing.
    throw new ServiceError(
      "unsupported_chain",
      "Ekubo's router cannot swap on this chain",
    );
  }
  const url = buildQuoterQuoteUrl({
    quoterUrl: env.EKUBO_QUOTER_URL,
    chainId: intent.chainId,
    tokenIn: intent.tokenIn,
    tokenOut: intent.tokenOut,
    quoteType: intent.quoteType,
    amount: intent.amount,
  });
  const quote = await fetchJson<EvmQuoterQuote>(url, fetcher);
  const calculated = quotedTotal(quote);
  const requested = BigInt(intent.amount);
  const exactOutput = intent.quoteType === "exact_output";
  if ((exactOutput && calculated >= 0n) || (!exactOutput && calculated <= 0n)) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Ekubo quote returned total_calculated with the wrong sign",
      quote,
    );
  }
  if (intent.fundsDeposit) assertReadableRoute(quote);
  return {
    source: "ekubo",
    sourceUrl: url,
    raw: quote,
    providerQuoteId: null,
    amountIn: exactOutput
      ? -calculated
      : resolveQuotedExactInAmount(quote, requested),
    amountOut: exactOutput ? requested : calculated,
    minimumAmountOut: null,
    maximumAmountIn: null,
    estimatedGas: quote.estimated_gas_cost,
    priceImpact: quote.price_impact,
    transaction: null,
    approvalRequired: false,
    approvalSpender: null,
    approvalActual: null,
    approvalTransactions: [],
    quoteExpiryTimestamp: null,
    expectedFillTime: null,
  };
}

function quotedTotal(quote: EvmQuoterQuote | null) {
  return parseSignedAmount(
    String(quote?.total_calculated),
    "total_calculated",
  );
}

/** So that a broken answer loses to another source instead of ending both. */
function assertReadableRoute({ splits }: EvmQuoterQuote) {
  try {
    if (splits.flatMap(({ route }) => route.map(quoterNodeToHop)).length > 0) {
      return;
    }
  } catch {
    // Reported below.
  }
  throw new ServiceError(
    "invalid_upstream_response",
    "Ekubo quote has no route that can be executed",
  );
}

const TAXED_TOKEN = "transfer_tax_token";

function assertNoTransferTax(quote: ZeroXQuote) {
  const { tokenMetadata } = quote as {
    tokenMetadata?: Record<string, Record<string, unknown> | null> | null;
  };
  const isTaxed = Object.values(tokenMetadata ?? {}).some((taxes) =>
    Object.values(taxes ?? {}).some((bps) => Number(bps ?? 0) > 0),
  );
  if (isTaxed) {
    throw new ServiceError(
      TAXED_TOKEN,
      "0x reports a tax on transfers of one of these tokens, so less would arrive than any quote states. Nothing was prepared.",
    );
  }
}

async function quoteZeroX(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
  slippagePpm?: bigint,
): Promise<QuoteCandidate> {
  if (!chainSupports(intent.chainId, "zero_x")) {
    throw new ServiceError(
      "unsupported_chain",
      `${unsupportedIntegrationMessage(intent.chainId, "zero_x")}, so 0x cannot quote this swap`,
    );
  }
  if (!env.ZERO_X_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "0x is not configured for this deployment",
    );
  }
  const endpoint = intent.sender ? "quote" : "price";
  const url = new URL(
    `/swap/allowance-holder/${endpoint}`,
    normalizedBase(env.ZERO_X_API_URL ?? ZERO_X_DEFAULT_URL),
  );
  url.searchParams.set("chainId", intent.chainId);
  url.searchParams.set("sellToken", zeroXToken(intent.tokenIn));
  url.searchParams.set("buyToken", zeroXToken(intent.tokenOut));
  url.searchParams.set(
    intent.quoteType === "exact_output" ? "buyAmount" : "sellAmount",
    intent.amount,
  );
  if (intent.sender) url.searchParams.set("taker", getAddress(intent.sender));
  if (intent.recipient)
    url.searchParams.set("recipient", getAddress(intent.recipient));
  if (intent.slippageBps !== undefined)
    url.searchParams.set("slippageBps", intent.slippageBps.toString());
  if (intent.zeroXExcludedSources !== undefined)
    url.searchParams.set("excludedSources", intent.zeroXExcludedSources);
  if (slippagePpm !== undefined)
    url.searchParams.set("slippagePpm", slippagePpm.toString());

  const quote = await fetchJson<ZeroXQuote>(url.toString(), fetcher, {
    headers: {
      "0x-api-key": env.ZERO_X_API_KEY,
      "0x-version": "v2",
    },
  }).catch((error: unknown) => {
    throw zeroXInputError(error) ?? error;
  });
  if (typeof quote !== "object" || quote === null) {
    throw new ServiceError(
      "invalid_upstream_response",
      "0x did not return a quote",
    );
  }
  // Before anything else about the quote: the tax is the token's.
  if (intent.fundsDeposit) assertNoTransferTax(quote);
  if (quote.liquidityAvailable !== true) {
    // Only an explicit "no" is an answer; anything else is worth another try.
    throw quote.liquidityAvailable === false
      ? new ServiceError(
          "insufficient_liquidity",
          "0x reported no liquidity for this pair",
          quote,
        )
      : new ServiceError(
          "invalid_upstream_response",
          "0x did not say whether it has liquidity for this pair",
          quote,
        );
  }
  const exactOutput = intent.quoteType === "exact_output";
  const amountInRaw = exactOutput
    ? (quote.estimatedNetSellAmount ?? quote.sellAmount)
    : (quote.sellAmount ?? intent.amount);
  if (!amountInRaw || !quote.buyAmount) {
    throw new ServiceError(
      "invalid_upstream_response",
      "0x quote omitted required buy or sell amounts",
      quote,
    );
  }
  const transaction = quote.transaction
    ? toUnsignedTransaction(intent.chainId, quote.transaction)
    : null;
  return {
    source: "0x",
    sourceUrl: url.toString(),
    raw: quote,
    providerQuoteId: null,
    amountIn: zeroXAmount(amountInRaw, "sellAmount"),
    amountOut: zeroXAmount(quote.buyAmount, "buyAmount"),
    minimumAmountOut:
      !exactOutput && quote.minBuyAmount ? zeroXAmount(quote.minBuyAmount, "minBuyAmount") : null,
    maximumAmountIn:
      exactOutput && quote.maxSellAmount ? zeroXAmount(quote.maxSellAmount, "maxSellAmount") : null,
    estimatedGas: zeroXGasLimit(quote),
    priceImpact: null,
    transaction,
    approvalRequired: quote.issues?.allowance != null,
    approvalSpender:
      quote.issues?.allowance?.spender ?? quote.allowanceTarget ?? null,
    approvalActual: quote.issues?.allowance
      ? BigInt(quote.issues.allowance.actual)
      : null,
    approvalTransactions: [],
    quoteExpiryTimestamp: null,
    expectedFillTime: null,
  };
}

function zeroXAmount(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) {
    throw new ServiceError("invalid_upstream_response", `0x ${field} must be a nonnegative decimal integer string; re-quote before wallet simulation`);
  }
  return BigInt(value);
}

async function quoteZeroXWithProtection(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
): Promise<QuoteCandidate> {
  if (intent.zeroXSlippagePpm !== undefined) {
    return quoteZeroX(
      env,
      { ...intent, slippageBps: undefined },
      fetcher,
      intent.zeroXSlippagePpm,
    );
  }
  if (intent.maxOutputLoss === undefined) return quoteZeroX(env, intent, fetcher);
  // First establish a fresh output basis. Neither this quote nor its calldata
  // is handed off when a positive budget was requested.
  const baseline = await quoteZeroX(env, { ...intent, slippageBps: 0 }, fetcher);
  if (baseline.amountOut <= 0n) {
    throw new ServiceError("invalid_upstream_response", "0x buyAmount must be positive; re-quote before wallet simulation");
  }
  const budget = BigInt(intent.maxOutputLoss);
  const ppm = budget * 1_000_000n / baseline.amountOut;
  if (budget === 0n) return checkedZeroXOutputLoss(baseline, budget);
  if (ppm === 0n || ppm >= 1_000_000n) {
    throw new ServiceError("unsupported_swap_protection", "0x max_output_loss must allow at least 1 ppm of quoted output and be less than amount_out. Choose an Ekubo route for finer precision; never substitute zero or widen without user authorization; an authorized change needs a fresh quote/plan and simulation.");
  }
  const candidate = await quoteZeroX(env, { ...intent, slippageBps: undefined }, fetcher, ppm);
  return checkedZeroXOutputLoss(candidate, budget);
}

function checkedZeroXOutputLoss(
  candidate: QuoteCandidate,
  budget: bigint,
): QuoteCandidate {
  const minimum = candidate.minimumAmountOut;
  if (minimum === null || minimum <= 0n || minimum > candidate.amountOut) {
    throw new ServiceError("invalid_upstream_response", "0x omitted or returned an invalid minBuyAmount; re-quote before wallet simulation");
  }
  const permittedLoss = candidate.amountOut - minimum;
  if (permittedLoss > budget || (budget > 0n && permittedLoss === 0n)) {
    throw new ServiceError("unsupported_swap_protection", "0x minBuyAmount cannot enforce a nonzero loss within max_output_loss at current price/precision. Re-quote or choose Ekubo; never widen without user authorization or retry these bytes; an authorized change needs a fresh quote/plan and simulation.");
  }
  return candidate;
}

async function quoteAcross(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
): Promise<QuoteCandidate> {
  const destinationChainId = intent.destinationChainId ?? intent.chainId;
  for (const chainId of [intent.chainId, destinationChainId]) {
    if (!chainSupports(chainId, "across")) {
      throw new ServiceError(
        "unsupported_chain",
        `${unsupportedIntegrationMessage(chainId, "across")}, so Across cannot quote this transfer`,
      );
    }
  }
  if (!env.ACROSS_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "Across is not configured for this deployment",
    );
  }
  const url = new URL(
    "v1/quotes",
    normalizedBase(env.ACROSS_API_URL ?? ACROSS_DEFAULT_URL),
  ).toString();
  const quote = await fetchAcross(url, env.ACROSS_API_KEY, fetcher, {
    body: acrossQuoteRequest(intent, destinationChainId),
  });
  const execution = acrossExecution(quote, intent);
  return {
    source: "across",
    sourceUrl: url,
    raw: quote,
    providerQuoteId: quote.orderId ?? null,
    amountIn: BigInt(quote.origin.amount),
    amountOut: BigInt(quote.destination.amount),
    minimumAmountOut: BigInt(quote.destination.minAmount),
    maximumAmountIn: BigInt(quote.origin.maxAmount),
    estimatedGas: execution.gas,
    priceImpact: null,
    transaction: execution.transaction,
    approvalRequired: execution.approvals.length > 0,
    approvalSpender: execution.spender,
    approvalActual: null,
    approvalTransactions: execution.approvals,
    quoteExpiryTimestamp: acrossExpiry(quote.expiresAt),
    expectedFillTime: acrossFillTimeSeconds(quote.expectedFillTimeMs),
  };
}

/**
 * Builds the POST /v1/quotes body. The body is strict upstream, so only
 * documented fields are sent. The plan executes approvals and one transaction
 * from the wallet, so the request declares exactly those operations and an
 * exact-amount approval: Across then funds the order with an approval and an
 * on-chain `prefunded-store` deposit, never a signature to POST back.
 */
function acrossQuoteRequest(
  intent: QuoteSelectionIntent,
  destinationChainId: string,
): Record<string, unknown> {
  const depositor = intent.sender
    ? getAddress(intent.sender)
    : ACROSS_PREVIEW_DEPOSITOR;
  const recipient = intent.recipient ? getAddress(intent.recipient) : depositor;
  const exactOutput = intent.quoteType === "exact_output";
  return {
    origin: {
      token: { chainId: Number(intent.chainId), address: getAddress(intent.tokenIn) },
      ...(exactOutput ? {} : { amount: intent.amount }),
      depositor,
    },
    destination: {
      token: { chainId: Number(destinationChainId), address: getAddress(intent.tokenOut) },
      ...(exactOutput ? { amount: intent.amount } : {}),
      recipient,
    },
    amountType: exactOutput ? "exact_output" : "exact_input",
    capabilities: {
      operations: [
        { kind: "approve_token", ecosystem: "evm" },
        { kind: "send_transaction", ecosystem: "evm" },
      ],
    },
    authorizationPolicy: { allowedTypes: ["approval"], approvalAmount: "exact" },
    // The Across API still accepts whole-bps slippage beside its USD-loss
    // `maxFee`; maxFee also bounds fees, so it is not a slippage substitute.
    ...(intent.slippageBps === undefined ? {} : { slippageBps: intent.slippageBps }),
  };
}

/**
 * Across answers with two error envelopes: a flat `{ code, message }` from its
 * gateway and `{ error: { code, message, ... } }` from its services. Both are
 * normalized to the code and message they carry.
 */
async function fetchAcross(
  url: string,
  apiKey: string,
  fetcher: Fetcher,
  request: { body: Record<string, unknown> },
): Promise<AcrossQuote> {
  try {
    return await fetchJson<AcrossQuote>(url, fetcher, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(request.body),
    });
  } catch (error) {
    const nested = (
      error instanceof ServiceError
        ? (error.details as { error?: { code?: unknown; message?: unknown } })
        : undefined
    )?.error;
    if (
      error instanceof ServiceError &&
      typeof nested?.code === "string" &&
      typeof nested.message === "string"
    ) {
      throw new ServiceError(nested.code, `Across: ${nested.message}`, error.details);
    }
    throw error;
  }
}

/**
 * Reads the quote's ordered `nextActions` into the approvals and the one
 * deposit transaction the plan executes. A quote this plan cannot express
 * (a signature, a Solana step, a POST back to Across) is refused rather than
 * partially executed.
 */
function acrossExecution(
  quote: AcrossQuote,
  intent: QuoteSelectionIntent,
): AcrossExecution {
  const actions = quote.nextActions ?? [];
  const approvals: UnsignedTransaction[] = [];
  let spender: Address | null = null;
  const transactions: AcrossAction[] = [];
  for (const action of actions) {
    if (action.chainId !== Number(intent.chainId) || action.ecosystem !== "evm") {
      throw acrossUnsupported(quote, `${action.id} is not an EVM action on chain ${intent.chainId}`);
    }
    if (action.kind === "approve_token") {
      spender = getAddress(action.spender as Address);
      approvals.push(acrossApproval(quote, intent, action, spender));
    } else if (action.kind === "send_transaction") {
      transactions.push(action);
    } else {
      throw acrossUnsupported(quote, `${action.kind} is not a transaction`);
    }
  }
  const [deposit] = transactions;
  if (transactions.length !== 1 || deposit.to === undefined || deposit.data === undefined) {
    throw acrossUnsupported(quote, "expected exactly one deposit transaction");
  }
  return {
    approvals,
    spender,
    // The gas estimate is informational upstream (a lower bound on some
    // chains), so it is reported but not used as the transaction's limit.
    transaction: toUnsignedTransaction(intent.chainId, {
      to: deposit.to as Address,
      data: deposit.data,
      value: deposit.value,
    }),
    gas: gasUnits(deposit.estimatedOriginGas?.gasUnits),
  };
}

function acrossApproval(
  quote: AcrossQuote,
  intent: QuoteSelectionIntent,
  action: AcrossAction,
  spender: Address,
): UnsignedTransaction {
  const amount = BigInt(action.amount ?? "-1");
  const cap = BigInt(quote.origin.maxAmount);
  if (
    action.tokenAddress === undefined ||
    getAddress(action.tokenAddress) !== getAddress(intent.tokenIn) ||
    amount < 0n ||
    amount > cap ||
    (action.id === "approval-reset") !== (amount === 0n)
  ) {
    throw acrossUnsupported(quote, `${action.id} does not approve the input token within its funded cap`);
  }
  return erc20Approval(intent.chainId, intent.tokenIn, spender, amount);
}

function acrossUnsupported(quote: AcrossQuote, reason: string): ServiceError {
  return new ServiceError(
    "invalid_upstream_response",
    `Across returned a quote this server cannot express as wallet transactions: ${reason}. Request a fresh quote or choose another source.`,
    quote,
  );
}

function acrossExpiry(expiresAt: string | undefined): number | null {
  const parsed = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function acrossFillTimeSeconds(milliseconds: number | undefined): number | null {
  return typeof milliseconds === "number" && Number.isFinite(milliseconds) && milliseconds >= 0
    ? Math.ceil(milliseconds / 1000)
    : null;
}

function isCrossChainSource(source: QuoteCollectionSource): boolean {
  return source === "across" || source === "layerzero" || source === "lifi";
}

const layerZeroChainCatalog = new Map<
  string,
  { fetchedAt: number; keys: Promise<Map<string, string>> }
>();

function layerZeroChainKeys(
  baseUrl: string,
  fetcher: Fetcher,
): Promise<Map<string, string>> {
  const cached = layerZeroChainCatalog.get(baseUrl);
  if (cached && Date.now() - cached.fetchedAt < LAYERZERO_CHAINS_TTL_MS) {
    return cached.keys;
  }
  const keys = fetchLayerZeroChainKeys(baseUrl, fetcher).catch(
    (error: unknown) => {
      if (layerZeroChainCatalog.get(baseUrl)?.keys === keys) {
        layerZeroChainCatalog.delete(baseUrl);
      }
      throw error;
    },
  );
  layerZeroChainCatalog.set(baseUrl, { fetchedAt: Date.now(), keys });
  return keys;
}

async function fetchLayerZeroChainKeys(
  baseUrl: string,
  fetcher: Fetcher,
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  let nextToken: string | undefined;
  for (let page = 0; page < LAYERZERO_CHAINS_MAX_PAGES; page += 1) {
    const url = new URL("chains", normalizedBase(baseUrl));
    if (nextToken !== undefined) {
      url.searchParams.set("pagination[nextToken]", nextToken);
    }
    const body = await fetchJson<LayerZeroChainsResponse>(
      url.toString(),
      fetcher,
      { headers: layerZeroHeaders() },
    );
    for (const chain of body.chains ?? []) {
      if (chain.chainType !== "EVM") continue;
      if (typeof chain.chainId !== "number" || !Number.isFinite(chain.chainId))
        continue;
      if (typeof chain.chainKey !== "string" || chain.chainKey === "") continue;
      keys.set(BigInt(chain.chainId).toString(), chain.chainKey);
    }
    nextToken = body.pagination?.nextToken;
    if (nextToken === undefined || nextToken === "") break;
  }
  if (keys.size === 0) {
    throw new ServiceError(
      "invalid_upstream_response",
      "LayerZero returned no EVM chains",
    );
  }
  return keys;
}

async function layerZeroChainKey(
  baseUrl: string,
  fetcher: Fetcher,
  chainId: string,
  side: "origin" | "destination",
): Promise<string> {
  const keys = await layerZeroChainKeys(baseUrl, fetcher);
  const key = keys.get(BigInt(chainId).toString());
  if (key === undefined) {
    throw new ServiceError(
      "unsupported_chain",
      `LayerZero does not list an EVM chain with id ${chainId} as this transfer's ${side}`,
    );
  }
  return key;
}

function layerZeroToken(token: Address): string {
  return BigInt(token) === 0n ? LAYERZERO_NATIVE_TOKEN : getAddress(token);
}

interface LayerZeroSteps {
  transaction: UnsignedTransaction;
  approvalSpender: Address | null;
}

/**
 * The spender an ERC-20 approval names, or null when the calldata is not an
 * approval at all.
 *
 * The spender is read out of the step LayerZero built rather than assumed: the
 * documented hazard on this API is approving the LZMulticall wrapper instead
 * of the TransferDelegate, and decoding the step the API itself produced is
 * what makes that mistake unrepresentable here.
 */
function erc20ApprovalSpender(data: Hex): Address | null {
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data });
    if (decoded.functionName !== "approve") return null;
    return getAddress(decoded.args[0] as Address);
  } catch {
    return null;
  }
}

function layerZeroSteps(
  quote: LayerZeroQuote,
  chainId: string,
): LayerZeroSteps | null {
  const steps = quote.userSteps ?? [];
  if (steps.length === 0) return null;
  const encoded: LayerZeroEncodedTransaction[] = [];
  for (const step of steps) {
    if (step.type !== "TRANSACTION") return null;
    if (step.chainType !== undefined && step.chainType !== "EVM") return null;
    const transaction = step.transaction?.encoded;
    if (!transaction?.to || !transaction.data) return null;
    encoded.push(transaction);
  }
  const transfer = encoded[encoded.length - 1];
  // Everything before the transfer must be an approval this server can re-issue
  // for an exact amount. Anything else is a call it cannot reason about, and
  // passing it through unread is not something a bridge plan should do.
  let approvalSpender: Address | null = null;
  for (const step of encoded.slice(0, -1)) {
    const spender = erc20ApprovalSpender(step.data);
    if (spender === null) return null;
    approvalSpender = spender;
  }
  return {
    transaction: {
      chainId,
      to: getAddress(transfer.to),
      data: transfer.data,
      value: BigInt(transfer.value ?? 0),
      ...(transfer.gasLimit === undefined
        ? {}
        : { gas: BigInt(transfer.gasLimit) }),
    },
    approvalSpender,
  };
}

function selectLayerZeroQuote(
  quotes: LayerZeroQuote[],
  chainId: string,
): { quote: LayerZeroQuote; steps: LayerZeroSteps | null } {
  const priced = quotes
    .filter(
      (quote) =>
        typeof quote.srcAmount === "string" &&
        typeof quote.dstAmount === "string",
    )
    .map((quote) => ({ quote, steps: layerZeroSteps(quote, chainId) }));
  if (priced.length === 0) {
    throw new ServiceError(
      "invalid_upstream_response",
      "LayerZero returned no quote carrying both a source and a destination amount",
      quotes,
    );
  }
  const executable = priced.filter((entry) => entry.steps !== null);
  const pool = executable.length > 0 ? executable : priced;
  return pool.reduce((best, entry) =>
    BigInt(entry.quote.dstAmount as string) >
    BigInt(best.quote.dstAmount as string)
      ? entry
      : best,
  );
}

function layerZeroExpiry(expiresAt: string | undefined): number | null {
  if (expiresAt === undefined) return null;
  const parsed = Date.parse(expiresAt);
  return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
}

function layerZeroFillTimeSeconds(
  estimated: string | number | null | undefined,
): number | null {
  if (estimated === undefined || estimated === null) return null;
  const milliseconds = Number(estimated);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  return Math.round(milliseconds / 1000);
}

async function quoteLayerZero(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
): Promise<QuoteCandidate> {
  if (!env.LAYER_ZERO_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "LayerZero is not configured for this deployment",
    );
  }
  if (intent.quoteType === "exact_output") {
    throw new ServiceError(
      "unsupported_quote_type",
      "LayerZero quotes an exact source amount only; request exact_input for a LayerZero route, or use Across for exact output",
    );
  }
  const baseUrl = env.LAYER_ZERO_API_URL ?? LAYERZERO_DEFAULT_URL;
  const destinationChainId = intent.destinationChainId ?? intent.chainId;
  const [srcChainKey, dstChainKey] = await Promise.all([
    layerZeroChainKey(baseUrl, fetcher, intent.chainId, "origin"),
    layerZeroChainKey(baseUrl, fetcher, destinationChainId, "destination"),
  ]);
  const srcWalletAddress = intent.sender
    ? getAddress(intent.sender)
    : LAYERZERO_PREVIEW_WALLET;
  const dstWalletAddress = intent.recipient
    ? getAddress(intent.recipient)
    : srcWalletAddress;
  const url = new URL("quotes", normalizedBase(baseUrl));
  const request = {
    srcChainKey,
    dstChainKey,
    srcTokenAddress: layerZeroToken(intent.tokenIn),
    dstTokenAddress: layerZeroToken(intent.tokenOut),
    srcWalletAddress,
    dstWalletAddress,
    amount: intent.amount,
    options: {
      amountType: "EXACT_SRC_AMOUNT",
      ...(intent.slippageBps === undefined
        ? {}
        : {
            feeTolerance: {
              type: "PERCENT",
              amount: intent.slippageBps / 100,
            },
          }),
    },
  };
  const response = await fetchJson<LayerZeroQuotesResponse>(
    url.toString(),
    fetcher,
    {
      method: "POST",
      headers: {
        ...layerZeroHeaders(env.LAYER_ZERO_API_KEY),
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    },
  );
  if (response.error) {
    throw new ServiceError(
      "upstream_error",
      typeof response.error.message === "string"
        ? response.error.message
        : "LayerZero rejected this transfer request",
      response.error,
    );
  }
  const quotes = response.quotes ?? [];
  if (quotes.length === 0) {
    throw new ServiceError(
      "quote_unavailable",
      "LayerZero returned no route for this transfer",
      response,
    );
  }
  const selected = selectLayerZeroQuote(quotes, intent.chainId);
  const quote = selected.quote;
  const steps = selected.steps;
  return {
    source: "layerzero",
    sourceUrl: url.toString(),
    raw: quote,
    providerQuoteId: typeof quote.id === "string" ? quote.id : null,
    amountIn: BigInt(quote.srcAmount as string),
    amountOut: BigInt(quote.dstAmount as string),
    minimumAmountOut:
      quote.dstAmountMin === undefined ? null : BigInt(quote.dstAmountMin),
    maximumAmountIn: null,
    estimatedGas:
      steps?.transaction.gas === undefined
        ? null
        : Number(steps.transaction.gas),
    priceImpact: null,
    transaction: steps?.transaction ?? null,
    approvalRequired: steps?.approvalSpender != null,
    approvalSpender: steps?.approvalSpender ?? null,
    approvalActual: null,
    approvalTransactions: [],
    quoteExpiryTimestamp: layerZeroExpiry(quote.expiresAt),
    expectedFillTime: layerZeroFillTimeSeconds(quote.duration?.estimated),
  };
}

/**
 * The origin-chain call one LI.FI quote resolves to.
 *
 * The chain is checked rather than trusted. Everything downstream states the
 * origin chain from the intent, so a transactionRequest built for a different
 * one would otherwise be relabelled and signed against the wrong network
 * instead of rejected.
 */
function liFiTransaction(
  request: LiFiTransactionRequest | undefined,
  chainId: string,
): UnsignedTransaction {
  if (!request?.to || !request.data) {
    throw new ServiceError(
      "invalid_upstream_response",
      "LI.FI quote omitted the transaction that executes it",
      request,
    );
  }
  if (
    request.chainId !== undefined &&
    BigInt(request.chainId) !== BigInt(chainId)
  ) {
    throw new ServiceError(
      "invalid_upstream_response",
      `LI.FI returned a transaction for chain ${request.chainId} on a transfer whose origin is ${chainId}`,
      request,
    );
  }
  return {
    chainId,
    to: getAddress(request.to),
    data: request.data,
    value: BigInt(request.value ?? 0),
    ...(request.gasLimit === undefined
      ? {}
      : { gas: BigInt(request.gasLimit) }),
  };
}

async function quoteLiFi(
  env: Env,
  intent: QuoteSelectionIntent,
  fetcher: Fetcher,
): Promise<QuoteCandidate> {
  if (!env.LI_FI_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "LI.FI is not configured for this deployment",
    );
  }
  const baseUrl = env.LI_FI_API_URL ?? LIFI_DEFAULT_URL;
  const destinationChainId = intent.destinationChainId ?? intent.chainId;
  const exactOutput = intent.quoteType === "exact_output";
  const url = new URL(
    exactOutput ? "quote/toAmount" : "quote",
    normalizedBase(baseUrl),
  );
  url.searchParams.set("fromChain", intent.chainId);
  url.searchParams.set("toChain", destinationChainId);
  url.searchParams.set("fromToken", getAddress(intent.tokenIn));
  url.searchParams.set("toToken", getAddress(intent.tokenOut));
  url.searchParams.set(exactOutput ? "toAmount" : "fromAmount", intent.amount);
  url.searchParams.set(
    "fromAddress",
    intent.sender ? getAddress(intent.sender) : LIFI_PREVIEW_SENDER,
  );
  if (intent.recipient) {
    url.searchParams.set("toAddress", getAddress(intent.recipient));
  }
  if (intent.slippageBps !== undefined) {
    url.searchParams.set("slippage", (intent.slippageBps / 10_000).toString());
  }
  if (env.LI_FI_INTEGRATOR) {
    url.searchParams.set("integrator", env.LI_FI_INTEGRATOR);
  }
  if (!intent.sender) url.searchParams.set("skipSimulation", "true");

  const quote = await fetchJson<LiFiQuote>(url.toString(), fetcher, {
    headers: liFiHeaders(env.LI_FI_API_KEY),
  });
  const estimate = quote.estimate;
  if (
    typeof estimate?.fromAmount !== "string" ||
    typeof estimate.toAmount !== "string"
  ) {
    throw new ServiceError(
      "invalid_upstream_response",
      "LI.FI quote omitted the amounts it estimates",
      quote,
    );
  }
  const transaction = liFiTransaction(quote.transactionRequest, intent.chainId);
  const approvalRequired =
    BigInt(intent.tokenIn) !== 0n && estimate.approvalAddress !== undefined;
  return {
    source: "lifi",
    sourceUrl: url.toString(),
    raw: quote,
    providerQuoteId: typeof quote.id === "string" ? quote.id : null,
    amountIn: BigInt(estimate.fromAmount),
    amountOut: BigInt(estimate.toAmount),
    minimumAmountOut:
      typeof estimate.toAmountMin === "string"
        ? BigInt(estimate.toAmountMin)
        : null,
    maximumAmountIn: exactOutput ? BigInt(estimate.fromAmount) : null,
    estimatedGas:
      transaction.gas === undefined ? null : Number(transaction.gas),
    priceImpact: null,
    transaction,
    approvalRequired,
    approvalSpender: approvalRequired
      ? getAddress(estimate.approvalAddress as Address)
      : null,
    approvalActual: null,
    approvalTransactions: [],
    quoteExpiryTimestamp: null,
    expectedFillTime:
      typeof estimate.executionDuration === "number"
        ? estimate.executionDuration
        : null,
  };
}

export interface ValueTransferStatusInput {
  source?: "layerzero" | "lifi";
  quoteId?: string;
  transactionHash?: string;
  originChainId?: string;
  destinationChainId?: string;
}

export async function getValueTransferStatus(
  env: Env,
  input: ValueTransferStatusInput,
  fetcher: Fetcher = fetch,
) {
  return (input.source ?? "layerzero") === "lifi"
    ? liFiTransferStatus(env, input, fetcher)
    : layerZeroTransferStatus(env, input, fetcher);
}

async function layerZeroTransferStatus(
  env: Env,
  input: ValueTransferStatusInput,
  fetcher: Fetcher,
) {
  if (!env.LAYER_ZERO_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "LayerZero is not configured for this deployment",
    );
  }
  if (input.quoteId === undefined) {
    throw new ServiceError(
      "missing_quote_id",
      "LayerZero reuses the quote id as the transfer id and resolves a transfer by it; pass the executed option's provider_quote_id as quote_id.",
    );
  }
  const baseUrl = env.LAYER_ZERO_API_URL ?? LAYERZERO_DEFAULT_URL;
  const url = new URL(
    `status/${encodeURIComponent(input.quoteId)}`,
    normalizedBase(baseUrl),
  );
  if (input.transactionHash !== undefined) {
    url.searchParams.set("txHash", input.transactionHash);
  }
  const body = await fetchJson<LayerZeroStatusResponse>(
    url.toString(),
    fetcher,
    { headers: layerZeroHeaders(env.LAYER_ZERO_API_KEY) },
  );
  const status = typeof body.status === "string" ? body.status : "UNKNOWN";
  const settled = status === "SUCCEEDED" || status === "FAILED";
  return {
    source: "layerzero",
    source_url: url.toString(),
    quote_id: input.quoteId,
    origin_transaction_hash: input.transactionHash ?? null,
    status,
    substatus: null,
    substatus_message: null,
    settled,
    explorer_url: typeof body.explorerUrl === "string" ? body.explorerUrl : null,
    execution_history: (body.executionHistory ?? []).map((entry) => ({
      event: entry.event ?? null,
      chain_key: entry.transaction?.chainKey ?? null,
      transaction_hash: entry.transaction?.hash ?? null,
      timestamp: entry.transaction?.timestamp ?? null,
    })),
    polling: {
      settled,
      instruction: settled
        ? status === "SUCCEEDED"
          ? "The transfer was delivered on the destination chain. Stop polling and report the destination transaction from execution_history."
          : "The transfer failed. Stop polling, report it, and do not resubmit the origin calldata; request a fresh quote before trying again."
        : "The transfer is still in flight. Poll this tool again in fifteen to thirty seconds, passing the same quote_id and the origin transaction_hash. A cross-chain transfer settles in minutes, not seconds, so polling faster than that spends a metered budget the next quote also needs without learning anything sooner. UNKNOWN immediately after submission usually means the transfer has not been indexed yet, not that it is lost.",
    },
  };
}

async function liFiTransferStatus(
  env: Env,
  input: ValueTransferStatusInput,
  fetcher: Fetcher,
) {
  if (!env.LI_FI_API_KEY) {
    throw new ServiceError(
      "provider_not_configured",
      "LI.FI is not configured for this deployment",
    );
  }
  if (input.transactionHash === undefined) {
    throw new ServiceError(
      "missing_transaction_hash",
      "LI.FI resolves a transfer only by its origin transaction hash; pass transaction_hash. Unlike LayerZero the quote id is not a transfer id here — LI.FI rejects it outright — so there is nothing to look up before the origin transaction has been sent.",
    );
  }
  const baseUrl = env.LI_FI_API_URL ?? LIFI_DEFAULT_URL;
  const url = new URL("status", normalizedBase(baseUrl));
  url.searchParams.set("txHash", input.transactionHash);
  if (input.originChainId !== undefined) {
    url.searchParams.set("fromChain", input.originChainId);
  }
  if (input.destinationChainId !== undefined) {
    url.searchParams.set("toChain", input.destinationChainId);
  }
  const body = await liFiStatusBody(url.toString(), fetcher, env.LI_FI_API_KEY);
  const status = typeof body.status === "string" ? body.status : "UNKNOWN";
  const substatus = typeof body.substatus === "string" ? body.substatus : null;
  // DONE and FAILED are final. So is INVALID, which says this hash is not a
  // transfer LI.FI can resolve rather than that it has not landed yet, and no
  // amount of polling changes that. NOT_FOUND is the not-yet-indexed one.
  const settled =
    status === "DONE" || status === "FAILED" || status === "INVALID";
  return {
    source: "lifi",
    source_url: url.toString(),
    quote_id: input.quoteId ?? null,
    origin_transaction_hash: input.transactionHash,
    status,
    substatus,
    substatus_message:
      typeof body.substatusMessage === "string" ? body.substatusMessage : null,
    settled,
    explorer_url:
      typeof body.lifiExplorerLink === "string"
        ? body.lifiExplorerLink
        : typeof body.bridgeExplorerLink === "string"
          ? body.bridgeExplorerLink
          : null,
    execution_history: liFiStatusHistory(body),
    polling: {
      settled,
      instruction: liFiStatusInstruction(status, substatus),
    },
  };
}

const LIFI_NOT_FOUND_CODE = 1003;

async function liFiStatusBody(
  url: string,
  fetcher: Fetcher,
  apiKey: string,
): Promise<LiFiStatusResponse> {
  try {
    return await fetchJson<LiFiStatusResponse>(url, fetcher, {
      headers: liFiHeaders(apiKey),
    });
  } catch (error) {
    if (
      error instanceof ServiceError &&
      isRecord(error.details) &&
      error.details.code === LIFI_NOT_FOUND_CODE
    ) {
      return { status: "NOT_FOUND" };
    }
    throw error;
  }
}

function liFiStatusHistory(body: LiFiStatusResponse) {
  return (
    [
      ["SENT", body.sending],
      ["RECEIVED", body.receiving],
    ] as const
  ).flatMap(([event, leg]) =>
    typeof leg?.txHash !== "string"
      ? []
      : [
          {
            event,
            chain_key: leg.chainId === undefined ? null : String(leg.chainId),
            transaction_hash: leg.txHash,
            timestamp: leg.timestamp ?? null,
          },
        ],
  );
}

function liFiStatusInstruction(
  status: string,
  substatus: string | null,
): string {
  if (status === "DONE") {
    // A DONE transfer is not automatically a delivered one: LI.FI reports a
    // refund and a partial fill as completed states of the transfer, and the
    // difference is the whole of what the user needs to hear.
    if (substatus === "REFUNDED") {
      return "The transfer could not be completed and the input was refunded on the origin chain. Stop polling and report the refund; the destination never received these funds.";
    }
    if (substatus === "PARTIAL") {
      return "The transfer was only partially filled: some destination assets arrived and the rest was refunded or is held. Stop polling, report the amounts from execution_history, and check the destination balance before acting on it.";
    }
    return "The transfer was delivered on the destination chain. Stop polling and report the destination transaction from execution_history.";
  }
  if (status === "FAILED") {
    return "The transfer failed. Stop polling, report it, and do not resubmit the origin calldata; request a fresh quote before trying again.";
  }
  if (status === "INVALID") {
    return "LI.FI does not recognize this hash or step id as one of its transfers. Stop polling and check that the identifier came from an executed LI.FI option and that origin_chain_id names the chain it was sent on; polling cannot resolve this.";
  }
  return "The transfer is still in flight. Poll this tool again in fifteen to thirty seconds, passing the same identifiers. A cross-chain transfer settles in minutes, not seconds, so polling faster spends a metered budget the next quote also needs without learning anything sooner. NOT_FOUND immediately after submission usually means the transfer has not been indexed yet, not that it is lost.";
}

function quoteDiscoveryRequest(intent: QuoteIntent) {
  return {
    chain_id: intent.chainId,
    destination_chain_id: intent.destinationChainId ?? intent.chainId,
    token_in: getAddress(intent.tokenIn),
    token_out: getAddress(intent.tokenOut),
    quote_type: intent.quoteType,
    amount: intent.amount,
  };
}

function quoteRequest(intent: QuoteSelectionIntent, source: QuoteSource) {
  return {
    ...quoteDiscoveryRequest(intent),
    source,
    sender: intent.sender ? getAddress(intent.sender) : null,
    recipient: intent.recipient ? getAddress(intent.recipient) : null,
  };
}

function swapJurisdiction(intent: QuoteIntent) {
  return quoteJurisdiction([
    { chainId: intent.chainId, token: intent.tokenIn, side: "sell" },
    { chainId: intent.destinationChainId ?? intent.chainId, token: intent.tokenOut, side: "buy" },
  ]);
}

function serializeCompleteQuote(
  intent: QuoteIntent,
  candidate: QuoteCandidate,
  preparation: SwapPreparationIntent | null,
  includeRawQuotes = false,
) {
  return {
    source: candidate.source,
    source_url: candidate.sourceUrl,
    normalized: serializeCandidate(intent, candidate),
    jurisdiction: swapJurisdiction(intent),
    ...(includeRawQuotes ? { quote: candidate.raw } : {}),
    ...(preparation === null
      ? { execution: null, execution_unavailable: null }
      : executableQuote(preparation, candidate)),
  };
}

function executableQuote(
  intent: SwapPreparationIntent,
  candidate: QuoteCandidate,
) {
  let prepared: PreparedCandidate;
  try {
    prepared = prepareCandidate(intent, candidate);
  } catch (error) {
    return {
      execution: null,
      execution_unavailable: {
        code: error instanceof ServiceError ? error.code : "unexpected_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
  return {
    execution: {
      plan_id: prepared.planId,
      execution_plan_ready: true,
      jurisdiction: swapJurisdiction(intent),
      quote: preparedQuote(intent, candidate, prepared),
      execution_plan: prepared.executionPlan,
    },
    execution_unavailable: null,
  };
}

function nativeFee(
  intent: QuoteIntent,
  candidate: QuoteCandidate,
): bigint | null {
  if (candidate.transaction === null) return null;
  const swapped = BigInt(intent.tokenIn) === 0n ? candidate.amountIn : 0n;
  const value = candidate.transaction.value;
  return value > swapped ? value - swapped : 0n;
}

function serializeCandidate(intent: QuoteIntent, candidate: QuoteCandidate) {
  const fee = nativeFee(intent, candidate);
  return {
    source: candidate.source,
    provider_quote_id: candidate.providerQuoteId,
    amount_in: candidate.amountIn.toString(),
    amount_out: candidate.amountOut.toString(),
    minimum_amount_out: candidate.minimumAmountOut?.toString() ?? null,
    maximum_amount_in: candidate.maximumAmountIn?.toString() ?? null,
    native_fee: fee?.toString() ?? null,
    total_native_input: candidate.transaction?.value.toString() ?? null,
    estimated_gas: candidate.estimatedGas,
    price_impact: candidate.priceImpact,
    quote_expiry_timestamp: candidate.quoteExpiryTimestamp,
    expected_fill_time_seconds: candidate.expectedFillTime,
  };
}

function buildApprovalTransactions(
  intent: SwapPreparationIntent,
  candidate: QuoteCandidate,
): UnsignedTransaction[] {
  if (
    BigInt(intent.tokenIn) === 0n ||
    !candidate.approvalRequired ||
    candidate.approvalSpender === null
  ) {
    return [];
  }
  const amount = candidate.maximumAmountIn ?? candidate.amountIn;
  return [
    ...(candidate.approvalActual !== null && candidate.approvalActual > 0n
      ? [
          erc20Approval(
            intent.chainId,
            intent.tokenIn,
            candidate.approvalSpender,
            0n,
          ),
        ]
      : []),
    erc20Approval(
      intent.chainId,
      intent.tokenIn,
      candidate.approvalSpender,
      amount,
    ),
  ];
}

function erc20Approval(
  chainId: string,
  token: Address,
  spender: Address,
  amount: bigint,
): UnsignedTransaction {
  return {
    chainId,
    to: getAddress(token),
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [spender, amount],
    }),
    value: 0n,
  };
}

function serializeTransaction(
  transaction: UnsignedTransaction,
): PreparedTransaction {
  return {
    chain_id: transaction.chainId,
    to: transaction.to,
    data: transaction.data,
    value: transaction.value.toString(),
    ...(transaction.gas === undefined
      ? {}
      : { gas: transaction.gas.toString() }),
  };
}

function toUnsignedTransaction(
  chainId: string,
  transaction: {
    to: Address;
    data: Hex;
    value?: string;
    gas?: string | null;
  },
): UnsignedTransaction {
  return {
    chainId,
    to: getAddress(transaction.to),
    data: transaction.data,
    value: BigInt(transaction.value ?? 0),
    ...(transaction.gas == null ? {} : { gas: BigInt(transaction.gas) }),
  };
}

// The firm transaction's gas limit takes precedence over the indicative
// top-level estimate. A missing, null, zero or malformed value is unknown
// (null), never zero.
function zeroXGasLimit(quote: ZeroXQuote): number | null {
  return gasUnits(quote.transaction?.gas) ?? gasUnits(quote.gas);
}

function gasUnits(value: unknown): number | null {
  const parsed =
    typeof value === "string" && /^[0-9]+$/.test(value)
      ? Number(value)
      : typeof value === "number"
        ? value
        : null;
  return parsed !== null && Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : null;
}

/**
 * 0x answers a request it will never accept, such as a taker at or below
 * 0x000000000000000000000000000000000000ffff, with INPUT_INVALID and the
 * offending field. Repeating the same request cannot succeed, so this is
 * reported as `invalid_request` with 0x's field reasons instead of a generic
 * "The input is invalid" that reads as a transient failure.
 */
function zeroXInputError(error: unknown): ServiceError | null {
  if (!(error instanceof ServiceError) || error.code !== "INPUT_INVALID") {
    return null;
  }
  const details = (error.details as { data?: { details?: unknown } } | undefined)
    ?.data?.details;
  const reasons = Array.isArray(details)
    ? details.flatMap((detail) => {
        const { field, reason } = (detail ?? {}) as {
          field?: unknown;
          reason?: unknown;
        };
        return typeof reason === "string"
          ? [typeof field === "string" ? `${field}: ${reason}` : reason]
          : [];
      })
    : [];
  return new ServiceError(
    "invalid_request",
    reasons.length > 0
      ? `0x rejected the request (${reasons.join("; ")})`
      : "0x rejected the request as invalid input",
    error.details,
  );
}

function zeroXToken(token: Address): string {
  return BigInt(token) === 0n ? ZERO_X_NATIVE_TOKEN : getAddress(token);
}

function parseSignedAmount(value: string, label: string): bigint {
  if (!/^-?[0-9]+$/.test(value)) {
    throw new ServiceError(
      "invalid_upstream_response",
      `${label} must be a signed integer`,
    );
  }
  return BigInt(value);
}

function visibilityPriority(token: Record<string, unknown>): number {
  return typeof token.visibility_priority === "number"
    ? token.visibility_priority
    : Number.MIN_SAFE_INTEGER;
}

function tokenSymbol(token: Record<string, unknown>): string {
  return typeof token.symbol === "string" ? token.symbol.toLowerCase() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeResponseChainIds<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeResponseChainIds(entry)) as T;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "chain_id" &&
      (typeof entry === "string" || typeof entry === "number")
        ? normalizeResponseChainId(entry)
        : normalizeResponseChainIds(entry),
    ]),
  ) as T;
}

function normalizeResponseChainId(value: string | number): string {
  try {
    const parsed = BigInt(value);
    return parsed > 0n ? parsed.toString() : String(value);
  } catch {
    return String(value);
  }
}

/** The error an upstream names itself, or its HTTP status. */
function upstreamError(body: unknown, response: Response, url: string) {
  const { code, name, error, message } = (body ?? {}) as Record<string, unknown>;
  const firstText = (...values: unknown[]) =>
    values.find((value) => typeof value === "string") as string | undefined;
  return new ServiceError(
    firstText(code, name) ?? "upstream_error",
    firstText(error, message) ??
      `${response.status} ${response.statusText} from ${url}`,
    body,
  );
}

async function fetchJson<T>(
  url: string,
  fetcher: Fetcher,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetcher(url, {
    ...init,
    headers: { accept: "application/json", ...init.headers },
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ServiceError(
      "invalid_upstream_response",
      `Upstream returned non-JSON content from ${url}`,
      {
        status: response.status,
        content_type: response.headers.get("content-type"),
        body_snippet: raw.slice(0, 300),
      },
    );
  }
  if (!response.ok) {
    throw upstreamError(body, response, url);
  }
  return body as T;
}

function normalizedBase(url: string): string {
  return `${url.replace(/\/+$/, "")}/`;
}

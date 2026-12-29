import {
  EVM_MAX_SQRT_RATIO,
  EVM_MAX_TICK,
  EVM_MIN_SQRT_RATIO,
  EVM_MIN_TICK,
  fixedSqrtRatioToFloat,
  MAX_U128,
  toSqrtRatio,
} from "@ekubo/sdk";
import {
  type Abi,
  type Address,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  keccak256,
  numberToHex,
  stringToHex,
} from "viem";
import {
  errorResultDecodePlan,
  functionReadCall,
  readCallsBundle,
} from "./abi-decode.js";
import {
  deployedPositionsV3,
  hasPositionsV3,
  positionsV3Address,
} from "./contracts.js";
import {
  canCheckPoolPrice,
  type DepositBounds,
  depositBounds,
  PRICE_CHECK_ERRORS_ABI,
  priceCheckTransactions,
  withoutUnusedToken,
} from "./deposit-bounds.js";
import { isRetiredLiquidityExtension } from "./retired-extensions.js";
import { type Env, getTokens, ServiceError } from "./core.js";
import { quoteJurisdiction } from "./token-restrictions.js";
import {
  executionPlan,
  executionPlanFromSteps,
  type ExecutionPlanStepInput,
  type PreparedTransaction,
  type SimulationFailurePolicy,
  transactionIdentity,
} from "./execution-plan.js";
import { decodePoolConfig, derivePoolId, getPool, uint256 } from "./pools.js";
import {
  buildPositionStateReadPlan,
  isStonxLpExtension,
  RETIRED_STONX_LP_NOTE,
  unsupportedStonxLp,
  positionStateQuery,
  positionTokenIdentifiers,
} from "./position-state.js";
import { getOwnedIndexedPosition } from "./positions.js";
import { settleOrdersTransaction } from "./twamm.js";

type Fetcher = typeof fetch;

const NATIVE_TOKEN = getAddress("0x0000000000000000000000000000000000000000");
export const V3_CORE_ADDRESS = getAddress(
  "0x00000000000014aA86C5d3c41765bb24e11bd701",
);
const POOL_KEY_COMPONENTS = [
  { name: "token0", type: "address", internalType: "address" },
  { name: "token1", type: "address", internalType: "address" },
  { name: "config", type: "bytes32", internalType: "PoolConfig" },
] as const;

export const POSITIONS_DEPOSIT_ABI = [
  {
    type: "error",
    name: "DepositFailedDueToSlippage",
    inputs: [
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "minLiquidity", type: "uint128", internalType: "uint128" },
    ],
  },
  {
    type: "error",
    name: "DepositFailedDueToPriceMovement",
    inputs: [],
  },
  { type: "error", name: "DepositOverflow", inputs: [] },
  {
    type: "error",
    name: "InvalidTick",
    inputs: [{ name: "tick", type: "int32", internalType: "int32" }],
  },
  { type: "error", name: "InvalidPoolExtension", inputs: [] },
  {
    type: "function",
    name: "maybeInitializePool",
    inputs: [
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tick", type: "int32", internalType: "int32" },
    ],
    outputs: [
      { name: "initialized", type: "bool", internalType: "bool" },
      { name: "sqrtRatio", type: "uint96", internalType: "SqrtRatio" },
    ],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "deposit",
    inputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tickLower", type: "int32", internalType: "int32" },
      { name: "tickUpper", type: "int32", internalType: "int32" },
      { name: "maxAmount0", type: "uint128", internalType: "uint128" },
      { name: "maxAmount1", type: "uint128", internalType: "uint128" },
      { name: "minLiquidity", type: "uint128", internalType: "uint128" },
    ],
    outputs: [
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "amount0", type: "uint128", internalType: "uint128" },
      { name: "amount1", type: "uint128", internalType: "uint128" },
    ],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "mintAndDeposit",
    inputs: [
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tickLower", type: "int32", internalType: "int32" },
      { name: "tickUpper", type: "int32", internalType: "int32" },
      { name: "maxAmount0", type: "uint128", internalType: "uint128" },
      { name: "maxAmount1", type: "uint128", internalType: "uint128" },
      { name: "minLiquidity", type: "uint128", internalType: "uint128" },
    ],
    outputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "amount0", type: "uint128", internalType: "uint128" },
      { name: "amount1", type: "uint128", internalType: "uint128" },
    ],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "refundNativeToken",
    inputs: [],
    outputs: [],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "multicall",
    inputs: [{ name: "data", type: "bytes[]", internalType: "bytes[]" }],
    outputs: [{ name: "results", type: "bytes[]", internalType: "bytes[]" }],
    stateMutability: "payable",
  },
] as const satisfies Abi;

export const OWNER_OF_ABI = [
  {
    type: "function",
    name: "ownerOf",
    inputs: [{ name: "id", type: "uint256", internalType: "uint256" }],
    outputs: [{ name: "owner", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
] as const satisfies Abi;

const POSITIONS_V3_COLLECT_FEES_ABI = [
  {
    type: "function",
    name: "collectFees",
    inputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tickLower", type: "int32", internalType: "int32" },
      { name: "tickUpper", type: "int32", internalType: "int32" },
      { name: "recipient", type: "address", internalType: "address" },
    ],
    outputs: [
      { name: "amount0", type: "uint128", internalType: "uint128" },
      { name: "amount1", type: "uint128", internalType: "uint128" },
    ],
    stateMutability: "payable",
  },
] as const satisfies Abi;

export const POSITIONS_V2_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    inputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      {
        name: "bounds",
        type: "tuple",
        internalType: "struct Bounds",
        components: [
          { name: "lower", type: "int32", internalType: "int32" },
          { name: "upper", type: "int32", internalType: "int32" },
        ],
      },
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "recipient", type: "address", internalType: "address" },
      { name: "withFees", type: "bool", internalType: "bool" },
    ],
    outputs: POSITIONS_V3_COLLECT_FEES_ABI[0].outputs,
    stateMutability: "payable",
  },
] as const satisfies Abi;

export const POSITIONS_V3_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    inputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tickLower", type: "int32", internalType: "int32" },
      { name: "tickUpper", type: "int32", internalType: "int32" },
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "recipient", type: "address", internalType: "address" },
      { name: "withFees", type: "bool", internalType: "bool" },
    ],
    outputs: POSITIONS_V3_COLLECT_FEES_ABI[0].outputs,
    stateMutability: "payable",
  },
] as const satisfies Abi;

// Ve33Positions.withdraw(id, poolKey, tickLower, tickUpper, liquidity,
// recipient): principal only, without claiming retired STONX LP rewards.
export const VE33_POSITIONS_WITHDRAW_ABI = [
  {
    type: "function",
    name: "withdraw",
    inputs: [
      { name: "id", type: "uint256", internalType: "uint256" },
      {
        name: "poolKey",
        type: "tuple",
        internalType: "struct PoolKey",
        components: POOL_KEY_COMPONENTS,
      },
      { name: "tickLower", type: "int32", internalType: "int32" },
      { name: "tickUpper", type: "int32", internalType: "int32" },
      { name: "liquidity", type: "uint128", internalType: "uint128" },
      { name: "recipient", type: "address", internalType: "address" },
    ],
    outputs: [
      { name: "amount0", type: "uint128", internalType: "uint128" },
      { name: "amount1", type: "uint128", internalType: "uint128" },
    ],
    stateMutability: "payable",
  },
] as const satisfies Abi;

export function preparePoolInitialization(input: {
  chainId: string;
  sender: string;
  coreAddress: string;
  poolKey: { token0: string; token1: string; config: Hex };
  initialTick: number;
}) {
  const sender = normalizeAddress(input.sender);
  const coreAddress = normalizeAddress(input.coreAddress);
  if (coreAddress !== V3_CORE_ADDRESS) {
    throw new ServiceError(
      "unsupported_core",
      "First-class pool initialization preparation currently supports the v3 Core only",
    );
  }
  if (
    !Number.isInteger(input.initialTick) ||
    input.initialTick < EVM_MIN_TICK ||
    input.initialTick > EVM_MAX_TICK
  ) {
    throw new ServiceError(
      "invalid_initial_tick",
      "initial_tick must be an integer within the EVM tick range",
    );
  }

  const pool = derivePoolId(input.poolKey);
  assertLiquidityExtensionActive(input.chainId, pool.pool_key.config);
  const decodedConfig = decodePoolConfig(pool.pool_key.config);
  const positionsAddress = positionsV3Address(input.chainId);
  const expectedSqrtRatio = toSqrtRatio(input.initialTick, "evm");
  const data = encodeFunctionData({
    abi: POSITIONS_DEPOSIT_ABI,
    functionName: "maybeInitializePool",
    args: [pool.pool_key, input.initialTick],
  });
  const transaction: PreparedTransaction = {
    chain_id: input.chainId,
    to: positionsAddress,
    data,
    value: "0",
  };
  const identity = {
    action: "ekubo_initialize_pool",
    chain_id: input.chainId,
    sender,
    core_address: coreAddress,
    pool_id: pool.pool_id,
    initial_tick: input.initialTick,
    transaction: transactionIdentity(transaction),
  };

  return {
    schema_version: "1",
    action: "ekubo_initialize_pool",
    plan_id: keccak256(stringToHex(JSON.stringify(identity))),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: {
      chain_id: input.chainId,
      sender,
      core_address: coreAddress,
      pool_id: pool.pool_id,
      pool_key: pool.pool_key,
      initial_tick: input.initialTick,
    },
    pool: {
      pool_id: pool.pool_id,
      pool_id_decimal: pool.pool_id_decimal,
      pool_key: pool.pool_key,
      decoded_config: decodedConfig,
      initialization: {
        function: "maybeInitializePool",
        idempotent_if_already_initialized: true,
        expected_fixed_q128_sqrt_ratio: expectedSqrtRatio.toString(),
        expected_compact_sqrt_ratio:
          fixedSqrtRatioToFloat(expectedSqrtRatio).toString(),
        note: "If the pool is already initialized, maybeInitializePool preserves its existing price. If it is not initialized, this tick fixes its initial price.",
      },
    },
    positions_manager: {
      address: positionsAddress,
      contract: "Positions",
      resource_uri: `ekubo://contracts/evm/${input.chainId}/${positionsAddress}`,
    },
    execution_plan: executionPlan({
      chainId: input.chainId,
      sender,
      approvals: [],
      transaction,
      postExecutionTransactions: [],
    }),
    wallet_handoff: {
      instruction:
        "Pass this complete plan to the wallet for current-state simulation, presentation, authorization, and submission. Verify the initial tick because the first successful initialization fixes the pool price.",
      calldata_complete:
        "All calldata is complete. Pass the execution_plan_reference envelope unchanged as the wallet's reference argument; do not reconstruct maybeInitializePool with Cast or another encoder.",
    },
  };
}

export function assertLiquidityExtensionActive(chainId: string, config: Hex) {
  const { extension } = decodePoolConfig(config);
  if (isStonxLpExtension(chainId, extension)) {
    throw unsupportedStonxLp("pool_key.config");
  }
  if (isRetiredLiquidityExtension(chainId, extension)) {
    throw new ServiceError(
      "retired_extension",
      "pool_key.config uses retired Ethereum MEVCapture v2.1. Choose an ordinary or MEVCapture v1 pool for initialization or deposits; existing positions remain readable, collectible and withdrawable.",
    );
  }
}

type DepositPoolKey = { token0: Address; token1: Address; config: Hex };

/** What to do when simulating or executing a deposit plan fails. */
export const DEPOSIT_FAILURE_POLICY: SimulationFailurePolicy = {
  rpc_error: {
    action: "retry_same_plan",
    instruction:
      "The RPC or simulation service failed, not the plan. Retry it once the service recovers.",
  },
  execution_reverted: {
    action: "reprepare_plan",
    instruction:
      "Decode the revert. SqrtRatioLimitWrongDirection or DepositFailedDueToSlippage means the pool price left the tolerance, or moved where these amounts give less than minimum_liquidity; the batch is atomic, so nothing was deposited. Prepare again with the same tolerance; only the user can widen it. For any other revert, check balances and ownership first.",
  },
  simulation_setup_error: {
    action: "user_review",
    instruction:
      "Check the wallet, network and simulation environment before preparing again.",
  },
};

/**
 * Every step that puts bounded amounts into a range: approvals, an optional
 * pool initialization, the settling of a TWAMM pool's due orders, the price
 * checks, the deposit, the native refund and the allowance cleanup. An omitted tokenId mints.
 *
 * One step per Positions call rather than a `multicall` payload. A wallet
 * cannot police an opaque `bytes[]`, so nesting would reduce the whole
 * deposit to a single allowlisted target; separate steps are each decoded and
 * authorized. `refundNativeToken` still returns the unspent remainder because
 * the batch is atomic and the contract sweeps its own balance either way.
 */
export function positionsDepositSteps(input: {
  chainId: string;
  positionsAddress: Address;
  tokenId: bigint | undefined;
  poolKey: DepositPoolKey;
  tickLower: number;
  tickUpper: number;
  bounds: DepositBounds;
  initializeCall?: Hex | null;
}): ExecutionPlanStepInput[] {
  const { chainId, positionsAddress, poolKey, bounds } = input;
  const { amount0, amount1 } = bounds.maximum;
  const shared = [
    poolKey,
    input.tickLower,
    input.tickUpper,
    amount0,
    amount1,
    bounds.minimumLiquidity,
  ] as const;
  const depositCall =
    input.tokenId === undefined
      ? encodeFunctionData({
          abi: POSITIONS_DEPOSIT_ABI,
          functionName: "mintAndDeposit",
          args: shared,
        })
      : encodeFunctionData({
          abi: POSITIONS_DEPOSIT_ABI,
          functionName: "deposit",
          args: [input.tokenId, ...shared],
        });
  const sides = [
    { token: poolKey.token0, amount: amount0 },
    { token: poolKey.token1, amount: amount1 },
  ].filter(({ amount }) => amount > 0n);
  const nativeValue =
    sides.find(({ token }) => token === NATIVE_TOKEN)?.amount ?? 0n;
  const erc20Sides = sides.filter(({ token }) => token !== NATIVE_TOKEN);
  const approve = (kind: "approval" | "allowance_cleanup") =>
    erc20Sides.map(({ token, amount }) => ({
      kind,
      transaction: erc20Approval(
        chainId,
        token,
        positionsAddress,
        kind === "approval" ? amount : 0n,
      ).transaction,
    }));
  const call = (data: Hex, value = 0n) => ({
    kind: "execution" as const,
    transaction: {
      chain_id: chainId,
      to: positionsAddress,
      data,
      value: value.toString(),
    },
    revertDecode: errorResultDecodePlan(POSITIONS_DEPOSIT_ABI),
  });
  const refundCall = encodeFunctionData({
    abi: POSITIONS_DEPOSIT_ABI,
    functionName: "refundNativeToken",
  });
  // Positions sizes the deposit before the extension settles its due orders,
  // so any move they make would put one side over its maximum. The checks
  // settle them too, but undo it.
  const settleOrders = settleOrdersTransaction(chainId, poolKey);
  return [
    ...approve("approval"),
    ...(input.initializeCall == null ? [] : [call(input.initializeCall)]),
    ...(settleOrders === null
      ? []
      : [{ kind: "execution" as const, transaction: settleOrders }]),
    ...priceCheckTransactions({
      chainId,
      poolKey,
      checkedPrices: bounds.checkedPrices,
    }).map((transaction) => ({
      kind: "execution" as const,
      transaction,
      revertDecode: errorResultDecodePlan(PRICE_CHECK_ERRORS_ABI),
    })),
    call(depositCall, nativeValue),
    ...(nativeValue === 0n ? [] : [call(refundCall)]),
    ...approve("allowance_cleanup"),
  ];
}

/** The bounds as both deposit tools report them. */
export function depositProtection(bounds: DepositBounds) {
  const { checkedPrices } = bounds;
  return {
    minimum_liquidity: bounds.minimumLiquidity.toString(),
    price_check: checkedPrices && {
      minimum_sqrt_ratio: checkedPrices.low.toString(),
      maximum_sqrt_ratio: checkedPrices.high.toString(),
    },
    accepted_pool_price_move_bps: bounds.acceptedMoveBps,
    worst_case_loss_bps: bounds.worstCaseLossBps,
  };
}

/** What the reported bounds mean, for the kind of protection in the plan. */
export function depositProtectionNote({ checkedPrices }: DepositBounds) {
  return `${
    checkedPrices === null
      ? "No on-chain price check is known to work for this pool, so only minimum_liquidity bounds the price, and it can leave far less room on one side than slippage_bps."
      : "The plan's two quote calls revert the whole batch unless the pool price is within price_check (Q128 square roots); they move no tokens."
  } worst_case_loss_bps is the most of the deposit someone could take by moving the pool price that far and back, if the expected price is the market's, before rounding to whole base units. This caps front-running; it does not prevent it.`;
}

/** The pending ownerOf read an add_liquidity plan is checked against. */
export function positionOwnerValidation(
  chainId: string,
  positionsAddress: Address,
  sender: Address,
  tokenId: bigint | undefined,
) {
  if (tokenId === undefined) return null;
  return {
    status: "not_executed",
    expected_owner: sender,
    decode_as: "address",
    read_calls: readCallsBundle({
      chainId,
      calls: [
        functionReadCall({
          id: `ekubo-lp-owner-${tokenId}`,
          to: positionsAddress,
          data: encodeFunctionData({
            abi: OWNER_OF_ABI,
            functionName: "ownerOf",
            args: [tokenId],
          }),
          abi: OWNER_OF_ABI,
          functionName: "ownerOf",
        }),
      ],
    }),
  };
}

/** Refuses chains where the deposit's calls would go to an empty address. */
export function assertPositionsDeployed(chainId: string) {
  if (!hasPositionsV3(chainId)) {
    throw new ServiceError(
      "unsupported_chain",
      `Ekubo's v3 Positions contract is not known to be deployed on chain ${chainId}, so nothing can be deposited there`,
    );
  }
}

/**
 * The manager a deposit goes to. A chain can have two, and a position can only
 * be added to through the one that minted it.
 */
export function depositManager(input: {
  chainId: string;
  mode: "mint_new" | "add_liquidity";
  positionsAddress?: string;
}): Address {
  assertPositionsDeployed(input.chainId);
  if (input.positionsAddress === undefined) {
    return positionsV3Address(input.chainId);
  }
  if (input.mode === "mint_new") {
    throw new ServiceError(
      "invalid_mode",
      "positions_address is for add_liquidity only; mint_new selects the manager",
    );
  }
  const address = normalizeAddress(input.positionsAddress);
  if (!deployedPositionsV3(input.chainId).includes(address)) {
    throw new ServiceError(
      "unsupported_positions_manager",
      `positions_address is not a v3 Positions manager on chain ${input.chainId}, so this tool cannot add to its positions`,
    );
  }
  return address;
}

/** The pool's indexed price, refused when Core could not hold it. */
export function indexedSqrtPrice(value: unknown): bigint {
  if (typeof value !== "string" || !/^(?:[0-9]+|0x[0-9a-fA-F]+)$/.test(value)) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Indexed pool state has no exact sqrt_ratio",
    );
  }
  const sqrtPrice = BigInt(value);
  if (sqrtPrice < EVM_MIN_SQRT_RATIO || sqrtPrice > EVM_MAX_SQRT_RATIO) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Indexed pool state has a sqrt_ratio outside the EVM price range",
    );
  }
  return sqrtPrice;
}

/** Core's `stableswapActiveLiquidityTickRange`, also for full-range pools. */
function requiredBounds({
  center_tick: center,
  amplification,
}: {
  center_tick: number;
  amplification: number;
}) {
  const width = EVM_MAX_TICK >> amplification;
  return {
    lower: Math.max(EVM_MIN_TICK, center - width),
    upper: Math.min(EVM_MAX_TICK, center + width),
  };
}

/** Refuses the bounds Core would for this pool. */
export function assertPoolBounds(
  decodedConfig: ReturnType<typeof decodePoolConfig>,
  tickLower: number,
  tickUpper: number,
) {
  if (decodedConfig.pool_type !== "concentrated") {
    const { lower, upper } = requiredBounds(decodedConfig.stableswap_params);
    if (tickLower !== lower || tickUpper !== upper) {
      throw new ServiceError(
        "invalid_bounds",
        `Every position in this ${decodedConfig.pool_type} pool has tick_lower ${lower} and tick_upper ${upper}`,
      );
    }
    return;
  }
  if (
    (tickLower % decodedConfig.tick_spacing !== 0 ||
      tickUpper % decodedConfig.tick_spacing !== 0)
  ) {
    throw new ServiceError(
      "invalid_bounds",
      `Concentrated position bounds must be multiples of tick spacing ${decodedConfig.tick_spacing}`,
    );
  }
}

export async function prepareLpPositionDeposit(
  env: Env,
  input: {
    chainId: string;
    sender: string;
    coreAddress: string;
    poolId?: string;
    poolKey?: { token0: string; token1: string; config: Hex };
    poolInitialized?: boolean;
    mode: "mint_new" | "add_liquidity";
    tokenId?: string;
    positionsAddress?: string;
    tickLower: number;
    tickUpper: number;
    maxAmount0: string;
    maxAmount1: string;
    slippageBps: number;
    initialTick?: number;
  },
  fetcher: Fetcher = fetch,
) {
  const positionsAddress = depositManager(input);
  const sender = normalizeAddress(input.sender);
  const coreAddress = normalizeAddress(input.coreAddress);
  if (coreAddress !== V3_CORE_ADDRESS) {
    throw new ServiceError(
      "unsupported_core",
      "First-class LP deposit preparation currently supports the v3 Core returned by v3 pool candidates",
    );
  }
  validateBounds(input.tickLower, input.tickUpper);
  const maxAmount0 = uint128(input.maxAmount0, "max_amount0");
  const maxAmount1 = uint128(input.maxAmount1, "max_amount1");
  if (maxAmount0 === 0n && maxAmount1 === 0n) {
    throw new ServiceError(
      "invalid_amounts",
      "At least one maximum token amount must be positive",
    );
  }
  const tokenId =
    input.tokenId === undefined
      ? undefined
      : uint256(input.tokenId, "token_id");
  if (
    (input.mode === "mint_new" && tokenId !== undefined) ||
    (input.mode === "add_liquidity" && tokenId === undefined)
  ) {
    throw new ServiceError(
      "invalid_mode",
      "mint_new must omit token_id; add_liquidity must provide token_id",
    );
  }

  if (input.poolId === undefined && input.poolKey === undefined) {
    throw new ServiceError(
      "missing_pool_identity",
      "Provide pool_id for an indexed pool or an exact pool_key for a new pool",
    );
  }
  const suppliedPool =
    input.poolKey === undefined
      ? undefined
      : derivePoolId({
          token0: input.poolKey.token0,
          token1: input.poolKey.token1,
          config: input.poolKey.config,
        });
  if (suppliedPool !== undefined) {
    assertLiquidityExtensionActive(input.chainId, suppliedPool.pool_key.config);
  }
  if (
    suppliedPool !== undefined &&
    input.poolId !== undefined &&
    BigInt(suppliedPool.pool_id) !== BigInt(input.poolId)
  ) {
    throw new ServiceError(
      "pool_id_mismatch",
      "The supplied pool_key does not derive to pool_id",
      { supplied_pool_id: input.poolId, derived_pool_id: suppliedPool.pool_id },
    );
  }
  if (input.poolInitialized === false && suppliedPool === undefined) {
    throw new ServiceError(
      "pool_key_required",
      "An uninitialized pool requires its exact pool_key; it cannot be recovered from the index",
    );
  }
  const pool =
    suppliedPool !== undefined && input.poolInitialized === false
      ? {
          chain_id: input.chainId,
          core_address: coreAddress,
          pool_id: suppliedPool.pool_id,
          pool_id_decimal: suppliedPool.pool_id_decimal,
          pool_key: suppliedPool.pool_key,
          decoded_config: suppliedPool.decoded_config,
          pool_state: null,
        }
      : await getPool(
          env,
          {
            chainId: input.chainId,
            coreAddress,
            poolId:
              input.poolId ??
              (suppliedPool as NonNullable<typeof suppliedPool>).pool_id,
          },
          fetcher,
        );
  if (
    suppliedPool !== undefined &&
    (pool.pool_key.token0 !== suppliedPool.pool_key.token0 ||
      pool.pool_key.token1 !== suppliedPool.pool_key.token1 ||
      pool.pool_key.config.toLowerCase() !==
        suppliedPool.pool_key.config.toLowerCase())
  ) {
    throw new ServiceError(
      "pool_key_mismatch",
      "The indexed pool key does not match the supplied exact pool_key",
    );
  }
  assertLiquidityExtensionActive(input.chainId, pool.pool_key.config);
  const jurisdiction = quoteJurisdiction([
    { chainId: input.chainId, token: pool.pool_key.token0, side: "buy" },
    { chainId: input.chainId, token: pool.pool_key.token1, side: "buy" },
  ]);
  const isInitialized = input.poolInitialized ?? pool.pool_state !== null;
  if (!isInitialized && input.mode !== "mint_new") {
    throw new ServiceError(
      "uninitialized_pool",
      "Liquidity can only be added to an existing NFT after the pool is initialized",
    );
  }
  if (
    !isInitialized &&
    (input.initialTick === undefined ||
      !Number.isInteger(input.initialTick) ||
      input.initialTick < EVM_MIN_TICK ||
      input.initialTick > EVM_MAX_TICK)
  ) {
    throw new ServiceError(
      "initial_tick_required",
      "An uninitialized pool requires an initial_tick within the EVM tick range",
    );
  }
  const decodedConfig = decodePoolConfig(pool.pool_key.config);
  assertPoolBounds(decodedConfig, input.tickLower, input.tickUpper);

  const sqrtPrice = isInitialized
    ? indexedSqrtPrice(pool.pool_state?.sqrt_ratio)
    : toSqrtRatio(input.initialTick as number, "evm");
  const range = {
    sqrtPrice,
    sqrtPriceLower: toSqrtRatio(input.tickLower, "evm"),
    sqrtPriceUpper: toSqrtRatio(input.tickUpper, "evm"),
  };
  const supplied = { amount0: maxAmount0, amount1: maxAmount1 };
  const bounds = depositBounds({
    maximum: withoutUnusedToken(supplied, range),
    range,
    toleranceBps: input.slippageBps,
    checksPrice: canCheckPoolPrice(input.chainId, pool.pool_key.config),
  });
  if (bounds === null) {
    throw new ServiceError(
      "invalid_liquidity",
      "The supplied amounts and range do not produce positive int128 liquidity within slippage_bps of the indexed price",
    );
  }

  const poolKey = pool.pool_key;
  const initializeCall = isInitialized
    ? null
    : encodeFunctionData({
        abi: POSITIONS_DEPOSIT_ABI,
        functionName: "maybeInitializePool",
        args: [poolKey, input.initialTick as number],
      });
  const steps = positionsDepositSteps({
    chainId: input.chainId,
    positionsAddress,
    tokenId,
    poolKey,
    tickLower: input.tickLower,
    tickUpper: input.tickUpper,
    bounds,
    initializeCall,
  });
  const tokens = await getTokens(
    env,
    {
      tokens: [
        { chainId: input.chainId, address: poolKey.token0 },
        { chainId: input.chainId, address: poolKey.token1 },
      ],
    },
    fetcher,
  );
  const ownerValidation = positionOwnerValidation(
    input.chainId,
    positionsAddress,
    sender,
    tokenId,
  );
  const identity = {
    action: input.mode,
    chain_id: input.chainId,
    sender,
    pool_id: pool.pool_id,
    positions_address: positionsAddress,
    token_id: tokenId?.toString() ?? null,
    bounds: { lower: input.tickLower, upper: input.tickUpper },
    max_amount0: maxAmount0.toString(),
    max_amount1: maxAmount1.toString(),
    min_liquidity: bounds.minimumLiquidity.toString(),
    steps: steps.map(({ transaction }) => transactionIdentity(transaction)),
  };

  return {
    schema_version: "1",
    jurisdiction,
    action:
      input.mode === "mint_new"
        ? "ekubo_mint_lp_position"
        : "ekubo_add_lp_liquidity",
    plan_id: keccak256(stringToHex(JSON.stringify(identity))),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: {
      chain_id: input.chainId,
      sender,
      core_address: coreAddress,
      pool_id: pool.pool_id,
      mode: input.mode,
      token_id: tokenId?.toString() ?? null,
      bounds: { lower: input.tickLower, upper: input.tickUpper },
      max_amount0: maxAmount0.toString(),
      max_amount1: maxAmount1.toString(),
      slippage_bps: input.slippageBps,
      initial_tick: input.initialTick ?? null,
    },
    pool: {
      pool_key: poolKey,
      decoded_config: decodedConfig,
      indexed_state: pool.pool_state,
      initialized_before_plan: isInitialized,
      initialization:
        initializeCall === null
          ? null
          : {
              initial_tick: input.initialTick,
              expected_fixed_q128_sqrt_ratio: sqrtPrice.toString(),
              expected_compact_sqrt_ratio:
                fixedSqrtRatioToFloat(sqrtPrice).toString(),
            },
      indexed_state_cache_max_age_seconds: 180,
    },
    tokens,
    positions_manager: {
      address: positionsAddress,
      contract: "Positions",
      resource_uri: `ekubo://contracts/evm/${input.chainId}/${positionsAddress}`,
    },
    liquidity_protection: {
      expected_liquidity_at_indexed_price: bounds.expectedLiquidity.toString(),
      slippage_bps: input.slippageBps,
      maximum_amount0: bounds.maximum.amount0.toString(),
      maximum_amount1: bounds.maximum.amount1.toString(),
      ...depositProtection(bounds),
      note: `${depositProtectionNote(bounds)} maximum_amount0 and maximum_amount1 are the most this plan can take; whatever of max_amount0 and max_amount1 the range cannot use may be left out. Wallet simulation against current chain state is mandatory because the indexed price snapshot may be up to 180 seconds old.`,
    },
    onchain_validation: {
      owner: ownerValidation,
      exact_transaction_simulation_required: true,
    },
    execution_plan: executionPlanFromSteps({
      chainId: input.chainId,
      sender,
      steps,
      atomicBatchRequired: steps.length > 1,
      simulationFailurePolicy: DEPOSIT_FAILURE_POLICY,
    }),
    wallet_handoff: {
      instruction:
        "Pass the complete plan to the wallet's simulation and authorization flow. Do not ask for separate agent-level confirmation; the wallet presents the simulated result and collects authorization or signature.",
      calldata_complete:
        "All calldata is complete. Pass the execution_plan_reference envelope unchanged as the wallet's reference argument; do not reconstruct it with Cast or another encoder.",
    },
  };
}

export async function prepareLpPositionEarningsClaim(
  env: Env,
  input: {
    chainId: string;
    sender: string;
    positionsAddress: string;
    tokenId: string;
    recipient?: string;
  },
  fetcher: Fetcher = fetch,
) {
  const sender = normalizeAddress(input.sender);
  const recipient = normalizeAddress(input.recipient ?? input.sender);
  const owned = await getOwnedIndexedPosition(
    env,
    {
      owner: sender,
      chainId: input.chainId,
      positionsAddress: input.positionsAddress,
      tokenId: input.tokenId,
    },
    fetcher,
  );
  const currentStateQuery = buildPositionStateReadPlan(
    owned.indexedPosition,
    owned.owner,
  );
  if (!currentStateQuery.available) {
    throw new ServiceError(
      currentStateQuery.reason,
      "First-class earnings claims require a supported EVM Positions manager",
      currentStateQuery,
    );
  }
  const { manager_version: managerVersion, pool_key: poolKey } =
    currentStateQuery;
  const bounds = currentStateQuery.bounds;
  const tokenId = owned.tokenId;
  const action = "collect_fees";
  let implementationFunction: "collectFees" | "withdraw";
  let transactionData: Hex;

  if (managerVersion === "positions_v2") {
    implementationFunction = "withdraw";
    transactionData = encodeFunctionData({
      abi: POSITIONS_V2_WITHDRAW_ABI,
      functionName: "withdraw",
      args: [tokenId, poolKey, bounds, 0n, recipient, true],
    });
  } else {
    implementationFunction = "collectFees";
    transactionData = encodeFunctionData({
      abi: POSITIONS_V3_COLLECT_FEES_ABI,
      functionName: "collectFees",
      args: [tokenId, poolKey, bounds.lower, bounds.upper, recipient],
    });
  }

  const transaction: PreparedTransaction = {
    chain_id: owned.chainId,
    to: owned.positionsAddress,
    data: transactionData,
    value: "0",
  };
  const tokenIdentifiers = positionTokenIdentifiers(owned.indexedPosition);
  const tokens = await getTokens(env, { tokens: tokenIdentifiers }, fetcher);
  const identity = {
    action,
    chain_id: owned.chainId,
    sender,
    recipient,
    positions_address: owned.positionsAddress,
    token_id: tokenId.toString(),
    pool_key: poolKey,
    bounds,
    transaction: transactionIdentity(transaction),
  };

  return {
    schema_version: "1",
    action: "ekubo_collect_lp_position_fees",
    plan_id: keccak256(stringToHex(JSON.stringify(identity))),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: {
      chain_id: owned.chainId,
      sender,
      recipient,
      positions_address: owned.positionsAddress,
      token_id: tokenId.toString(),
    },
    claim: {
      kind: action,
      implementation_function: implementationFunction,
      removes_liquidity: false,
      burns_or_transfers_nft: false,
      pool_key: poolKey,
      bounds,
    },
    tokens,
    execution_plan: executionPlan({
      chainId: owned.chainId,
      sender,
      transaction,
    }),
    onchain_validation: {
      status: "not_executed",
      current_state_query: positionStateQuery(currentStateQuery),
      claimable_result_fields: ["fees0", "fees1"],
      instruction:
        "Pass current_state_query.read_calls_reference unchanged as wallet_batch_eth_call's reference argument. Require every inner call to succeed, compare decoded owner with expected_owner locally, retain the raw result, and pass the decoded claimable amount with the plan to the wallet. Then have the wallet simulate the exact execution transaction immediately before authorization and submission.",
    },
    reward_token: null,
    wallet_handoff: {
      instruction:
        "Pass the current decoded fees and the complete plan to the wallet's simulation and authorization flow. Do not ask for separate agent-level confirmation.",
      calldata_complete:
        "All calldata is complete. Pass the execution_plan_reference envelope unchanged as the wallet's reference argument; do not reconstruct it with Cast or another encoder.",
    },
  };
}

interface SingleLpPositionWithdrawInput {
  chainId: string;
  sender: string;
  positionsAddress: string;
  tokenId: string;
  liquidity: string;
  recipient?: string;
}

interface BatchLpPositionWithdrawInput {
  chainId: string;
  sender: string;
  withdrawals: Array<Omit<SingleLpPositionWithdrawInput, "chainId" | "sender">>;
}

export async function prepareLpPositionWithdraw(
  env: Env,
  input: BatchLpPositionWithdrawInput,
  fetcher: Fetcher = fetch,
) {
  if (input.withdrawals.length === 0 || input.withdrawals.length > 100) {
    throw new ServiceError(
      "invalid_withdrawals",
      "Provide between 1 and 100 LP position withdrawals",
    );
  }

  const sender = normalizeAddress(input.sender);
  const positionIds = new Set<string>();
  for (const withdrawal of input.withdrawals) {
    const positionsAddress = normalizeAddress(withdrawal.positionsAddress);
    const id = `${positionsAddress}:${unsigned(withdrawal.tokenId, "token_id")}`;
    if (positionIds.has(id)) {
      throw new ServiceError(
        "duplicate_withdrawal",
        "A many-at-a-time withdrawal request may include each position only once",
        { positions_address: withdrawal.positionsAddress, token_id: withdrawal.tokenId },
      );
    }
    positionIds.add(id);
  }

  const prepared = await Promise.all(
    input.withdrawals.map((withdrawal) =>
      prepareSingleLpPositionWithdraw(
        env,
        { chainId: input.chainId, sender, ...withdrawal },
        fetcher,
      ),
    ),
  );
  const transactions = prepared.flatMap((withdrawal) =>
    withdrawal.execution_plan.ordered_steps.map(({ transaction }) => ({
      chain_id: transaction.chain_id,
      to: transaction.to,
      data: transaction.data,
      value: transaction.value,
    })),
  );
  const identity = {
    action: "withdraw_liquidity_batch",
    chain_id: input.chainId,
    sender,
    withdrawals: prepared.map((withdrawal) => withdrawal.plan_id),
    transactions: transactions.map(transactionIdentity),
  };

  return {
    schema_version: "1",
    action: "ekubo_withdraw_lp_positions",
    plan_id: keccak256(stringToHex(JSON.stringify(identity))),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: {
      chain_id: input.chainId,
      sender,
      withdrawals: prepared.map((withdrawal) => withdrawal.request),
    },
    withdrawals: prepared.map((withdrawal, index) => ({
      order: index + 1,
      plan_id: withdrawal.plan_id,
      request: withdrawal.request,
      withdrawal: withdrawal.withdrawal,
      output_protection: withdrawal.output_protection,
      position: withdrawal.position,
      tokens: withdrawal.tokens,
      onchain_validation: withdrawal.onchain_validation,
    })),
    execution_plan: executionPlanFromSteps({
      chainId: input.chainId,
      sender,
      steps: transactions.map((transaction) => ({
        kind: "execution" as const,
        transaction,
      })),
      atomicBatchRequired: transactions.length > 1,
      simulationFailurePolicy: withdrawalSimulationFailurePolicy(),
    }),
    onchain_validation: {
      status: "not_executed",
      current_state_queries: prepared.map((withdrawal, index) => ({
        order: index + 1,
        plan_id: withdrawal.plan_id,
        ...withdrawal.onchain_validation,
      })),
      instruction:
        "Execute every current_state_query at pending and require every individual ownership, liquidity, and earnings check to pass. Then have the wallet simulate the exact complete plan as one batch immediately before authorization and submission; discard the whole plan if any value changed.",
    },
    wallet_handoff: {
      instruction:
        "Pass every validated withdrawal and the complete multi-call plan's execution_plan_reference to the wallet. The calls may target unrelated positions or managers; the wallet is allowed to batch them into one transaction. Do not ask for separate agent-level confirmation.",
      calldata_complete:
        "All calldata and the complete ordered transaction list are supplied. Pass the execution_plan_reference envelope unchanged as the wallet's reference argument; do not reconstruct, omit, or add calls.",
    },
  };
}

async function prepareSingleLpPositionWithdraw(
  env: Env,
  input: SingleLpPositionWithdrawInput,
  fetcher: Fetcher = fetch,
) {
  const sender = normalizeAddress(input.sender);
  const recipient = normalizeAddress(input.recipient ?? input.sender);
  const liquidity = uint128(input.liquidity, "liquidity");
  if (liquidity === 0n) {
    throw new ServiceError(
      "invalid_liquidity",
      "Withdrawal liquidity must be positive; use prepare_lp_position_earnings_claim for fee collection",
    );
  }
  const owned = await getOwnedIndexedPosition(
    env,
    {
      owner: sender,
      chainId: input.chainId,
      positionsAddress: input.positionsAddress,
      tokenId: input.tokenId,
    },
    fetcher,
    { allowRetiredStonxLp: true },
  );
  const currentStateQuery = buildPositionStateReadPlan(
    owned.indexedPosition,
    owned.owner,
  );
  if (!currentStateQuery.available) {
    throw new ServiceError(
      currentStateQuery.reason,
      "First-class LP withdrawal requires a supported EVM Positions manager",
      currentStateQuery,
    );
  }

  const { manager_version: managerVersion, pool_key: poolKey } =
    currentStateQuery;
  const bounds = currentStateQuery.bounds;
  const tokenId = owned.tokenId;
  const implementationFunction = "withdraw";
  let transactionData: Hex;

  if (managerVersion === "positions_v2") {
    transactionData = encodeFunctionData({
      abi: POSITIONS_V2_WITHDRAW_ABI,
      functionName: "withdraw",
      args: [tokenId, poolKey, bounds, liquidity, recipient, true],
    });
  } else if (managerVersion === "ve33_positions_v3") {
    transactionData = encodeFunctionData({
      abi: VE33_POSITIONS_WITHDRAW_ABI,
      functionName: "withdraw",
      args: [
        tokenId,
        poolKey,
        bounds.lower,
        bounds.upper,
        liquidity,
        recipient,
      ],
    });
  } else {
    transactionData = encodeFunctionData({
      abi: POSITIONS_V3_WITHDRAW_ABI,
      functionName: "withdraw",
      args: [
        tokenId,
        poolKey,
        bounds.lower,
        bounds.upper,
        liquidity,
        recipient,
        true,
      ],
    });
  }
  const retiredStonxLp = managerVersion === "ve33_positions_v3";

  const transaction: PreparedTransaction = {
    chain_id: owned.chainId,
    to: owned.positionsAddress,
    data: transactionData,
    value: "0",
  };
  const indexedLiquidity = exactIndexedLiquidity(
    owned.indexedPosition.liquidity,
  );
  const tokenIdentifiers = positionTokenIdentifiers(owned.indexedPosition);
  const tokens = await getTokens(env, { tokens: tokenIdentifiers }, fetcher);
  const identity = {
    action: "withdraw_liquidity",
    chain_id: owned.chainId,
    sender,
    recipient,
    positions_address: owned.positionsAddress,
    token_id: tokenId.toString(),
    pool_key: poolKey,
    bounds,
    liquidity: liquidity.toString(),
    transaction: transactionIdentity(transaction),
  };

  return {
    schema_version: "1",
    action: "ekubo_withdraw_lp_position",
    plan_id: keccak256(stringToHex(JSON.stringify(identity))),
    execution_plan_ready: true,
    agent_confirmation_required: false,
    wallet_validation_required: true,
    request: {
      chain_id: owned.chainId,
      sender,
      recipient,
      positions_address: owned.positionsAddress,
      token_id: tokenId.toString(),
      liquidity: liquidity.toString(),
    },
    withdrawal: {
      implementation_function: implementationFunction,
      requested_liquidity: liquidity.toString(),
      indexed_liquidity: indexedLiquidity?.toString() ?? null,
      requested_share_bps_of_indexed_liquidity:
        indexedLiquidity === null || indexedLiquidity === 0n
          ? null
          : ((liquidity * 10_000n) / indexedLiquidity).toString(),
      full_withdrawal_by_indexed_snapshot:
        indexedLiquidity === null ? null : liquidity === indexedLiquidity,
      collects_fees: !retiredStonxLp,
      claims_ve33_rewards: false,
      ...(retiredStonxLp ? { retired_stonx_lp: RETIRED_STONX_LP_NOTE } : {}),
      burns_or_transfers_nft: false,
      note: "The indexed liquidity comparison is informational. The pending current-state query and exact wallet simulation are authoritative.",
    },
    output_protection: {
      contract_minimum_amounts_supported: false,
      principal_estimate:
        retiredStonxLp
          ? "After decoding the pending current-state query, multiply principal0 and principal1 by requested_liquidity / decoded current liquidity. Ve33 pools charge no swap fees, and STONX LP rewards are not claimed."
          : "After decoding the pending current-state query, multiply principal0 and principal1 by requested_liquidity / decoded current liquidity. Standard fees0/fees1 are collected in full by this withdrawal.",
      requirement:
        "Because the manager withdrawal methods have no minimum-token-output arguments, pass the pending estimate to the wallet and simulate the exact transaction immediately before wallet authorization and submission.",
    },
    position: {
      pool_key: poolKey,
      bounds,
      manager_version: managerVersion,
    },
    tokens,
    execution_plan: executionPlan({
      chainId: owned.chainId,
      sender,
      transaction,
      simulationFailurePolicy: withdrawalSimulationFailurePolicy(),
    }),
    onchain_validation: {
      status: "not_executed",
      current_state_query: positionStateQuery(currentStateQuery),
      required_current_liquidity_at_least: liquidity.toString(),
      instruction:
        "Pass current_state_query.read_calls_reference unchanged as wallet_batch_eth_call's reference argument. Require every inner call to succeed, compare decoded owner with expected_owner locally, and require decoded liquidity at least requested_liquidity. Retain the raw result, pass current principal plus fees to the wallet with the plan, simulate the exact withdrawal immediately before authorization and submission, and discard the plan if any value changed.",
    },
    wallet_handoff: {
      instruction:
        "Pass requested liquidity, its share of current liquidity, expected principal and earnings, recipient, manager, exact call, plan_id, and the complete plan to the wallet. Do not ask for separate agent-level confirmation.",
      calldata_complete:
        "All calldata and the complete transaction list are supplied. Pass the execution_plan_reference envelope unchanged as the wallet's reference argument; do not reconstruct or add calls with Cast or another encoder.",
    },
  };
}

function withdrawalSimulationFailurePolicy() {
  return {
    rpc_error: {
      action: "retry_same_plan" as const,
      instruction:
        "Retry the same withdrawal plan after a transient RPC or local simulation infrastructure failure, but only if its pending validation is still current.",
    },
    execution_reverted: {
      action: "reprepare_plan" as const,
      instruction:
        "The withdrawal reverted against current ownership, liquidity, earnings, or recipient state. Do not retry these bytes; rerun pending validation and prepare a fresh withdrawal plan.",
    },
    simulation_setup_error: {
      action: "user_review" as const,
      instruction:
        "Check the wallet, chain, RPC, and delegation configuration before preparing or submitting another withdrawal.",
    },
  };
}

export function erc20Approval(
  chainId: string,
  token: Address,
  spender: Address,
  amount: bigint,
) {
  return {
    token,
    amount,
    transaction: {
      chain_id: chainId,
      to: token,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: "approve",
        args: [spender, amount],
      }),
      value: "0",
    } satisfies PreparedTransaction,
  };
}

export function normalizeAddress(value: string): Address {
  try {
    return getAddress(numberToHex(BigInt(value), { size: 20 }));
  } catch {
    throw new ServiceError(
      "invalid_address",
      `address must fit in 20 bytes: ${value}`,
    );
  }
}

export function unsigned(value: string | number, label: string) {
  if (
    (typeof value === "string" &&
      !/^(?:(?:0|[1-9][0-9]*)|0x[0-9a-fA-F]+)$/.test(value)) ||
    (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0))
  ) {
    throw new ServiceError(
      "invalid_input",
      `${label} must be an unsigned decimal or hexadecimal integer`,
    );
  }
  return BigInt(value);
}

export function uint128(value: string, label: string) {
  const parsed = unsigned(value, label);
  if (parsed > MAX_U128) {
    throw new ServiceError("invalid_input", `${label} exceeds uint128`);
  }
  return parsed;
}

export function validateBounds(lower: number, upper: number) {
  if (
    !Number.isInteger(lower) ||
    !Number.isInteger(upper) ||
    lower < EVM_MIN_TICK ||
    upper > EVM_MAX_TICK ||
    lower >= upper
  ) {
    throw new ServiceError(
      "invalid_bounds",
      `Bounds must be ordered integer ticks within ${EVM_MIN_TICK}..${EVM_MAX_TICK}`,
    );
  }
}

function exactIndexedLiquidity(value: unknown): bigint | null {
  if (
    typeof value !== "string" ||
    !/^(?:(?:0|[1-9][0-9]*)|0x[0-9a-fA-F]+)$/.test(value)
  ) {
    return null;
  }
  const parsed = BigInt(value);
  return parsed <= MAX_U128 ? parsed : null;
}

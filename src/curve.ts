import {
  encodeFunctionData,
  getAddress,
  parseAbi,
  zeroAddress,
  type Abi,
  type Address,
} from "viem";
import { z } from "zod";
import { functionResultDecodePlan, readCallsBundle, type ReadCall } from "./abi-decode.js";
import { ServiceError } from "./core.js";
import { decodeWalletResults, requireChecks, walletResultsInput, type PoolCheck, type WalletResults } from "./curve-results.js";
import { loadCurveMerkl, merklSourceSummary, poolMerkl, totalAprPct, type CurveMerklFeed } from "./curve-incentives.js";
import { curvePolicyRules, policyCapsInput, requireCapsFit } from "./curve-policy.js";

export const CURVE_CHAIN_ID = "1";
export const CURVE_API_BASE_URL = "https://api.curve.finance/v1";
const CURVE_API_TIMEOUT_MS = 20_000;
/** LiquidityGaugeV6 holds at most eight extra reward tokens (MAX_REWARDS). */
export const MAX_GAUGE_REWARDS = 8;
/**
 * twocrypto-ng pools report version(); Curve's API labels every one of them
 * twocrypto-optimized. These are the builds whose three-argument entry points
 * and withdrawal maths were checked against mainnet on 2026-12-04. v2.1.1 was
 * not simulated, so it is refused until it is.
 */
export const TWOCRYPTO_NG_VERSIONS = ["v2.0.0", "v2.1.0", "v2.1.0d", "v3.0.0"] as const;
export const LP_DECIMALS = 18;

/**
 * Fixed Ethereum addresses, checked on chain on 2026-12-04 rather than copied
 * from @curvefi/api: the AddressProvider (ids 12 and 13) names both factories,
 * Minter.token() is CRV and Minter.controller() is the GaugeController, and the
 * stable-ng factory's pool_implementations(0) is the plain implementation that
 * Curve's API labels `plainstableng`.
 *
 * deposit_and_stake_zap is Curve's CurveDeposit&StakeZap (Vyper 0.3.9), the
 * address curve-js uses on Ethereum. Its Sourcify-verified source matches
 * curvefi/deposit-and-stake-zap DepositAndStakeZap.vy. It pulls the coins,
 * adds liquidity, and stakes its whole LP balance for the caller with
 * gauge.deposit(amount, caller); it keeps nothing between transactions.
 * Checked on a mainnet fork on 2026-12-04 (block 26559532) against the
 * PYUSD/crvUSD stable-ng pool and a twocrypto-ng v2.1.0d pool: 0 LP left
 * unstaked in the wallet or the zap.
 */
export const CURVE_DEPLOYMENT = {
  chain_id: CURVE_CHAIN_ID,
  network: "Ethereum",
  crv: getAddress("0xD533a949740bb3306d119CC777fa900bA034cd52"),
  minter: getAddress("0xd061D61a4d941c39E5453435B6345Dc261C2fcE0"),
  gauge_controller: getAddress("0x2F50D538606Fa9EDD2B11E2446BEb18C9D5846bB"),
  address_provider: getAddress("0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98"),
  deposit_and_stake_zap: getAddress("0x56C526b0159a258887e0d79ec3a80dfb940d0cD7"),
  stable_ng: {
    factory: getAddress("0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf"),
    plain_implementation: getAddress("0xDCc91f930b42619377C200BA05b7513f2958b202"),
    gauge_implementation: getAddress("0x9a09ea6277483c54447A85D49431886218803c09"),
  },
  twocrypto_ng: {
    factory: getAddress("0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F"),
    gauge_implementation: getAddress("0x9a09ea6277483c54447A85D49431886218803c09"),
  },
} as const;

export const CURVE_STABLE_NG_FACTORY_ABI = parseAbi([
  "function get_implementation_address(address _pool) view returns (address)",
  "function is_meta(address _pool) view returns (bool)",
  "function get_coins(address _pool) view returns (address[])",
  "function get_balances(address _pool) view returns (uint256[])",
  "function get_gauge(address _pool) view returns (address)",
]);

export const CURVE_TWOCRYPTO_NG_FACTORY_ABI = parseAbi([
  "function get_coins(address _pool) view returns (address[2])",
  "function get_balances(address _pool) view returns (uint256[2])",
  "function get_gauge(address _pool) view returns (address)",
]);

export const CURVE_POOL_ABI = parseAbi([
  "function fee() view returns (uint256)",
  "function A() view returns (uint256)",
  "function factory() view returns (address)",
  "function version() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address _owner) view returns (uint256)",
]);

export const CURVE_GAUGE_ABI = parseAbi([
  "function lp_token() view returns (address)",
  "function is_killed() view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address _owner) view returns (uint256)",
  // Not a view: it checkpoints the gauge first. eth_call returns the fresh value.
  "function claimable_tokens(address addr) returns (uint256)",
  "function claimable_reward(address _user,address _reward_token) view returns (uint256)",
  "function reward_count() view returns (uint256)",
  "function reward_tokens(uint256 _index) view returns (address)",
]);

export type CurvePoolType = "stable_ng" | "twocrypto_ng";

const SUPPORTED_TYPES = [
  "stable_ng (Curve API implementation plainstableng)",
  "twocrypto_ng (Curve API registry factory-twocrypto, implementation twocrypto-optimized)",
];

export const addressInput = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte hex address")
  .transform((value) => getAddress(value.toLowerCase()));
export const chainInput = z
  .enum([CURVE_CHAIN_ID], { error: 'must be "1": Curve is read on Ethereum mainnet only' })
  .default(CURVE_CHAIN_ID)
  .describe("Ethereum mainnet (1), the only Curve chain supported");

export const getCurveDeploymentSchema = z.object({});
export const getCurvePoolsSchema = z.object({
  chain_id: chainInput,
  token: addressInput.optional().describe("Only pools holding this coin"),
  pool: addressInput.optional().describe("Only this pool (address or LP token)"),
  supported_only: z
    .boolean()
    .default(false)
    .describe("Only stable-ng and twocrypto-ng pools, which get_curve_pool and get_curve_position accept"),
  sort_by: z
    .enum(["tvl", "total_apr"])
    .default("tvl")
    .describe("tvl, or total_apr: fee + unboosted CRV + gauge reward APYs + Merkl APR"),
  min_total_apr_pct: z.number().min(0).optional().describe("Only pools whose total_apr_pct is at least this percent"),
  limit: z.number().int().min(1).max(50).default(20).describe("Page size"),
  offset: z.number().int().min(0).default(0).describe("Pass page.next_offset for the next page"),
});
const curvePoolArgs = z.object({
  chain_id: chainInput,
  pool: addressInput.describe("Pool address from get_curve_pools"),
});
export const getCurvePoolSchema = curvePoolArgs.extend({
  results: walletResultsInput
    .optional()
    .describe("Omit first; then the wallet_batch_eth_call results array, unchanged and undecoded"),
  policy_caps: policyCapsInput,
});
// Position reads carry the owner's balances, so their results are never sent here.
export const getCurvePositionSchema = curvePoolArgs.extend({
  owner: addressInput.describe("Wallet whose LP, gauge stake and rewards are read"),
  reward_tokens: z
    .array(addressInput)
    .max(MAX_GAUGE_REWARDS)
    .optional()
    .describe("Extra gauge reward tokens to read claimable amounts for; defaults to those Curve's API lists"),
});

// ---------------------------------------------------------------------------
// Curve API

const apiAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
// A pool with a malformed coin address is dropped like a malformed pool.
const apiCoinSchema = z.looseObject({
  address: apiAddress,
  symbol: z.string().nullish(),
  decimals: z.union([z.string(), z.number()]).nullish(),
  poolBalance: z.string().nullish(),
  usdPrice: z.number().nullish(),
});
// A malformed reward entry is dropped on its own; the pool stays listed.
const apiRewardSchema = z
  .looseObject({
    tokenAddress: apiAddress,
    symbol: z.string().nullish(),
    decimals: z.union([z.string(), z.number()]).nullish(),
    apy: z.number().nullish(),
  })
  .nullable()
  .catch(null);
const apiPoolSchema = z.looseObject({
  address: apiAddress,
  name: z.string().nullish(),
  symbol: z.string().nullish(),
  registryId: z.string().nullish(),
  implementation: z.string().nullish(),
  implementationAddress: z.string().nullish(),
  lpTokenAddress: z.string().nullish(),
  gaugeAddress: z.string().nullish(),
  coins: z.array(apiCoinSchema),
  usdTotal: z.number().nullish(),
  gaugeCrvApy: z.array(z.number().nullable()).nullish(),
  gaugeRewards: z.array(apiRewardSchema).nullish(),
  isMetaPool: z.boolean().nullish(),
  isBroken: z.boolean().nullish(),
});
export type ApiPool = z.infer<typeof apiPoolSchema>;
const apiPoolsResponseSchema = z.looseObject({
  data: z.looseObject({ poolData: z.array(z.unknown()) }),
});
const apiBaseApysResponseSchema = z.looseObject({
  data: z.looseObject({
    baseApys: z.array(
      z.looseObject({
        address: z.string(),
        latestDailyApyPcent: z.number().nullish(),
        latestWeeklyApyPcent: z.number().nullish(),
      }),
    ),
  }),
});
type BaseApy = { daily: number | null; weekly: number | null };

export type Fetcher = typeof fetch;

async function curveApiJson(path: string, fetcher: Fetcher): Promise<unknown> {
  const url = `${CURVE_API_BASE_URL}${path}`;
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(CURVE_API_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new ServiceError(
      "upstream_error",
      `Curve's API returned HTTP ${response.status} for ${url}. Nothing was read or prepared; retry shortly.`,
      { status: response.status, url, retryable: response.status === 429 || response.status >= 500 },
    );
  }
  try {
    return await response.json();
  } catch {
    throw invalidApiResponse(url);
  }
}

function invalidApiResponse(url: string) {
  return new ServiceError(
    "invalid_upstream_response",
    `Curve's API returned an unexpected body for ${url}. Nothing was read or prepared; retry once, then report it.`,
    { url, retryable: true },
  );
}

async function fetchCurvePools(listing: "big" | "all", fetcher: Fetcher): Promise<ApiPool[]> {
  const path = `/getPools/${listing}/ethereum`;
  const parsed = apiPoolsResponseSchema.safeParse(await curveApiJson(path, fetcher));
  if (!parsed.success) throw invalidApiResponse(`${CURVE_API_BASE_URL}${path}`);
  // One malformed entry must not hide every other pool, so entries are
  // validated one by one and dropped rather than failing the listing.
  return parsed.data.data.poolData.flatMap((entry) => {
    const pool = apiPoolSchema.safeParse(entry);
    return pool.success ? [pool.data] : [];
  });
}

async function fetchBaseApys(fetcher: Fetcher): Promise<Map<string, BaseApy>> {
  const path = "/getBaseApys/ethereum";
  const parsed = apiBaseApysResponseSchema.safeParse(await curveApiJson(path, fetcher));
  if (!parsed.success) throw invalidApiResponse(`${CURVE_API_BASE_URL}${path}`);
  return new Map(
    parsed.data.data.baseApys.map((entry) => [
      entry.address.toLowerCase(),
      { daily: entry.latestDailyApyPcent ?? null, weekly: entry.latestWeeklyApyPcent ?? null },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Pool classification

/**
 * Only two implementations are supported, and each is recognised by Curve's
 * own label plus the factory that deployed it. Everything else — legacy
 * pools, metapools, tricrypto, older stable-ng builds — is refused by name
 * rather than read with a guessed ABI.
 */
export function curvePoolType(pool: ApiPool): CurvePoolType | null {
  if (
    pool.registryId === "factory-stable-ng" &&
    pool.implementation === "plainstableng" &&
    sameAddress(pool.implementationAddress, CURVE_DEPLOYMENT.stable_ng.plain_implementation)
  ) {
    return "stable_ng";
  }
  if (pool.registryId === "factory-twocrypto" && pool.implementation === "twocrypto-optimized") {
    return "twocrypto_ng";
  }
  return null;
}

function implementationLabel(pool: ApiPool): string {
  const label = pool.implementation || pool.registryId || "unknown";
  return pool.implementation && pool.registryId ? `${pool.registryId}/${label}` : label;
}

function requireSupported(pool: ApiPool): CurvePoolType {
  const type = curvePoolType(pool);
  if (type !== null) return type;
  const label = implementationLabel(pool);
  throw new ServiceError(
    "unsupported_curve_pool_type",
    `Pool ${getAddress(pool.address)} is a Curve ${label} pool. Only stable-ng (plainstableng) and twocrypto-ng pools are supported, so this pool is not read. Pick another pool with get_curve_pools supported_only:true.`,
    {
      pool: getAddress(pool.address),
      implementation: pool.implementation || null,
      implementation_address: optionalAddress(pool.implementationAddress),
      registry_id: pool.registryId ?? null,
      supported_types: SUPPORTED_TYPES,
    },
  );
}

function sameAddress(a: string | null | undefined, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

function optionalAddress(value: string | null | undefined): Address | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  const address = getAddress(value.toLowerCase());
  return address === zeroAddress ? null : address;
}

function decimals(value: string | number | null | undefined): number | null {
  const parsed = Number(value);
  return value === null || value === undefined || !Number.isInteger(parsed) ? null : parsed;
}

function factoryFor(type: CurvePoolType): Address {
  return type === "stable_ng"
    ? CURVE_DEPLOYMENT.stable_ng.factory
    : CURVE_DEPLOYMENT.twocrypto_ng.factory;
}

function poolSummary(pool: ApiPool, baseApys: Map<string, BaseApy>) {
  const address = getAddress(pool.address);
  const type = curvePoolType(pool);
  return {
    pool: address,
    name: pool.name ?? null,
    symbol: pool.symbol ?? null,
    pool_type: type,
    supported: type !== null,
    implementation: implementationLabel(pool),
    factory: type === null ? null : factoryFor(type),
    lp_token: optionalAddress(pool.lpTokenAddress) ?? address,
    gauge: optionalAddress(pool.gaugeAddress),
    coins: pool.coins.map(coinSummary),
    tvl_usd: pool.usdTotal ?? null,
    apy_pct: apySummary(pool, baseApys.get(address.toLowerCase())),
    is_meta_pool: pool.isMetaPool ?? null,
    is_broken: pool.isBroken ?? false,
  };
}

function coinSummary(coin: ApiPool["coins"][number]) {
  return {
    token: getAddress(coin.address.toLowerCase()),
    symbol: coin.symbol ?? null,
    decimals: decimals(coin.decimals),
    balance: coin.poolBalance ?? null,
    usd_price: coin.usdPrice ?? null,
  };
}

function apySummary(pool: ApiPool, base: BaseApy | undefined) {
  return {
    base_daily: base?.daily ?? null,
    base_weekly: base?.weekly ?? null,
    crv_min: pool.gaugeCrvApy?.[0] ?? null,
    crv_max: pool.gaugeCrvApy?.[1] ?? null,
    rewards: rewardTokens(pool).map((reward) => ({
      token: reward.token,
      symbol: reward.symbol,
      apy: reward.apy,
    })),
  };
}

export function rewardTokens(pool: ApiPool) {
  const seen = new Set<string>();
  return (pool.gaugeRewards ?? []).flatMap((reward) => {
    const token = reward === null ? null : optionalAddress(reward.tokenAddress);
    if (reward === null || token === null || seen.has(token)) return [];
    seen.add(token);
    return [{ token, symbol: reward.symbol ?? null, decimals: decimals(reward.decimals), apy: reward.apy ?? null }];
  });
}

/** Search filter only: a pool or its LP token. Single-pool tools match the pool address alone. */
function matchesPool(pool: ApiPool, address: Address): boolean {
  return sameAddress(pool.address, address) || sameAddress(pool.lpTokenAddress, address);
}

function matchesFilters(
  pool: ApiPool,
  input: { token?: Address; pool?: Address; supported_only: boolean },
): boolean {
  if (input.pool !== undefined && !matchesPool(pool, input.pool)) return false;
  if (input.token !== undefined && !pool.coins.some((coin) => sameAddress(coin.address, input.token!))) {
    return false;
  }
  return !input.supported_only || curvePoolType(pool) !== null;
}

function apiSource(listing: "big" | "all") {
  return {
    pools: `${CURVE_API_BASE_URL}/getPools/${listing}/ethereum`,
    base_apys: `${CURVE_API_BASE_URL}/getBaseApys/ethereum`,
    fetched_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Tools

export function getCurveDeployment() {
  return {
    protocol: "curve",
    network_access: "none" as const,
    source: {
      documentation: "https://docs.curve.finance",
      api: CURVE_API_BASE_URL,
      reference_sdk: "https://github.com/curvefi/curve-js (reference only, not a dependency)",
      verified_on: "2026-12-04",
    },
    agent_market_data_discovery: {
      pools: "get_curve_pools reads Curve's public API (getPools/big, pools above $10k TVL) for coins, balances, TVL, gauge and APYs",
      pool: "get_curve_pool returns API data plus a wallet read bundle that confirms the pool on chain",
      position: "get_curve_position returns a wallet read bundle for an owner's LP, gauge stake and claimable rewards",
    },
    deployment: CURVE_DEPLOYMENT,
    properties: {
      lp_token_is_pool: "stable-ng and twocrypto-ng pools are their own 18-decimal LP token",
      fee_scale: "fee() is scaled by 1e10: 1000000 is 0.01%",
      crv_emissions:
        "Staked LP earns CRV through the gauge, minted with Minter.mint(gauge). Extra gauge rewards, which may include CRV deposited by a third party, are claimed from the gauge itself",
      boost: "crv_min is the unboosted CRV APY and crv_max the APY at the full 2.5x veCRV boost",
    },
    limitations: {
      chains: "Ethereum mainnet only",
      pool_types: "Only stable-ng (plainstableng) and twocrypto-ng pools are read; every other implementation is refused by name",
      live_state: "This tool makes no request. Pool and position state comes from Curve's API and the user's own wallet/RPC reads",
      api_coverage: "Pools absent from Curve's API listing cannot be looked up",
    },
  };
}

type PoolSummary = ReturnType<typeof poolSummary>;

/** Adds the pool's live Merkl campaigns and the total APR estimate to an API summary. */
function withIncentives(summary: PoolSummary, feed: CurveMerklFeed) {
  const merkl = poolMerkl(feed, summary);
  return { ...summary, merkl, total_apr_pct: totalAprPct(summary.apy_pct, merkl) };
}

const INCENTIVE_UNITS =
  "merkl.apr_pct and total_apr_pct are percentages (total_apr_pct sums fee, unboosted CRV and gauge reward APYs with Merkl APRs, a ranking estimate); merkl.campaigns[].daily_rewards is reward-token base units per day";

function sortPools(pools: ReturnType<typeof withIncentives>[], sortBy: "tvl" | "total_apr") {
  return sortBy === "tvl"
    ? pools.sort((a, b) => (b.tvl_usd ?? 0) - (a.tvl_usd ?? 0))
    : pools.sort((a, b) => b.total_apr_pct - a.total_apr_pct);
}

export async function getCurvePools(
  raw: z.input<typeof getCurvePoolsSchema>,
  fetcher: Fetcher = fetch,
) {
  const input = getCurvePoolsSchema.parse(raw);
  const [pools, baseApys, feed] = await Promise.all([
    fetchCurvePools("big", fetcher),
    fetchBaseApys(fetcher),
    loadCurveMerkl(fetcher),
  ]);
  const minApr = input.min_total_apr_pct ?? 0;
  const matches = sortPools(
    pools
      .filter((pool) => matchesFilters(pool, input))
      .map((pool) => withIncentives(poolSummary(pool, baseApys), feed))
      .filter((pool) => pool.total_apr_pct >= minApr),
    input.sort_by,
  );
  const page = matches.slice(input.offset, input.offset + input.limit);
  const nextOffset = input.offset + page.length;
  return {
    protocol: "curve",
    chain_id: CURVE_CHAIN_ID,
    source: apiSource("big"),
    merkl_source: merklSourceSummary(feed),
    units:
      `coins[].balance is in the coin's base units; apy_pct values are percentages; tvl_usd and usd_price are USD; ${INCENTIVE_UNITS}`,
    pools: page,
    page: {
      offset: input.offset,
      limit: input.limit,
      total: matches.length,
      next_offset: nextOffset < matches.length ? nextOffset : null,
    },
    next_step:
      "Call get_curve_pool with a supported pool to confirm it on chain, or get_curve_position for an owner's holdings in it. Merkl campaigns with stake_in_gauge_required pay only LP staked in the gauge; their rewards are claimed with prepare_merkl_claim (merkl protocol).",
  };
}

/**
 * The entry whose own address is the requested pool. An LP-token match is not
 * accepted here: it would let one API entry stand in for another pool, and the
 * plan would then target the impostor's address.
 */
async function findPool(pool: Address, fetcher: Fetcher, withApys: boolean) {
  const [listed, baseApys] = await Promise.all([
    fetchCurvePools("big", fetcher),
    withApys ? fetchBaseApys(fetcher) : Promise.resolve(new Map<string, BaseApy>()),
  ]);
  const big = listed.find((entry) => sameAddress(entry.address, pool));
  if (big !== undefined) return { entry: big, baseApys, listing: "big" as const };
  // The big listing omits pools under $10k TVL; the full listing is five
  // times larger, so it is fetched only when needed.
  const all = (await fetchCurvePools("all", fetcher)).find((entry) => sameAddress(entry.address, pool));
  if (all !== undefined) return { entry: all, baseApys, listing: "all" as const };
  throw new ServiceError(
    "curve_pool_not_found",
    `${pool} is not a pool address in Curve's Ethereum API listing. Check the address (pass the pool, not another contract), or find the pool with get_curve_pools.`,
    { pool, retryable: false },
  );
}

/**
 * Supported pools are their own LP token and hold distinct, non-zero coins.
 * An entry that says otherwise is wrong data, and acting on it could aim a
 * plan at a contract the factory never deployed.
 */
function inconsistency(entry: ApiPool, pool: Address): string | null {
  if (entry.lpTokenAddress && !sameAddress(entry.lpTokenAddress, pool)) return `its LP token ${entry.lpTokenAddress} is not the pool`;
  const coins = entry.coins.map((coin) => coin.address.toLowerCase());
  if (coins.length < 2) return "it lists fewer than two coins";
  if (coins.includes(zeroAddress)) return "it lists the zero address as a coin";
  if (coins.includes(pool.toLowerCase())) return "it lists the pool as its own coin";
  if (new Set(coins).size !== coins.length) return "it lists a coin twice";
  return null;
}

function requireConsistent(entry: ApiPool, pool: Address) {
  const problem = inconsistency(entry, pool);
  if (problem === null) return;
  throw new ServiceError(
    "invalid_upstream_response",
    `Curve's API entry for ${pool} is inconsistent: ${problem}. Nothing was read or prepared; do not act on this pool, and report it.`,
    { pool, retryable: false },
  );
}

/** How an agent evaluates `checks`; shared by every Curve read bundle. */
export const CHECKS_RULE =
  "Every check must hold: equals is exact, one_of matches any listed value, and addresses compare case-insensitively. If one fails, the pool is not what Curve's API reports, so stop.";

export function read(
  id: string,
  to: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = [],
): ReadCall {
  const fragment = abi.filter(
    (entry) => entry.type === "function" && entry.name === functionName,
  );
  return {
    id,
    to,
    data: encodeFunctionData({ abi: fragment, functionName, args } as never),
    decode: functionResultDecodePlan(fragment, functionName),
  };
}

function stableNgConfirmation(pool: Address, coins: readonly Address[]) {
  const factory = CURVE_DEPLOYMENT.stable_ng.factory;
  const abi = CURVE_STABLE_NG_FACTORY_ABI;
  return {
    calls: [
      read("factory_implementation", factory, abi, "get_implementation_address", [pool]),
      read("factory_is_meta", factory, abi, "is_meta", [pool]),
      read("factory_coins", factory, abi, "get_coins", [pool]),
      read("factory_balances", factory, abi, "get_balances", [pool]),
      read("factory_gauge", factory, abi, "get_gauge", [pool]),
    ],
    checks: [
      { call_id: "factory_implementation", equals: CURVE_DEPLOYMENT.stable_ng.plain_implementation },
      { call_id: "factory_is_meta", equals: false },
      { call_id: "factory_coins", equals: coins },
    ] as PoolCheck[],
  };
}

function twocryptoNgConfirmation(pool: Address, coins: readonly Address[]) {
  const factory = CURVE_DEPLOYMENT.twocrypto_ng.factory;
  const abi = CURVE_TWOCRYPTO_NG_FACTORY_ABI;
  return {
    calls: [
      read("pool_factory", pool, CURVE_POOL_ABI, "factory"),
      read("pool_version", pool, CURVE_POOL_ABI, "version"),
      read("factory_coins", factory, abi, "get_coins", [pool]),
      read("factory_balances", factory, abi, "get_balances", [pool]),
      read("factory_gauge", factory, abi, "get_gauge", [pool]),
    ],
    checks: [
      { call_id: "pool_factory", equals: factory },
      { call_id: "pool_version", one_of: TWOCRYPTO_NG_VERSIONS },
      { call_id: "factory_coins", equals: coins },
    ] as PoolCheck[],
  };
}

export function poolReads(type: CurvePoolType, pool: Address, coins: readonly Address[], gauge: Address | null) {
  const identity = type === "stable_ng"
    ? stableNgConfirmation(pool, coins)
    : twocryptoNgConfirmation(pool, coins);
  const gaugeCalls = gauge === null
    ? []
    : [
        read("gauge_lp_token", gauge, CURVE_GAUGE_ABI, "lp_token"),
        read("gauge_is_killed", gauge, CURVE_GAUGE_ABI, "is_killed"),
      ];
  const gaugeChecks: PoolCheck[] = gauge === null ? [] : [{ call_id: "gauge_lp_token", equals: pool }];
  return {
    calls: [
      ...identity.calls,
      read("pool_fee", pool, CURVE_POOL_ABI, "fee"),
      read("pool_a", pool, CURVE_POOL_ABI, "A"),
      read("lp_total_supply", pool, CURVE_POOL_ABI, "totalSupply"),
      ...gaugeCalls,
    ],
    checks: [
      ...identity.checks,
      { call_id: "factory_gauge", equals: gauge ?? zeroAddress },
      ...gaugeChecks,
    ],
  };
}

/** The factory's own record of a pool's gauge; the gauge's lp_token() is self-reported. */
export function factoryGaugeRead(type: CurvePoolType, pool: Address): ReadCall {
  const abi = type === "stable_ng" ? CURVE_STABLE_NG_FACTORY_ABI : CURVE_TWOCRYPTO_NG_FACTORY_ABI;
  return read("factory_gauge", factoryFor(type), abi, "get_gauge", [pool]);
}

/**
 * Look a supported pool up by its own address. `withApys` is off for plan
 * preparation, which does not use APYs and must not fail when that endpoint does.
 */
export async function supportedPool(poolAddress: Address, fetcher: Fetcher, withApys = true) {
  const found = await findPool(poolAddress, fetcher, withApys);
  const type = requireSupported(found.entry);
  requireConsistent(found.entry, poolAddress);
  const summary = poolSummary(found.entry, found.baseApys);
  return { ...found, type, summary, coins: summary.coins.map((coin) => coin.token) };
}

export async function getCurvePool(
  raw: z.input<typeof getCurvePoolSchema>,
  fetcher: Fetcher = fetch,
) {
  const input = getCurvePoolSchema.parse(raw);
  const [{ type, summary, coins, listing }, feed] = await Promise.all([
    supportedPool(input.pool, fetcher),
    loadCurveMerkl(fetcher),
  ]);
  requireCapsFit(input.policy_caps, summary.pool, coins);
  const reads = poolReads(type, summary.pool, coins, summary.gauge);
  const base = {
    protocol: "curve",
    chain_id: CURVE_CHAIN_ID,
    source: apiSource(listing),
    merkl_source: merklSourceSummary(feed),
    ...withIncentives(summary, feed),
    lp_decimals: LP_DECIMALS,
  };
  if (input.results !== undefined) {
    const onchain_state = confirmedPoolState(summary.pool, reads, input.results);
    // Built only after every check holds: the rules name the factory-confirmed coins and gauge.
    const policy = input.policy_caps === undefined
      ? {}
      : { suggested_policy_rules: curvePolicyRules({ type, pool: summary.pool, coins, gauge: summary.gauge }, input.policy_caps, CURVE_DEPLOYMENT) };
    return { ...base, onchain_state, ...policy };
  }
  return {
    ...base,
    current_state_query: {
      read_calls: readCallsBundle({
        chainId: CURVE_CHAIN_ID,
        blockParameter: "latest",
        calls: reads.calls,
      }),
      checks: reads.checks,
      fields: POOL_STATE_FIELDS,
      instruction:
        `Pass read_calls_reference unchanged as wallet_batch_eth_call's reference argument, then call get_curve_pool again with results set to the wallet result's results array, unchanged: this server decodes it and runs every check, so do not decode it yourself. The on-chain balances, fee and supply are authoritative; the API figures above are indexed and can lag.${input.policy_caps === undefined ? "" : " Keep policy_caps on the second call to receive suggested_policy_rules."}`,
    },
  };
}

const POOL_STATE_FIELDS = {
  factory_balances: "Current coin balances in base units, in coins order",
  pool_fee: "Swap fee scaled by 1e10 (1000000 is 0.01%); dynamic on twocrypto-ng",
  pool_a: "Amplification coefficient",
  lp_total_supply: "LP token supply in base units (18 decimals)",
  gauge_is_killed: "A killed gauge earns no CRV",
};

/** Decodes the wallet's results for the pool bundle and refuses unless every check holds. */
function confirmedPoolState(pool: Address, reads: ReturnType<typeof poolReads>, results: WalletResults) {
  const decoded = decodeWalletResults(reads.calls, results);
  requireChecks(pool, reads.checks, decoded);
  return {
    checks_passed: true,
    checked: reads.checks.map((check) => check.call_id),
    values: Object.fromEntries(decoded),
    fields: POOL_STATE_FIELDS,
    note: "Decoded from the wallet's results; uint256 values are decimal strings in base units. The on-chain values outrank the API figures above.",
  };
}

function positionRewardTokens(entry: ApiPool, requested: readonly Address[] | undefined) {
  const listed = rewardTokens(entry);
  if (requested === undefined) return listed.slice(0, MAX_GAUGE_REWARDS);
  return [...new Set(requested)].map((token) => {
    const known = listed.find((reward) => reward.token === token);
    return known ?? { token, symbol: null, decimals: null, apy: null };
  });
}

function gaugePositionCalls(gauge: Address, owner: Address, rewards: readonly { token: Address }[]) {
  return [
    read("gauge_balance", gauge, CURVE_GAUGE_ABI, "balanceOf", [owner]),
    read("gauge_total_supply", gauge, CURVE_GAUGE_ABI, "totalSupply"),
    read("gauge_lp_token", gauge, CURVE_GAUGE_ABI, "lp_token"),
    read("gauge_is_killed", gauge, CURVE_GAUGE_ABI, "is_killed"),
    read("claimable_crv", gauge, CURVE_GAUGE_ABI, "claimable_tokens", [owner]),
    read("reward_count", gauge, CURVE_GAUGE_ABI, "reward_count"),
    ...Array.from({ length: MAX_GAUGE_REWARDS }, (_, index) =>
      read(`reward_token_${index}`, gauge, CURVE_GAUGE_ABI, "reward_tokens", [BigInt(index)]),
    ),
    ...rewards.map((reward) =>
      read(`claimable_reward_${reward.token}`, gauge, CURVE_GAUGE_ABI, "claimable_reward", [owner, reward.token]),
    ),
  ];
}

export async function getCurvePosition(
  raw: z.input<typeof getCurvePositionSchema>,
  fetcher: Fetcher = fetch,
) {
  const input = getCurvePositionSchema.parse(raw);
  const { entry, type, summary, listing } = await supportedPool(input.pool, fetcher);
  const gauge = summary.gauge;
  const rewards = gauge === null ? [] : positionRewardTokens(entry, input.reward_tokens);
  const calls = [
    read("lp_balance", summary.pool, CURVE_POOL_ABI, "balanceOf", [input.owner]),
    read("lp_total_supply", summary.pool, CURVE_POOL_ABI, "totalSupply"),
    factoryGaugeRead(type, summary.pool),
    ...(gauge === null ? [] : gaugePositionCalls(gauge, input.owner, rewards)),
  ];
  const checks: PoolCheck[] = [
    { call_id: "factory_gauge", equals: gauge ?? zeroAddress },
    ...(gauge === null ? [] : [{ call_id: "gauge_lp_token", equals: summary.pool }]),
  ];
  return {
    protocol: "curve",
    chain_id: CURVE_CHAIN_ID,
    source: apiSource(listing),
    owner: input.owner,
    pool: {
      pool: summary.pool,
      name: summary.name,
      pool_type: type,
      lp_token: summary.lp_token,
      lp_decimals: LP_DECIMALS,
      gauge,
      coins: summary.coins,
    },
    reward_tokens: rewards.map((reward) => ({
      token: reward.token,
      symbol: reward.symbol,
      decimals: reward.decimals,
      call_id: `claimable_reward_${reward.token}`,
    })),
    unstaked_lp: unstakedLp(summary.pool, gauge, input.owner),
    current_state_query: {
      read_calls: readCallsBundle({
        chainId: CURVE_CHAIN_ID,
        blockParameter: "latest",
        from: input.owner,
        calls,
      }),
      checks,
      fields: positionFields(gauge),
      instruction: positionInstruction(gauge),
    },
  };
}

/**
 * Unstaked LP earns trading fees only. The owner's balance never reaches this
 * server, so the next step is stated against the lp_balance call the wallet
 * decodes, with arguments ready to pass.
 */
function unstakedLp(pool: Address, gauge: Address | null, owner: Address) {
  if (gauge === null) {
    return {
      call_id: "lp_balance",
      earns: "Trading fees only. This pool has no gauge, so its LP cannot be staked.",
      next_step: null,
    };
  }
  return {
    call_id: "lp_balance",
    earns: "Trading fees only: unstaked LP earns no CRV, gauge rewards or gauge-only Merkl incentives.",
    next_step: {
      when: "lp_balance is above 0",
      tool: "prepare_curve_gauge_stake",
      arguments: { chain_id: CURVE_CHAIN_ID, pool, sender: owner, amount: "all" },
      instruction: "Tell the user how much LP is unstaked and offer to stake it; amount \"all\" stakes the whole lp_balance through the tool's usual wallet read.",
    },
  };
}

function positionFields(gauge: Address | null): Record<string, string> {
  const lp = {
    lp_balance: "Unstaked LP tokens in the owner's wallet, base units (18 decimals)",
    lp_total_supply: "Total LP supply; lp_balance / lp_total_supply is the owner's share of factory balances",
  };
  if (gauge === null) return lp;
  return {
    ...lp,
    gauge_balance: "LP tokens staked in the gauge, base units (18 decimals)",
    claimable_crv: "CRV emissions claimable through Minter.mint(gauge), base units, already net of minted CRV",
    claimable_reward_: "Per extra reward token (see reward_tokens), claimable from the gauge in that token's base units",
    reward_token_: "On-chain extra reward token list, indices 0..reward_count-1",
  };
}

function positionInstruction(gauge: Address | null): string {
  const run =
    "Pass read_calls_reference unchanged as wallet_batch_eth_call's reference argument and decode it locally; this server never sees the result.";
  if (gauge === null) return `${run} ${CHECKS_RULE} This pool has no gauge, so the position is the LP balance only.`;
  return `${run} ${CHECKS_RULE} factory_gauge is the pinned factory's record, so a gauge that fails it is not this pool's. Report lp_balance as unstaked LP and gauge_balance as staked LP separately; if lp_balance is above 0, follow unstaked_lp.next_step. If reward_token_0..reward_count-1 lists a token missing from reward_tokens, call again with reward_tokens set to that on-chain list.`;
}

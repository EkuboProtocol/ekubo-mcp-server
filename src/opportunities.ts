import { getAddress, numberToHex, type Address } from "viem";
import { type Env, getTokens, ServiceError } from "./core.js";
import {
  canonicalChainId,
  derivePoolId,
  normalizeChainIdFields,
} from "./pools.js";
import { isStonxLpExtension } from "./position-state.js";

export type LiquidityOpportunityType = "boosted_fees" | "incentive";

export interface LiquidityOpportunityInput {
  chainId?: string;
  types: LiquidityOpportunityType[];
  token?: string;
  minApr?: number;
  limit: number;
}

type Fetcher = typeof fetch;
type JsonRecord = Record<string, unknown>;

const PRODUCTION_OPPORTUNITY_CHAIN_IDS = new Set([
  "1",
  "42161",
  "8453",
  "4663",
  BigInt("0x534e5f4d41494e").toString(),
]);
const EVM_OPPORTUNITY_CHAIN_IDS = new Set(["1", "42161", "8453", "4663"]);
const ROBINHOOD_CHAIN_ID = "4663";
const ROBINHOOD_TESTNET_CHAIN_ID = "46630";

export async function getLiquidityOpportunities(
  env: Env,
  input: LiquidityOpportunityInput,
  fetcher: Fetcher = fetch,
  nowMs = Date.now(),
) {
  const selectedTypes = new Set(input.types);
  const chainId = input.chainId;
  if (
    chainId !== undefined &&
    !PRODUCTION_OPPORTUNITY_CHAIN_IDS.has(chainId)
  ) {
    throw new ServiceError(
      "unsupported_opportunity_chain",
      "Liquidity opportunities match the production chains shown by the Ekubo interface",
      {
        requested_chain_id: chainId,
        supported_chain_ids: [...PRODUCTION_OPPORTUNITY_CHAIN_IDS],
      },
    );
  }
  const tokenFilter =
    input.token === undefined ? undefined : canonicalNumericHex(input.token);
  const base = normalizedBase(env.EKUBO_API_URL);
  const pairsUrl = apiUrl(base, "/overview/pairs", chainId);
  const boostedUrl = apiUrl(base, "/overview/boosted-fees-pools", chainId);
  const campaignsUrl = apiUrl(base, "/campaigns", chainId);

  const [pairsResponse, boostedResponse, campaignsResponse] =
    await Promise.all([
      selectedTypes.has("incentive")
        ? fetchJson<JsonRecord>(pairsUrl, fetcher)
        : Promise.resolve({ topPairs: [] }),
      selectedTypes.has("boosted_fees")
        ? fetchJson<JsonRecord>(boostedUrl, fetcher)
        : Promise.resolve({ pools: [] }),
      selectedTypes.has("incentive")
        ? fetchJson<JsonRecord>(campaignsUrl, fetcher)
        : Promise.resolve({ campaigns: [] }),
    ]);

  const topPairs = recordArray(pairsResponse, "topPairs", "top pair").filter(
    (pair) => isIncludedChain(pair.chain_id, chainId),
  );
  const boostedPools = recordArray(
    boostedResponse,
    "pools",
    "boosted pool",
  ).filter((pool) => isIncludedBoostedPool(pool, chainId));
  const campaigns = recordArray(
    campaignsResponse,
    "campaigns",
    "campaign",
  ).filter(
    (campaign) =>
      isIncludedChain(campaign.chain_id, chainId) &&
      campaignIsActive(campaign, nowMs),
  );
  const tokenIdentifiers = uniqueTokens([
    ...boostedPools.flatMap((pool) => poolTokens(pool)),
    ...campaigns.flatMap((campaign) => campaignTokens(campaign)),
  ]);
  const tokens =
    tokenIdentifiers.length === 0
      ? []
      : await getTokens(env, { tokens: tokenIdentifiers }, fetcher);
  const tokenMap = new Map(
    tokens
      .filter(isRecord)
      .map((token) => [tokenIdentity(token), normalizeChainIdFields(token)]),
  );

  const opportunities: JsonRecord[] = [];

  if (selectedTypes.has("boosted_fees")) {
    for (const pool of boostedPools) {
      const boosts = recordField(pool, "boosts", true);
      if (
        boosts === null ||
        (unsignedField(boosts, "donate_rate0") === 0n &&
          unsignedField(boosts, "donate_rate1") === 0n)
      ) {
        continue;
      }
      if (!matchesTokenFilter(pool, tokenFilter)) continue;
      const chain = chainField(pool);
      const token0 = findToken(tokenMap, chain, stringField(pool, "token0"));
      const token1 = findToken(tokenMap, chain, stringField(pool, "token1"));
      const denominatorUsd = poolAprDenominator(pool, token0, token1);
      const feesUsd24h = tokenPairUsd(
        stringField(pool, "fees0_24h"),
        stringField(pool, "fees1_24h"),
        token0,
        token1,
      );
      const apr =
        feesUsd24h === null || denominatorUsd <= 0
          ? null
          : (feesUsd24h * 365) / denominatorUsd;
      const exactPool = exactEvmPool(pool, chain);
      opportunities.push({
        type: "boosted_fees",
        id: `boosted:${chain}:${exactPool.core_address}:${exactPool.pool_id}`,
        apr,
        apr_percent: percent(apr),
        apr_complete: true,
        apr_components: { observed_pool_fees_apr: apr },
        apr_denominator_usd: denominatorUsd,
        fees_usd_24h: feesUsd24h,
        tokens: { token0, token1 },
        pool: { ...exactPool, stats: opportunityStats(pool), boosts },
        next_step: exactPoolNextStep(exactPool),
      });
    }
  }

  if (selectedTypes.has("incentive")) {
    for (const pair of topPairs) {
      if (!matchesTokenFilter(pair, tokenFilter)) continue;
      const chain = chainField(pair);
      const token0 = findToken(tokenMap, chain, stringField(pair, "token0"));
      const token1 = findToken(tokenMap, chain, stringField(pair, "token1"));
      if (token0 === undefined || token1 === undefined) continue;
      const denominatorUsd = pairAprDenominator(pair, token0, token1);
      const matchingCampaigns = campaignAprs(
        campaigns,
        chain,
        token0,
        token1,
        tokenMap,
        denominatorUsd,
      );
      const incentiveApr = matchingCampaigns.reduce(
        (total, campaign) => total + campaign.apr,
        0,
      );
      if (incentiveApr === 0) continue;
      const feesUsd24h = tokenPairUsd(
        stringField(pair, "fees0_24h"),
        stringField(pair, "fees1_24h"),
        token0,
        token1,
      );
      const pairApr =
        feesUsd24h === null || denominatorUsd <= 0
          ? null
          : (feesUsd24h * 365) / denominatorUsd;
      const totalApr = pairApr === null ? incentiveApr : pairApr + incentiveApr;
      opportunities.push({
        type: "incentive",
        id: `incentive:${chain}:${token0.address}:${token1.address}`,
        chain_family: EVM_OPPORTUNITY_CHAIN_IDS.has(chain) ? "evm" : "starknet",
        apr: totalApr,
        apr_percent: percent(totalApr),
        apr_complete: true,
        apr_components: {
          pair_fees_apr: pairApr,
          active_incentives_apr: incentiveApr,
        },
        apr_denominator_usd: denominatorUsd,
        fees_usd_24h: feesUsd24h,
        tokens: { token0, token1 },
        pair: opportunityStats(pair),
        active_campaigns: matchingCampaigns,
        next_step: incentiveNextStep(chain, token0, token1),
      });
    }
  }

  opportunities.sort(compareOpportunityApr);
  const filtered = opportunities.filter((opportunity) => {
    if (input.minApr === undefined) return true;
    const apr = opportunity.apr;
    return typeof apr === "number" && apr >= input.minApr;
  });
  return {
    status: "complete",
    ranking_complete: true,
    evaluated_at: new Date(nowMs).toISOString(),
    filters: {
      chain_id: chainId ?? null,
      types: input.types,
      token: input.token ?? null,
      min_apr: input.minApr ?? null,
      limit: input.limit,
    },
    opportunities: filtered.slice(0, input.limit),
    opportunity_count_before_limit: filtered.length,
    methodology: {
      parity_source:
        "Ekubo interface useLiquidityOpportunities: boosted-fee and active campaign calculations, excluding emission projections",
      sorting: "Descending APR; unavailable APR sorts last.",
      apr_units: "APR is a ratio: 1.0 means 100%. apr_percent is APR multiplied by 100.",
      boosted_fees:
        "Annualizes the pool's observed 24-hour fees over the interface APR denominator and includes only pools with a nonzero current donation rate.",
      incentives:
        "Adds active campaign rewards to annualized observed pair fees.",
      denominator:
        "Robinhood Chain uses TVL; other chains use quoted depth. Missing token prices make the affected APR unavailable.",
      risk:
        "These are annualized snapshots, not guaranteed returns. Fees, prices, incentives, liquidity concentration, range selection, and impermanent loss can change materially.",
    },
    sources: {
      pairs: selectedTypes.has("incentive") ? pairsUrl.toString() : null,
      boosted_fees: selectedTypes.has("boosted_fees")
        ? boostedUrl.toString()
        : null,
      campaigns: selectedTypes.has("incentive")
        ? campaignsUrl.toString()
        : null,
      token_metadata: `${base}tokens/batch`,
    },
    cache: {
      mcp_result_storage: "none",
      upstream_max_age_seconds: {
        pairs: 600,
        boosted_fees: 600,
        campaigns: 300,
      },
    },
  };
}

function opportunityStats(row: JsonRecord) {
  // Overview rows include voter fees across multiple time horizons.
  return normalizeChainIdFields(Object.fromEntries(
    Object.entries(row).filter(([key]) => !/^(?:ve33_|stonx(?:_|$))/i.test(key)),
  ));
}

function exactEvmPool(pool: JsonRecord, chainId: string) {
  const token0 = evmAddress(stringField(pool, "token0"));
  const token1 = evmAddress(stringField(pool, "token1"));
  const extension = evmAddress(stringField(pool, "extension"));
  const indexedPoolKey = isRecord(pool.pool_key) ? pool.pool_key : undefined;
  const stable =
    pool.stableswap_params !== undefined
      ? recordField(pool, "stableswap_params", true)
      : indexedPoolKey !== undefined
        ? recordField(indexedPoolKey, "stableswap_params", true)
        : invalidField("stableswap_params");
  const tickSpacing = pool.tick_spacing;
  const derived = derivePoolId({
    token0,
    token1,
    fee: stringField(pool, "fee"),
    extension,
    tickSpacing:
      tickSpacing === null || tickSpacing === undefined
        ? null
        : typeof tickSpacing === "number" || typeof tickSpacing === "string"
          ? tickSpacing
          : invalidField("tick_spacing"),
    stableswapParams:
      stable === null
        ? null
        : {
            centerTick: numberField(stable, "center_tick"),
            amplification: numberField(stable, "amplification"),
          },
  });
  const indexedPoolId = unsignedField(pool, "pool_id");
  if (BigInt(derived.pool_id) !== indexedPoolId) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Opportunity pool key does not derive to its indexed pool_id",
      {
        chain_id: chainId,
        indexed_pool_id: indexedPoolId.toString(),
        derived_pool_id: derived.pool_id,
      },
    );
  }
  const coreAddress = evmAddress(stringField(pool, "core_address"));
  return {
    chain_id: chainId,
    core_address: coreAddress,
    core_resource_uri: `ekubo://contracts/evm/${chainId}/${coreAddress}`,
    pool_id: derived.pool_id,
    pool_id_decimal: indexedPoolId.toString(),
    pool_key: derived.pool_key,
    decoded_config: derived.decoded_config,
  };
}

function exactPoolNextStep(pool: ReturnType<typeof exactEvmPool>) {
  return {
    inspect: {
      tool: "get_pool",
      arguments: {
        chain_id: pool.chain_id,
        core_address: pool.core_address,
        pool_id: pool.pool_id,
      },
    },
    prepare_deposit: {
      tool: "prepare_lp_position_deposit",
      arguments_template: {
        chain_id: pool.chain_id,
        sender: "<connected wallet address>",
        core_address: pool.core_address,
        pool_id: pool.pool_id,
        pool_initialized: true,
        mode: "mint",
        tick_lower: "<selected aligned lower tick>",
        tick_upper: "<selected aligned upper tick>",
        max_amount0: "<token0 base units>",
        max_amount1: "<token1 base units>",
        slippage_bps: "<user-selected basis points>",
      },
    },
  };
}

function incentiveNextStep(
  chainId: string,
  token0: JsonRecord,
  token1: JsonRecord,
) {
  if (!EVM_OPPORTUNITY_CHAIN_IDS.has(chainId)) {
    return {
      tool: null,
      execution_support: "discovery_only",
      reason:
        "This is a Starknet pair-level opportunity. The current MCP pool-candidate and deposit preparers are EVM-only; select an eligible exact Starknet pool through an interface or Starknet-capable protocol client.",
    };
  }
  return {
    tool: "get_position_pool_candidates",
    arguments: {
      chain_id: chainId,
      token_a: token0.address,
      token_b: token1.address,
      min_tvl_usd: 0,
    },
    reason:
      "Incentives are pair-level. Select an eligible exact pool and extension before preparing a deposit.",
  };
}

function campaignAprs(
  campaigns: JsonRecord[],
  chainId: string,
  token0: JsonRecord,
  token1: JsonRecord,
  tokenMap: Map<string, JsonRecord>,
  pairDenominatorUsd: number,
): Array<JsonRecord & { apr: number }> {
  const matches: Array<JsonRecord & { apr: number }> = [];
  for (const campaign of campaigns) {
    if (chainField(campaign) !== chainId) continue;
    const pairs = recordArray(campaign, "pairs", "campaign pair");
    const pair = pairs.find(
      (candidate) =>
        sameNumericHex(stringField(candidate, "token0"), token0.address) &&
        sameNumericHex(stringField(candidate, "token1"), token1.address),
    );
    if (pair === undefined) continue;
    if (
      pair.daily_rewards_token0 === null &&
      pair.daily_rewards_token1 === null
    ) {
      continue;
    }
    if (pair.depth0 === null && pair.depth1 === null) continue;
    const rewardToken = findToken(
      tokenMap,
      chainId,
      stringField(campaign, "rewardToken"),
    );
    const rewardPrice = tokenUsdPrice(rewardToken);
    if (rewardToken === undefined || rewardPrice === null || rewardPrice === 0) {
      continue;
    }
    const dailyReward =
      unsigned(pair.daily_rewards_token0 ?? "0", "daily_rewards_token0") +
      unsigned(pair.daily_rewards_token1 ?? "0", "daily_rewards_token1");
    if (dailyReward === 0n) continue;
    const dailyRewardUsd = tokenAmountUsd(dailyReward.toString(), rewardToken);
    if (dailyRewardUsd === null) continue;
    const denominatorUsd = usesTvlForApr(chainId)
      ? pairDenominatorUsd
      : tokenPairDepthUsd(pair.depth0, pair.depth1, token0, token1);
    if (denominatorUsd <= 0) continue;
    const apr = (dailyRewardUsd * 365) / denominatorUsd;
    matches.push({
      slug: stringField(campaign, "slug"),
      name: stringField(campaign, "name"),
      start_time: stringField(campaign, "startTime"),
      end_time:
        campaign.endTime === null ? null : stringField(campaign, "endTime"),
      core_address: campaign.coreAddress,
      allowed_extensions: campaign.allowedExtensions,
      reward_token: rewardToken,
      daily_reward: dailyReward.toString(),
      daily_reward_usd: dailyRewardUsd,
      apr,
      apr_percent: percent(apr),
      campaign_pair: pair,
    });
  }
  return matches;
}

function poolAprDenominator(
  pool: JsonRecord,
  token0: JsonRecord | undefined,
  token1: JsonRecord | undefined,
) {
  const stableswap = pool.tick_spacing === null || pool.tick_spacing === 0;
  return aprDenominator(
    chainField(pool),
    stableswap ? pool.tvl0_total : pool.depth0,
    stableswap ? pool.tvl1_total : pool.depth1,
    pool.tvl0_total,
    pool.tvl1_total,
    token0,
    token1,
  );
}

function pairAprDenominator(
  pair: JsonRecord,
  token0: JsonRecord,
  token1: JsonRecord,
) {
  return aprDenominator(
    chainField(pair),
    pair.depth0,
    pair.depth1,
    pair.tvl0_total,
    pair.tvl1_total,
    token0,
    token1,
  );
}

function aprDenominator(
  chainId: string,
  depth0: unknown,
  depth1: unknown,
  tvl0: unknown,
  tvl1: unknown,
  token0: JsonRecord | undefined,
  token1: JsonRecord | undefined,
) {
  return usesTvlForApr(chainId)
    ? tokenPairDepthUsd(tvl0, tvl1, token0, token1)
    : tokenPairDepthUsd(depth0, depth1, token0, token1);
}

function usesTvlForApr(chainId: string) {
  return (
    chainId === ROBINHOOD_CHAIN_ID || chainId === ROBINHOOD_TESTNET_CHAIN_ID
  );
}

function tokenPairUsd(
  amount0: string,
  amount1: string,
  token0: JsonRecord | undefined,
  token1: JsonRecord | undefined,
) {
  const usd0 = tokenAmountUsd(amount0, token0);
  const usd1 = tokenAmountUsd(amount1, token1);
  return usd0 === null || usd1 === null ? null : usd0 + usd1;
}

function tokenPairDepthUsd(
  amount0: unknown,
  amount1: unknown,
  token0: JsonRecord | undefined,
  token1: JsonRecord | undefined,
) {
  const usd0 = tokenAmountUsd(amount0 ?? "0", token0, true);
  const usd1 = tokenAmountUsd(amount1 ?? "0", token1, true);
  return (usd0 ?? 0) + (usd1 ?? 0);
}

function tokenAmountUsd(
  amount: unknown,
  token: JsonRecord | undefined,
  missingPriceAsZero = false,
) {
  if (token === undefined) return missingPriceAsZero ? 0 : null;
  const decimals = token.decimals;
  const price = tokenUsdPrice(token);
  if (
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 255 ||
    price === null
  ) {
    return missingPriceAsZero ? 0 : null;
  }
  return baseUnitNumber(unsigned(amount, "token amount"), decimals) * price;
}

function tokenUsdPrice(token: JsonRecord | undefined) {
  if (token === undefined) return null;
  return token.usd_price === null
    ? null
    : typeof token.usd_price === "number" && Number.isFinite(token.usd_price)
      ? token.usd_price
      : null;
}

function baseUnitNumber(value: bigint, decimals: number) {
  const digits = value.toString().padStart(decimals + 1, "0");
  const decimal =
    decimals === 0
      ? digits
      : `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
  return Number(decimal);
}

function poolTokens(pool: JsonRecord) {
  const chainId = chainField(pool);
  return [
    { chainId, address: stringField(pool, "token0") },
    { chainId, address: stringField(pool, "token1") },
  ];
}

function campaignTokens(campaign: JsonRecord) {
  const chainId = chainField(campaign);
  return [
    { chainId, address: stringField(campaign, "rewardToken") },
    ...recordArray(campaign, "pairs", "campaign pair").flatMap((pair) => [
      { chainId, address: stringField(pair, "token0") },
      { chainId, address: stringField(pair, "token1") },
    ]),
  ];
}

function uniqueTokens(tokens: { chainId: string; address: string }[]) {
  const seen = new Set<string>();
  return tokens.filter((token) => {
    const key = `${token.chainId}:${canonicalNumericHex(token.address)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findToken(
  tokenMap: Map<string, JsonRecord>,
  chainId: string,
  address: string,
) {
  return tokenMap.get(`${chainId}:${canonicalNumericHex(address)}`);
}

function tokenIdentity(token: JsonRecord) {
  return `${chainField(token)}:${canonicalNumericHex(stringField(token, "address"))}`;
}

function matchesTokenFilter(poolOrPair: JsonRecord, token: string | undefined) {
  return (
    token === undefined ||
    canonicalNumericHex(stringField(poolOrPair, "token0")) === token ||
    canonicalNumericHex(stringField(poolOrPair, "token1")) === token
  );
}

function campaignIsActive(campaign: JsonRecord, nowMs: number) {
  const start = Date.parse(stringField(campaign, "startTime"));
  const end =
    campaign.endTime === null
      ? null
      : Date.parse(stringField(campaign, "endTime"));
  if (!Number.isFinite(start) || (end !== null && !Number.isFinite(end))) {
    throw new ServiceError(
      "invalid_upstream_response",
      "Campaign has an invalid startTime or endTime",
    );
  }
  return nowMs >= start && (end === null || nowMs <= end);
}

function isIncludedChain(value: unknown, requested: string | undefined) {
  const chainId = canonicalResponseChainId(value);
  return requested === undefined
    ? PRODUCTION_OPPORTUNITY_CHAIN_IDS.has(chainId)
    : chainId === requested;
}

function isIncludedBoostedPool(pool: JsonRecord, requested: string | undefined) {
  const chainId = chainField(pool);
  return (
    EVM_OPPORTUNITY_CHAIN_IDS.has(chainId) &&
    (requested === undefined || chainId === requested) &&
    !isStonxLpExtension(chainId, pool.extension)
  );
}

function chainField(value: JsonRecord) {
  return canonicalResponseChainId(value.chain_id);
}

function canonicalResponseChainId(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") {
    return invalidField("chain_id");
  }
  return canonicalChainId(value);
}

function canonicalNumericHex(value: string) {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new ServiceError("invalid_address", "token address must be hexadecimal");
  }
  return `0x${BigInt(value).toString(16)}`;
}

function sameNumericHex(left: string, right: unknown) {
  return typeof right === "string" && BigInt(left) === BigInt(right);
}

function evmAddress(value: string): Address {
  try {
    return getAddress(numberToHex(BigInt(value), { size: 20 }));
  } catch {
    throw new ServiceError(
      "invalid_upstream_response",
      `Opportunity EVM address does not fit 20 bytes: ${value}`,
    );
  }
}

function compareOpportunityApr(left: JsonRecord, right: JsonRecord) {
  const leftApr = typeof left.apr === "number" ? left.apr : -1;
  const rightApr = typeof right.apr === "number" ? right.apr : -1;
  return rightApr - leftApr;
}

function percent(apr: number | null) {
  return apr === null ? null : apr * 100;
}

function apiUrl(base: string, path: string, chainId: string | undefined) {
  const url = new URL(path, base);
  if (chainId !== undefined) url.searchParams.set("chainId", chainId);
  return url;
}

async function fetchJson<T>(url: URL, fetcher: Fetcher): Promise<T> {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    throw new ServiceError(
      "upstream_error",
      `Could not reach the ${url.pathname} data service; retry the same call shortly.`,
    );
  });
  if (!response.ok) {
    throw new ServiceError(
      "upstream_error",
      `Upstream returned HTTP ${response.status} for ${url.pathname}; retry the same call shortly.`,
    );
  }
  try {
    const body: unknown = await response.json();
    if (isRecord(body)) return body as T;
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
  }
  throw new ServiceError(
    "invalid_upstream_response",
    `Upstream did not return a JSON object for ${url.pathname}; retry the same call shortly.`,
  );
}

function recordArray(value: JsonRecord, key: string, label: string) {
  const field = value[key];
  if (!Array.isArray(field) || !field.every(isRecord)) {
    throw new ServiceError(
      "invalid_upstream_response",
      `Upstream ${key} must be an array of ${label} objects`,
    );
  }
  return field;
}

function recordField(value: JsonRecord, key: string, nullable = false) {
  const field = value[key];
  if (nullable && field === null) return null;
  if (!isRecord(field)) return invalidField(key);
  return field;
}

function stringField(value: JsonRecord, key: string) {
  const field = value[key];
  if (typeof field !== "string") return invalidField(key);
  return field;
}

function numberField(value: JsonRecord, key: string) {
  const field = value[key];
  if (typeof field !== "number" || !Number.isFinite(field)) {
    return invalidField(key);
  }
  return field;
}

function unsignedField(value: JsonRecord, key: string) {
  return unsigned(value[key], key);
}

function unsigned(value: unknown, label: string) {
  if (
    (typeof value === "string" &&
      !/^(?:(?:0|[1-9][0-9]*)|0x[0-9a-fA-F]+)$/.test(value)) ||
    (typeof value === "number" &&
      (!Number.isSafeInteger(value) || value < 0)) ||
    (typeof value !== "string" && typeof value !== "number")
  ) {
    throw new ServiceError(
      "invalid_upstream_response",
      `${label} must be an unsigned integer string`,
    );
  }
  return BigInt(value);
}

function invalidField(field: string): never {
  throw new ServiceError(
    "invalid_upstream_response",
    `Opportunity upstream field ${field} is invalid`,
  );
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedBase(url: string) {
  return `${url.replace(/\/+$/, "")}/`;
}

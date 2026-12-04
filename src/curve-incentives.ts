import { getAddress, type Address } from "viem";
import { failureCode, ServiceError } from "./core.js";
import {
  dailyRewardAmount,
  fetchMerklOpportunities,
  MERKL_APP_URL,
  merklOpportunitiesUrl,
  type Fetcher,
  type MerklCampaign,
  type MerklOpportunity,
} from "./merkl-api.js";

/**
 * Merkl incentives on Curve pools. Curve's API does not report them, yet for
 * some pools (PYUSD/crvUSD) they are most of the yield, so the pool tools
 * attach Merkl's live campaigns matched by pool, LP token or gauge address.
 *
 * A Merkl campaign on the LP token can hand its rewards down to a child
 * campaign on the gauge; both are listed, but only the campaign that actually
 * pays a position (the one with no matched child) counts toward apr_pct, so
 * the same rewards are never added twice.
 */
const CHAIN_ID = "1";
const PROTOCOL_ID = "curve";

export type CurveMerklFeed =
  | { status: "ok"; byAddress: Map<string, MerklOpportunity[]>; fetchedAt: string }
  | { status: "unavailable"; error: { code: string; message: string; retryable: boolean } };

export type PoolAddresses = { pool: Address; lp_token: Address; gauge: Address | null };

export async function loadCurveMerkl(fetcher: Fetcher): Promise<CurveMerklFeed> {
  try {
    const opportunities = await fetchMerklOpportunities({ chainId: CHAIN_ID, protocolId: PROTOCOL_ID }, fetcher);
    const byAddress = new Map<string, MerklOpportunity[]>();
    for (const opportunity of opportunities) {
      const key = opportunity.identifier.toLowerCase();
      byAddress.set(key, [...(byAddress.get(key) ?? []), opportunity]);
    }
    return { status: "ok", byAddress, fetchedAt: new Date().toISOString() };
  } catch (error) {
    return { status: "unavailable", error: unavailableError(error) };
  }
}

function unavailableError(error: unknown) {
  const code = failureCode(error);
  const retryable = error instanceof ServiceError
    ? (error.details as { retryable?: boolean } | undefined)?.retryable !== false
    : true;
  return {
    code,
    message: `Merkl's API could not be read (${code}), so Merkl incentives are missing and total_apr_pct leaves them out. Curve's own figures are unaffected; retry shortly for Merkl.`,
    retryable,
  };
}

/** The feed's status for the top of a result. */
export function merklSourceSummary(feed: CurveMerklFeed) {
  if (feed.status === "unavailable") return { status: feed.status, error: feed.error };
  return {
    status: feed.status,
    api: merklOpportunitiesUrl(CHAIN_ID, PROTOCOL_ID),
    fetched_at: feed.fetchedAt,
    note: "Merkl recomputes APRs and daily rewards a few times a day; they are estimates, not on-chain values.",
  };
}

type Matched = {
  opportunity: MerklOpportunity;
  campaign: MerklCampaign;
  target: "lp_token" | "gauge";
  targetToken: Address;
};

function isLive(campaign: MerklCampaign, now: number): boolean {
  return campaign.hidden !== true && campaign.startTimestamp <= now && now < campaign.endTimestamp;
}

function matchedCampaigns(feed: Extract<CurveMerklFeed, { status: "ok" }>, pool: PoolAddresses, now: number): Matched[] {
  const keys = [...new Set([pool.pool, pool.lp_token, pool.gauge].filter((key) => key !== null))];
  return keys.flatMap((key) =>
    (feed.byAddress.get(key.toLowerCase()) ?? []).flatMap((opportunity) => {
      const target = key === pool.gauge ? ("gauge" as const) : ("lp_token" as const);
      const targetToken = getAddress(opportunity.identifier.toLowerCase());
      return (opportunity.campaigns ?? []).flatMap((campaign) =>
        campaign !== null && isLive(campaign, now) ? [{ opportunity, campaign, target, targetToken }] : [],
      );
    }),
  );
}

/** Merkl's how-to text is the only place a campaign on the LP token says that unstaked LP does not qualify. */
function stepsRequireGauge(opportunity: MerklOpportunity): boolean {
  return (opportunity.howToSteps ?? []).some(
    (step) => /gauge/i.test(step) && /(does not|doesn't) qualify|alone/i.test(step),
  );
}

function requiresGauge(entry: Matched, matched: readonly Matched[]): boolean {
  if (entry.target === "gauge") return true;
  const gaugeChild = matched.some(
    (other) => other.campaign.parentCampaignId === entry.campaign.id && other.target === "gauge",
  );
  return gaugeChild || stepsRequireGauge(entry.opportunity);
}

function requirement(entry: Matched, stake: boolean): string {
  if (entry.target === "gauge") return "Stake the LP in the gauge (prepare_curve_gauge_stake); unstaked LP does not earn it.";
  if (stake) return "Stake the LP in the gauge (prepare_curve_gauge_stake); Merkl says holding the LP token alone does not qualify.";
  return "Hold the LP token; Merkl tracks LP balances, so confirm on Merkl before staking that gauge-staked LP still earns it.";
}

function campaignSummary(entry: Matched, matched: readonly Matched[]) {
  const { opportunity, campaign } = entry;
  const stake = requiresGauge(entry, matched);
  const parent = matched.find((other) => other.campaign.id === campaign.parentCampaignId);
  const hasChild = matched.some((other) => other.campaign.parentCampaignId === campaign.id);
  return {
    campaign_id: campaign.campaignId ?? campaign.id,
    merkl_campaign_id: campaign.id,
    opportunity: `${MERKL_APP_URL}/${opportunity.id}`,
    name: opportunity.name ?? null,
    target: entry.target,
    target_token: entry.targetToken,
    reward_token: {
      token: getAddress(campaign.rewardToken.address.toLowerCase()),
      symbol: campaign.rewardToken.symbol ?? null,
      decimals: campaign.rewardToken.decimals ?? null,
    },
    apr_pct: campaign.apr ?? null,
    daily_rewards_usd: campaign.dailyRewards ?? null,
    daily_rewards: dailyRewardAmount(opportunity, campaign),
    distribution_type: campaign.distributionType ?? null,
    starts_at: new Date(campaign.startTimestamp * 1000).toISOString(),
    ends_at: new Date(campaign.endTimestamp * 1000).toISOString(),
    ends_at_unix: campaign.endTimestamp,
    stake_in_gauge_required: stake,
    requirement: requirement(entry, stake),
    parent_merkl_campaign_id: parent === undefined ? null : parent.campaign.id,
    counted_in_apr: !hasChild,
  };
}

/**
 * The pool's live Merkl campaigns and their APR, or null when Merkl's API
 * could not be read (the result's top-level merkl.status says so).
 */
export function poolMerkl(feed: CurveMerklFeed, pool: PoolAddresses, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (feed.status !== "ok") return null;
  const matched = matchedCampaigns(feed, pool, nowSeconds);
  const unique = matched.filter(
    (entry, index) => matched.findIndex((other) => other.campaign.id === entry.campaign.id) === index,
  );
  const campaigns = unique.map((entry) => campaignSummary(entry, unique));
  const apr = campaigns.reduce((sum, campaign) => sum + (campaign.counted_in_apr ? campaign.apr_pct ?? 0 : 0), 0);
  return { apr_pct: apr, campaigns };
}

export type PoolMerkl = ReturnType<typeof poolMerkl>;

/**
 * Fee APY, unboosted CRV APY, gauge reward APYs and Merkl APR, in percent.
 * Curve reports APYs and Merkl APRs; the sum is a ranking estimate, not a quote.
 */
export function totalAprPct(
  apy: { base_daily: number | null; base_weekly: number | null; crv_min: number | null; rewards: readonly { apy: number | null }[] },
  merkl: PoolMerkl,
): number {
  const parts = [apy.base_weekly ?? apy.base_daily, apy.crv_min, ...apy.rewards.map((reward) => reward.apy), merkl?.apr_pct];
  return parts.reduce<number>((sum, part) => sum + (typeof part === "number" && Number.isFinite(part) ? part : 0), 0);
}

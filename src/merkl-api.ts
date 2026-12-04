import { z } from "zod";
import { ServiceError } from "./core.js";

/**
 * Read-only access to Merkl's public opportunity API, for protocols that show
 * Merkl incentives next to their own yields. Claims never use this: their
 * amounts and proofs come from the agent and are checked against the
 * Distributor's on-chain root (see merkl.ts).
 */
export const MERKL_API_BASE_URL = "https://api.merkl.xyz/v4";
export const MERKL_APP_URL = "https://app.merkl.xyz/opportunities";
const MERKL_API_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
/** Merkl lists a few dozen live opportunities per protocol; five pages is a hard stop. */
const MAX_PAGES = 5;

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const numeric = z.union([z.number(), z.string()]).transform(Number).pipe(z.number().finite());

const rewardTokenSchema = z.looseObject({
  address,
  symbol: z.string().nullish(),
  decimals: z.number().int().nullish(),
  price: z.number().nullish(),
});

// One malformed campaign is dropped on its own; the opportunity stays listed.
const campaignSchema = z
  .looseObject({
    id: z.string(),
    campaignId: z.string().nullish(),
    startTimestamp: numeric,
    endTimestamp: numeric,
    apr: z.number().nullish(),
    dailyRewards: z.number().nullish(),
    distributionType: z.string().nullish(),
    parentCampaignId: z.string().nullish(),
    hidden: z.boolean().nullish(),
    rewardToken: rewardTokenSchema,
    params: z.looseObject({ targetToken: address.nullish() }).nullish(),
  })
  .nullable()
  .catch(null);

const rewardsBreakdownSchema = z
  .looseObject({ campaignId: z.string(), amount: z.string().regex(/^[0-9]+$/) })
  .nullable()
  .catch(null);

const opportunitySchema = z.looseObject({
  id: z.string(),
  identifier: address,
  name: z.string().nullish(),
  status: z.string().nullish(),
  howToSteps: z.array(z.string()).nullish().catch(null),
  campaigns: z.array(campaignSchema).nullish(),
  rewardsRecord: z.looseObject({ breakdowns: z.array(rewardsBreakdownSchema).nullish() }).nullish().catch(null),
});

export type MerklCampaign = NonNullable<z.infer<typeof campaignSchema>>;
export type MerklOpportunity = z.infer<typeof opportunitySchema>;
export type Fetcher = typeof fetch;

export function merklOpportunitiesUrl(chainId: string, protocolId: string, page = 0): string {
  const query = new URLSearchParams({
    chainId,
    mainProtocolId: protocolId,
    status: "LIVE",
    campaigns: "true",
    items: String(PAGE_SIZE),
    page: String(page),
  });
  return `${MERKL_API_BASE_URL}/opportunities?${query}`;
}

async function merklJson(url: string, fetcher: Fetcher): Promise<unknown> {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(MERKL_API_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new ServiceError("upstream_error", `Merkl's API returned HTTP ${response.status}.`, {
      status: response.status,
      url,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  try {
    return await response.json();
  } catch {
    throw new ServiceError("invalid_upstream_response", "Merkl's API returned a body that is not JSON.", {
      url,
      retryable: true,
    });
  }
}

/**
 * Every live opportunity Merkl lists for one protocol on one chain, with its
 * campaigns. Entries that do not parse are dropped one by one.
 */
export async function fetchMerklOpportunities(
  input: { chainId: string; protocolId: string },
  fetcher: Fetcher = fetch,
): Promise<MerklOpportunity[]> {
  const opportunities: MerklOpportunity[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = merklOpportunitiesUrl(input.chainId, input.protocolId, page);
    const body = z.array(z.unknown()).safeParse(await merklJson(url, fetcher));
    if (!body.success) {
      throw new ServiceError("invalid_upstream_response", "Merkl's API did not return a list of opportunities.", {
        url,
        retryable: true,
      });
    }
    for (const entry of body.data) {
      const parsed = opportunitySchema.safeParse(entry);
      if (parsed.success) opportunities.push(parsed.data);
    }
    if (body.data.length < PAGE_SIZE) break;
  }
  return opportunities;
}

/** Base units of the reward token Merkl distributes per day for a campaign, if it reports one. */
export function dailyRewardAmount(opportunity: MerklOpportunity, campaign: MerklCampaign): string | null {
  const entry = opportunity.rewardsRecord?.breakdowns?.find((item) => item?.campaignId === campaign.id);
  return entry?.amount ?? null;
}

import { db } from './db';
import { stripeConfiguration, stripeSnapshotSchema, type StripeSnapshot } from './stripe';
import { stripeMetrics } from './stripe-evidence';
import { socialConfiguration, socialSnapshotSchema, type SocialSnapshot } from './social';

/**
 * Aggregate-only TradeLink metrics for the PeakBot CRM bridge. Nothing here may emit customer IDs,
 * affiliate names/emails/codes/links, social post text/IDs or account IDs.
 */
export const PERIOD_DAYS = { day: 1, week: 7, month: 30 } as const;
export type Period = keyof typeof PERIOD_DAYS;
export const isPeriod = (value: string | null): value is Period =>
  value === 'day' || value === 'week' || value === 'month';

export type MetricSource =
  'stripe_snapshot' | 'daily_metric' | 'social_snapshot' | 'affiliate_leaderboard';

/**
 * Whether each source has been verified against the live system. All are false per the repo's
 * own docs: STRIPE.md ("required before reporting the integration as verified"), SOCIAL.md
 * ("does not claim ... a verified live sync"), AFFILIATE-EMAIL.md ("No live affiliate data
 * integration is claimed"); DailyMetric rows are manual entries. Flip only with evidence.
 */
export const SOURCE_VERIFIED: Record<MetricSource, boolean> = {
  stripe_snapshot: false,
  daily_metric: false,
  social_snapshot: false,
  affiliate_leaderboard: false,
};

export type Metric = {
  value: number | null;
  as_of: string | null;
  source: MetricSource;
  verified: boolean;
  reason?: string;
  detail?: Record<string, number | null>;
};

export type MetricInputs = {
  stripeScopeConfigured: boolean;
  stripeSnapshots: StripeSnapshot[];
  /** Stored rows that failed schema validation and were skipped. */
  stripeUnreadable?: number;
  dailyMetrics: {
    date: string;
    newSubs: number;
    churned: number;
    updatedAt: string;
  }[];
  social: Record<
    'x' | 'instagram',
    { configured: boolean; snapshots: SocialSnapshot[]; unreadable?: number } // newest first
  >;
  affiliate: {
    affiliates: number;
    referrals: number | null;
    asOf: string | null;
    held: number | null;
  };
};

const metric = (
  source: MetricSource,
  value: number | null,
  as_of: string | null,
  extra: { reason?: string; detail?: Record<string, number | null> } = {},
): Metric => ({
  value,
  as_of,
  source,
  verified: SOURCE_VERIFIED[source],
  ...(value === null ? { reason: extra.reason ?? 'No stored data.' } : {}),
  ...(extra.detail ? { detail: extra.detail } : {}),
});

export function periodWindow(period: Period, now: Date) {
  const days = PERIOD_DAYS[period];
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = new Date(today - (days - 1) * 86400000);
  return {
    start: start.toISOString(),
    end: now.toISOString(),
    startDate: start.toISOString().slice(0, 10),
    endDate: now.toISOString().slice(0, 10),
    days,
  };
}

function sumNullable(values: (number | null)[]) {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}

export function buildMetrics(period: Period, now: Date, input: MetricInputs) {
  const window = periodWindow(period, now);
  const inWindow = (date: string) => date >= window.startDate && date <= window.endDate;

  // Point-in-time billing state from the latest scoped Stripe snapshot.
  const latest = [...input.stripeSnapshots]
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
    .at(-1);
  const unreadable = 'Stored snapshots exist but none is readable (no readable snapshot).';
  const noStripe = input.stripeUnreadable
    ? unreadable
    : input.stripeScopeConfigured
      ? 'No Stripe snapshot has been stored for the configured TradeLink product scope.'
      : 'Stripe product scope (STRIPE_PRODUCT_IDS) is not configured; no scoped snapshot exists.';
  const stripePoint = (value: number | null | undefined, nullReason: string) =>
    latest
      ? metric('stripe_snapshot', value ?? null, latest.capturedAt, { reason: nullReason })
      : metric('stripe_snapshot', null, null, { reason: noStripe });

  // Flows: Stripe-derived when scoped snapshots exist (mirrors the workspace), else manual DailyMetric.
  let newSubscriptions: Metric;
  let cancellations: Metric;
  if (latest) {
    const days = stripeMetrics(input.stripeSnapshots).filter(
      (d) => inWindow(d.date) && d.newSubs !== null && d.churned !== null,
    );
    const asOf = days.length
      ? (input.stripeSnapshots.find((s) => s.capturedAt.startsWith(days.at(-1)!.date))
          ?.capturedAt ?? null)
      : null;
    const detail = { days_with_data: days.length, days_in_period: window.days };
    const reason =
      'No pair of consecutive-UTC-day Stripe snapshots in this period; movement cannot be observed.';
    newSubscriptions = metric('stripe_snapshot', sumNullable(days.map((d) => d.newSubs)), asOf, {
      reason,
      detail,
    });
    cancellations = metric('stripe_snapshot', sumNullable(days.map((d) => d.churned)), asOf, {
      reason,
      detail,
    });
  } else {
    const rows = input.dailyMetrics.filter((m) => inWindow(m.date));
    const asOf = rows.length
      ? rows
          .map((r) => r.updatedAt)
          .sort()
          .at(-1)!
      : null;
    const detail = { days_with_data: rows.length, days_in_period: window.days };
    const reason = 'No non-demo DailyMetric rows and no Stripe snapshots in this period.';
    newSubscriptions = metric(
      'daily_metric',
      rows.length ? rows.reduce((a, r) => a + r.newSubs, 0) : null,
      asOf,
      { reason, detail },
    );
    cancellations = metric(
      'daily_metric',
      rows.length ? rows.reduce((a, r) => a + r.churned, 0) : null,
      asOf,
      { reason, detail },
    );
  }

  const socialMetrics = (provider: 'x' | 'instagram') => {
    const { configured, snapshots, unreadable: skipped } = input.social[provider];
    const latestSocial = snapshots[0];
    if (!latestSocial) {
      const reason = skipped
        ? unreadable
        : configured
          ? 'No successful social sync has been stored for the configured account.'
          : 'Social account is not configured; no snapshot exists.';
      return {
        followers: metric('social_snapshot', null, null, { reason }),
        engagement: metric('social_snapshot', null, null, { reason }),
      };
    }
    const baseline = snapshots.find((s) => s.capturedAt < window.start);
    const followerChange =
      baseline && baseline.followers !== null && latestSocial.followers !== null
        ? latestSocial.followers - baseline.followers
        : null;
    const posts = latestSocial.posts.filter((p) => p.publishedAt >= window.start);
    const likes = sumNullable(posts.map((p) => p.likes));
    const comments = sumNullable(posts.map((p) => p.comments));
    const shares = sumNullable(posts.map((p) => p.shares));
    const views = sumNullable(posts.map((p) => p.views));
    const engagement = posts.length ? sumNullable([likes, comments, shares]) : null;
    return {
      followers: metric('social_snapshot', latestSocial.followers, latestSocial.capturedAt, {
        reason: 'The platform did not return a follower count in the latest snapshot.',
        detail: { change_in_period: followerChange },
      }),
      engagement: metric('social_snapshot', engagement, latestSocial.capturedAt, {
        reason: posts.length
          ? 'Sampled posts in this period have no public engagement counters.'
          : 'No sampled posts were published in this period.',
        detail: { posts_in_period: posts.length, likes, comments, shares, views },
      }),
    };
  };
  const x = socialMetrics('x');
  const instagram = socialMetrics('instagram');

  const affiliate = input.affiliate;
  const affiliateReferrals =
    affiliate.affiliates > 0 && affiliate.referrals !== null
      ? metric('affiliate_leaderboard', affiliate.referrals, affiliate.asOf, {
          detail: { affiliates_counted: affiliate.affiliates, affiliates_held: affiliate.held },
        })
      : metric('affiliate_leaderboard', null, null, {
          reason: 'No affiliate leaderboard snapshot has been imported.',
        });

  return {
    schema_version: 'crm-metrics/v1',
    product: 'TradeLink',
    period,
    window: { start: window.start, end: window.end, days: window.days },
    generated_at: now.toISOString(),
    metrics: {
      active_subscriptions: stripePoint(latest?.activeSubscriptions, 'Not present in snapshot.'),
      trialing_subscriptions: stripePoint(
        latest?.trialingSubscriptions,
        'Not present in snapshot.',
      ),
      gross_mrr_usd: stripePoint(
        latest?.grossMrr,
        'Gross MRR could not be computed for the latest snapshot (unsupported pricing).',
      ),
      new_subscriptions: newSubscriptions,
      cancellations,
      affiliate_referrals_total: affiliateReferrals,
      x_followers: x.followers,
      x_engagement: x.engagement,
      instagram_followers: instagram.followers,
      instagram_engagement: instagram.engagement,
    },
  };
}

// One malformed stored row must not take down every metric: skip it so that source degrades alone.
// Only the count and table are logged, never row content.
function parseRows<T>(
  rows: { data: unknown }[],
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  label: string,
) {
  const items = rows.flatMap((row) => {
    const parsed = schema.safeParse(row.data);
    return parsed.success ? [parsed.data as T] : [];
  });
  const unreadable = rows.length - items.length;
  if (unreadable) console.warn(`[crm-metrics] skipped ${unreadable} unreadable ${label} row(s)`);
  return { items, unreadable };
}

export async function loadMetricInputs(now = new Date()): Promise<MetricInputs> {
  const stripeConfig = stripeConfiguration();
  const social = async (provider: 'x' | 'instagram') => {
    const config = socialConfiguration(provider);
    const rows = config.accountId
      ? await db.socialSnapshot.findMany({
          where: { provider, accountId: config.accountId },
          orderBy: { date: 'desc' },
          take: 40,
        })
      : [];
    return {
      configured: !!config.accountId,
      ...(({ items, unreadable }) => ({ snapshots: items, unreadable }))(
        parseRows<SocialSnapshot>(rows, socialSnapshotSchema, `SocialSnapshot(${provider})`),
      ),
    };
  };
  const [stripeRows, dailyRows, x, instagram, affiliateAgg, affiliateReport] = await Promise.all([
    stripeConfig.scopeId
      ? // Newest 40 UTC-day rows (one per date): covers the 30-day window plus its baseline day
        // and always keeps the latest snapshot, however stale.
        db.stripeSnapshot
          .findMany({
            where: { scopeId: stripeConfig.scopeId },
            orderBy: { date: 'desc' },
            take: 40,
          })
          .then((rows) => rows.reverse())
      : Promise.resolve([]),
    db.dailyMetric.findMany({
      where: { isDemo: false, date: { gte: new Date(now.getTime() - 40 * 86400000) } },
      orderBy: { date: 'asc' },
    }),
    social('x'),
    social('instagram'),
    db.affiliateMailContact.aggregate({
      where: { eligible: true },
      _sum: { count: true },
      _count: { _all: true },
      _max: { snapshotAt: true },
    }),
    db.report.findUnique({ where: { id: 'peakbot-affiliate-reporting' } }),
  ]);
  const stripe = parseRows<StripeSnapshot>(stripeRows, stripeSnapshotSchema, 'StripeSnapshot');
  let held: number | null = null;
  try {
    const parsed = affiliateReport ? JSON.parse(affiliateReport.content) : null;
    held = typeof parsed?.held === 'number' ? parsed.held : null;
  } catch {
    held = null;
  }
  return {
    stripeScopeConfigured: !!stripeConfig.scopeId,
    stripeSnapshots: stripe.items,
    stripeUnreadable: stripe.unreadable,
    dailyMetrics: dailyRows.map((row) => ({
      date: row.date.toISOString().slice(0, 10),
      newSubs: row.newSubs,
      churned: row.churned,
      updatedAt: row.updatedAt.toISOString(),
    })),
    social: { x, instagram },
    affiliate: {
      affiliates: affiliateAgg._count._all,
      referrals: affiliateAgg._sum.count ?? null,
      asOf: affiliateAgg._max.snapshotAt?.toISOString() ?? null,
      held,
    },
  };
}

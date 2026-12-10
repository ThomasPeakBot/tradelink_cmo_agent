import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  stripe: [] as unknown[],
  daily: [] as unknown[],
  social: [] as unknown[],
  affiliate: { _sum: { count: null }, _count: { _all: 0 }, _max: { snapshotAt: null } } as unknown,
  report: null as unknown,
}));
vi.mock('@/lib/db', () => ({
  db: {
    stripeSnapshot: { findMany: vi.fn(async () => [...fake.stripe].reverse()) }, // newest first, as queried
    dailyMetric: { findMany: vi.fn(async () => fake.daily) },
    socialSnapshot: {
      findMany: vi.fn(async ({ where }: { where: { provider: string } }) =>
        (fake.social as { provider: string }[]).filter((r) => r.provider === where.provider),
      ),
    },
    affiliateMailContact: { aggregate: vi.fn(async () => fake.affiliate) },
    report: { findUnique: vi.fn(async () => fake.report) },
  },
}));
import { GET } from '../app/crm/v1/metrics/route';
import { db } from '@/lib/db';
import { canonicalQuery, resetReplayCache, sign } from '../lib/crm-bridge-auth';

const secret = 'crm-bridge-fixture-secret-with-32-plus-chars';
const NOW = new Date('2026-12-10T12:00:00Z');
const nowTs = () => String(Math.floor(Date.now() / 1000));
function signed(query = 'period=week', opts: { ts?: string; sig?: string } = {}) {
  const url = `https://cmo.example.invalid/crm/v1/metrics?${query}`;
  const ts = opts.ts ?? nowTs();
  const sig = opts.sig ?? sign(secret, ts, canonicalQuery(new URL(url)));
  return new Request(url, {
    headers: { 'X-PeakBot-Timestamp': ts, 'X-PeakBot-Signature': sig },
  });
}
const stripeSnap = (date: string, customerIds: string[], extra = {}) => ({
  data: {
    capturedAt: `${date}T04:00:00.000Z`,
    scopeId: 'will-be-ignored',
    productIds: ['prod_fixture'],
    customerIds,
    activeSubscriptions: customerIds.length,
    trialingSubscriptions: 2,
    pastDueSubscriptions: 1,
    grossMrr: customerIds.length * 49,
    paidInvoiceAmountMonthToDate: 100,
    paidInvoicesMonthToDate: 2,
    warnings: [],
    ...extra,
  },
});
const socialSnap = (
  provider: string,
  date: string,
  followers: number | null,
  posts: unknown[],
) => ({
  provider,
  data: {
    provider,
    accountId: '987654321',
    username: 'private_handle_fixture',
    capturedAt: `${date}T05:00:00.000Z`,
    followers,
    totalPosts: 10,
    posts,
    notes: ['note text fixture'],
  },
});
const post = (id: string, publishedAt: string, likes: number | null, comments: number | null) => ({
  id,
  text: 'SECRET POST TEXT fixture',
  publishedAt,
  likes,
  comments,
  shares: null,
  views: 1000,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetReplayCache();
  vi.stubEnv('CRM_METRICS_BRIDGE_ENABLED', 'true');
  vi.stubEnv('CRM_METRICS_BRIDGE_SECRET', secret);
  vi.stubEnv('STRIPE_PRODUCT_IDS', 'prod_fixture');
  vi.stubEnv('X_USER_ID', '987654321');
  vi.stubEnv('INSTAGRAM_USER_ID', '');
  fake.stripe = [];
  fake.daily = [];
  fake.social = [];
  fake.affiliate = { _sum: { count: null }, _count: { _all: 0 }, _max: { snapshotAt: null } };
  fake.report = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('feature flag', () => {
  it('returns 404 when the flag is unset or off, even with a valid signature', async () => {
    vi.stubEnv('CRM_METRICS_BRIDGE_ENABLED', '');
    expect((await GET(signed())).status).toBe(404);
    vi.stubEnv('CRM_METRICS_BRIDGE_ENABLED', 'false');
    expect((await GET(signed())).status).toBe(404);
  });
  it('returns 503 when enabled without a strong secret', async () => {
    vi.stubEnv('CRM_METRICS_BRIDGE_SECRET', 'short');
    expect((await GET(signed())).status).toBe(503);
  });
});

describe('signature', () => {
  it('accepts a valid signature', async () => {
    const res = await GET(signed());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
  it('rejects a wrong signature, a wrong secret, a tampered query and missing headers', async () => {
    expect((await GET(signed('period=week', { sig: 'ab'.repeat(32) }))).status).toBe(401);
    expect((await GET(signed('period=week', { sig: 'nothex' }))).status).toBe(401);
    const ts = nowTs();
    const other = sign('another-secret-that-is-also-32-characters-long', ts, 'period=week');
    expect((await GET(signed('period=week', { ts, sig: other }))).status).toBe(401);
    const forMonth = sign(secret, ts, 'period=month');
    const tampered = await GET(signed('period=week', { ts, sig: forMonth }));
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toEqual({ error: 'bad_signature' });
    const bare = await GET(new Request('https://cmo.example.invalid/crm/v1/metrics?period=week'));
    expect(bare.status).toBe(401);
  });
  it('rejects timestamps outside the 300 s skew window, either direction', async () => {
    const now = Math.floor(NOW.getTime() / 1000);
    for (const ts of [now - 301, now + 301]) {
      const res = await GET(signed('period=week', { ts: String(ts) }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'expired' });
    }
    expect((await GET(signed('period=week', { ts: String(now - 299) }))).status).toBe(200);
  });
  it('rejects a replayed request', async () => {
    const ts = nowTs();
    expect((await GET(signed('period=day', { ts }))).status).toBe(200);
    const again = await GET(signed('period=day', { ts }));
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual({ error: 'replayed' });
  });
  it('validates period only after authentication', async () => {
    expect((await GET(signed('period=year'))).status).toBe(400);
    expect((await GET(signed('period=week&extra=1'))).status).toBe(400);
    expect((await GET(signed('period=year', { sig: 'ab'.repeat(32) }))).status).toBe(401);
  });
});

describe('payload', () => {
  it('reports null with a reason, never zero, when nothing is stored', async () => {
    const body = await (await GET(signed())).json();
    expect(Object.keys(body.metrics).sort()).toEqual(
      [
        'active_subscriptions',
        'affiliate_referrals_total',
        'cancellations',
        'gross_mrr_usd',
        'instagram_engagement',
        'instagram_followers',
        'new_subscriptions',
        'trialing_subscriptions',
        'x_engagement',
        'x_followers',
      ].sort(),
    );
    for (const m of Object.values(body.metrics) as Record<string, unknown>[]) {
      expect(m.value).toBeNull();
      expect(typeof m.reason).toBe('string');
      expect(m.verified).toBe(false);
    }
  });

  it('aggregates stored data and never emits PII', async () => {
    fake.stripe = [
      stripeSnap('2026-12-08', ['cus_PII_A', 'cus_PII_B']),
      stripeSnap('2026-12-09', ['cus_PII_A', 'cus_PII_C', 'cus_PII_D']),
      stripeSnap('2026-12-10', ['cus_PII_C', 'cus_PII_D', 'cus_PII_E']),
    ];
    fake.social = [
      socialSnap('x', '2026-12-10', 1500, [
        post('111', '2026-12-09T10:00:00.000Z', 10, 2),
        post('112', '2026-12-01T10:00:00.000Z', 99, 9),
      ]),
      socialSnap('x', '2026-12-01', 1400, []),
    ];
    fake.affiliate = {
      _sum: { count: 42 },
      _count: { _all: 3 },
      _max: { snapshotAt: new Date('2026-12-10T03:00:00Z') },
    };
    fake.report = { content: JSON.stringify({ held: 1, imported: 3 }) };
    const res = await GET(signed('period=week'));
    const body = await res.json();
    const m = body.metrics;
    expect(body.period).toBe('week');
    expect(body.window).toEqual({
      start: '2026-12-04T00:00:00.000Z',
      end: '2026-12-10T12:00:00.000Z',
      days: 7,
    });
    expect(m.active_subscriptions).toMatchObject({
      value: 3,
      source: 'stripe_snapshot',
      verified: false,
      as_of: '2026-12-10T04:00:00.000Z',
    });
    expect(m.trialing_subscriptions.value).toBe(2);
    expect(m.gross_mrr_usd.value).toBe(147);
    // 12-08→09: +C +D, -B ; 12-09→10: +E, -A
    expect(m.new_subscriptions).toMatchObject({ value: 3, source: 'stripe_snapshot' });
    expect(m.cancellations).toMatchObject({ value: 2, source: 'stripe_snapshot' });
    expect(m.x_followers).toMatchObject({
      value: 1500,
      source: 'social_snapshot',
      detail: { change_in_period: 100 },
    });
    expect(m.x_engagement).toMatchObject({
      value: 12,
      detail: { posts_in_period: 1, likes: 10, comments: 2, shares: null, views: 1000 },
    });
    expect(m.instagram_followers.value).toBeNull();
    expect(m.affiliate_referrals_total).toMatchObject({
      value: 42,
      source: 'affiliate_leaderboard',
      detail: { affiliates_counted: 3, affiliates_held: 1 },
    });
    expect(db.stripeSnapshot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { date: 'desc' }, take: 40 }),
    );
    const text = JSON.stringify(body);
    for (const secretish of [
      'cus_',
      'SECRET POST',
      '987654321',
      'private_handle',
      'note text',
      '"111"',
      'prod_',
    ])
      expect(text).not.toContain(secretish);
  });

  it('skips a malformed stored snapshot instead of failing every metric', async () => {
    fake.stripe = [stripeSnap('2026-12-10', ['cus_PII_A'])];
    fake.social = [
      { provider: 'x', data: { provider: 'x', corrupted: true } },
      socialSnap('x', '2026-12-09', 900, []),
    ];
    const res = await GET(signed('period=day'));
    expect(res.status).toBe(200);
    const m = (await res.json()).metrics;
    expect(m.active_subscriptions.value).toBe(1);
    expect(m.x_followers).toMatchObject({ value: 900, as_of: '2026-12-09T05:00:00.000Z' });
  });

  it('says "no readable snapshot" when every stored row is malformed, logging only a count', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake.stripe = [{ data: { corrupted: 'cus_PII_LEAK' } }];
    fake.social = [{ provider: 'x', data: { provider: 'x', text: 'SECRET POST TEXT' } }];
    const m = (await (await GET(signed('period=day'))).json()).metrics;
    for (const key of ['active_subscriptions', 'gross_mrr_usd', 'x_followers', 'x_engagement']) {
      expect(m[key].value).toBeNull();
      expect(m[key].reason).toMatch(/no readable snapshot/);
    }
    expect(m.instagram_followers.reason).not.toMatch(/readable/);
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('skipped 1 unreadable StripeSnapshot row(s)');
    expect(logged).toContain('skipped 1 unreadable SocialSnapshot(x) row(s)');
    expect(logged).not.toMatch(/cus_|SECRET/);
    warn.mockRestore();
  });

  it('keeps a stored zero as zero but a missing count as null', async () => {
    fake.stripe = [stripeSnap('2026-12-10', [], { grossMrr: null })];
    const m = (await (await GET(signed('period=day'))).json()).metrics;
    expect(m.active_subscriptions.value).toBe(0);
    expect(m.gross_mrr_usd.value).toBeNull();
    expect(m.gross_mrr_usd.reason).toMatch(/Gross MRR/);
    expect(m.new_subscriptions.value).toBeNull();
    expect(m.new_subscriptions.reason).toMatch(/consecutive/);
  });

  it('falls back to non-demo DailyMetric flows when no Stripe snapshot exists', async () => {
    fake.daily = [
      {
        date: new Date('2026-12-02'),
        newSubs: 9,
        churned: 9,
        updatedAt: new Date('2026-12-02T01:00:00Z'),
      },
      {
        date: new Date('2026-12-09'),
        newSubs: 4,
        churned: 1,
        updatedAt: new Date('2026-12-09T01:00:00Z'),
      },
    ];
    const m = (await (await GET(signed('period=week'))).json()).metrics;
    expect(m.new_subscriptions).toMatchObject({
      value: 4,
      source: 'daily_metric',
      verified: false,
      as_of: '2026-12-09T01:00:00.000Z',
      detail: { days_with_data: 1, days_in_period: 7 },
    });
    expect(m.cancellations.value).toBe(1);
  });
});

# CRM metrics bridge

Read-only, aggregate-only endpoint that lets the PeakBot CRM scorecard pull TradeLink business metrics. It is **off by default** and nothing in this repository turns it on.

```
GET /crm/v1/metrics?period=day|week|month
```

Implementation: `app/crm/v1/metrics/route.ts`, `lib/crm-bridge-auth.ts`, `lib/crm-metrics.ts`. Tests: `tests/crm-metrics-bridge.test.ts`.

## Configuration

| Variable                     | Meaning                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `CRM_METRICS_BRIDGE_ENABLED` | `true` or `1` enables the route. Any other value, or unset: every request returns 404. |
| `CRM_METRICS_BRIDGE_SECRET`  | Shared HMAC secret, at least 32 characters. Enabled without it: 503 `not_configured`.  |

Neither variable has been set in any environment by this change.

## Authentication (HMAC-SHA256, PeakBot SEO bridge scheme)

Headers:

- `X-PeakBot-Timestamp`: unix seconds (integer).
- `X-PeakBot-Signature`: lowercase hex `HMAC-SHA256(secret, "{timestamp}." + canonical_query)`. Uppercase hex is also accepted.

A GET has no body, so the **canonical query string** stands in for the body: the request's query parameters sorted by key (then by value), serialized as `application/x-www-form-urlencoded` (`URLSearchParams.toString()`: `%XX` escapes, space as `+`), without the leading `?`. For every valid request this is exactly `period=day`, `period=week` or `period=month`, so the signed message is, for example, `1765380600.period=week`. The path and method are not signed.

Checks, in order: flag (404) → secret configured (503) → headers present (401 `missing_headers`) → `|now - timestamp| <= 300` s (401 `expired`) → constant-time signature compare (401 `bad_signature`) → replay (401 `replayed`) → period valid and no other parameters (400 `invalid_period`). The period is checked only after authentication.

Stripe snapshots are read newest-first, capped at 40 rows (one per UTC date), which covers the 30-day window plus its baseline day and always includes the latest snapshot.

Replay protection: each accepted signature is remembered until its timestamp leaves the 300 s window and is rejected if seen again. The cache is per process; a replica set larger than one could accept the same signature once per replica within that window. The response is read-only aggregates, so this is accepted. Clients must sign every request with a fresh timestamp (retries included).

Client example (Node):

```ts
const ts = Math.floor(Date.now() / 1000).toString();
const query = 'period=week';
const sig = createHmac('sha256', secret).update(`${ts}.${query}`).digest('hex');
await fetch(`${base}/crm/v1/metrics?${query}`, {
  headers: { 'X-PeakBot-Timestamp': ts, 'X-PeakBot-Signature': sig },
});
```

## Response contract

`200` with `Cache-Control: no-store`:

```ts
type Source = 'stripe_snapshot' | 'daily_metric' | 'social_snapshot' | 'affiliate_leaderboard';
type Metric = {
  value: number | null; // null means unknown, never zero
  as_of: string | null; // ISO-8601 capture time of the data behind the value
  source: Source;
  verified: boolean; // false unless the repo docs record a verified live source
  reason?: string; // present if and only if value is null
  detail?: Record<string, number | null>;
};
type Response = {
  schema_version: 'crm-metrics/v1';
  product: 'TradeLink';
  period: 'day' | 'week' | 'month';
  window: { start: string; end: string; days: 1 | 7 | 30 };
  generated_at: string;
  metrics: {
    active_subscriptions: Metric;
    trialing_subscriptions: Metric;
    gross_mrr_usd: Metric;
    new_subscriptions: Metric; // detail: days_with_data, days_in_period
    cancellations: Metric; // detail: days_with_data, days_in_period
    affiliate_referrals_total: Metric; // detail: affiliates_counted, affiliates_held
    x_followers: Metric; // detail: change_in_period
    x_engagement: Metric; // detail: posts_in_period, likes, comments, shares, views
    instagram_followers: Metric;
    instagram_engagement: Metric;
  };
};
```

Errors are `{ "error": "<code>" }` with 401, 400, 503 (`not_configured`, `metrics_unavailable`); a disabled bridge returns an empty 404.

### Period window

Rolling UTC calendar days ending now: `day` = today (UTC), `week` = today and the 6 days before, `month` = today and the 29 days before. `window.start` is 00:00 UTC of the first day; `window.end` is the request time.

### Metric definitions

- **active_subscriptions, trialing_subscriptions, gross_mrr_usd** (`stripe_snapshot`): point-in-time values from the latest stored Stripe snapshot for the configured `STRIPE_PRODUCT_IDS` scope, whatever the period. Definitions are in [STRIPE.md](STRIPE.md). Gross MRR is before discounts, refunds, credits and fees. Check `as_of` for staleness.
- **new_subscriptions, cancellations**: as stored. When scoped Stripe snapshots exist, these are the observed additions/removals in the paid-customer set between consecutive-UTC-day snapshots inside the window (`stripe_snapshot`; same rule as the workspace). They are not Stripe cancellation events, and missing days are not reconstructed (`detail.days_with_data`). With no Stripe snapshots, they sum the non-demo manual `DailyMetric` rows in the window (`daily_metric`). Demo rows are never used.
- **affiliate_referrals_total** (`affiliate_leaderboard`): the sum of the latest imported qualifying/active referral counts across affiliates currently in the leaderboard snapshot. This is a cumulative total, not a per-period number. `affiliates_held` is the number of affiliates in the last API report that were not stored (missing contact fields), so their counts are absent from the sum.
- **x_followers, instagram_followers** (`social_snapshot`): follower count in the latest snapshot. `change_in_period` is the change since the latest snapshot captured before `window.start` (null if there is none).
- **x_engagement, instagram_engagement** (`social_snapshot`): likes + comments + shares on sampled posts (latest snapshot, up to 50 posts) published inside the window, cumulative at capture time. Views are reported in `detail` only and are not added to the total. See [SOCIAL.md](SOCIAL.md) for sampling limits.

### Verification status

`verified` is `false` for every source today, because the repo's docs do not record a verified live source: STRIPE.md requires a successful live sync and reconciliation first, SOCIAL.md does not claim a verified live sync, AFFILIATE-EMAIL.md says no live affiliate integration is claimed, and `DailyMetric` rows are manual entries. Flip a source in `SOURCE_VERIFIED` (`lib/crm-metrics.ts`) only once its doc records verification.

### Privacy

Only aggregates leave the server. Not emitted: Stripe customer IDs, product IDs and scope IDs; affiliate names, emails, codes and links; social account IDs, usernames, post IDs, post text and notes. A test asserts this.

### Sample response (`period=week`, illustrative values)

```json
{
  "schema_version": "crm-metrics/v1",
  "product": "TradeLink",
  "period": "week",
  "window": {
    "start": "2026-12-04T00:00:00.000Z",
    "end": "2026-12-10T15:30:00.000Z",
    "days": 7
  },
  "generated_at": "2026-12-10T15:30:00.000Z",
  "metrics": {
    "active_subscriptions": {
      "value": 7,
      "as_of": "2026-12-10T09:00:12.000Z",
      "source": "stripe_snapshot",
      "verified": false
    },
    "trialing_subscriptions": {
      "value": 4,
      "as_of": "2026-12-10T09:00:12.000Z",
      "source": "stripe_snapshot",
      "verified": false
    },
    "gross_mrr_usd": {
      "value": 343,
      "as_of": "2026-12-10T09:00:12.000Z",
      "source": "stripe_snapshot",
      "verified": false
    },
    "new_subscriptions": {
      "value": 4,
      "as_of": "2026-12-10T09:00:12.000Z",
      "source": "stripe_snapshot",
      "verified": false,
      "detail": {
        "days_with_data": 2,
        "days_in_period": 7
      }
    },
    "cancellations": {
      "value": 1,
      "as_of": "2026-12-10T09:00:12.000Z",
      "source": "stripe_snapshot",
      "verified": false,
      "detail": {
        "days_with_data": 2,
        "days_in_period": 7
      }
    },
    "affiliate_referrals_total": {
      "value": 214,
      "as_of": "2026-12-10T09:00:00.000Z",
      "source": "affiliate_leaderboard",
      "verified": false,
      "detail": {
        "affiliates_counted": 37,
        "affiliates_held": 2
      }
    },
    "x_followers": {
      "value": 1520,
      "as_of": "2026-12-10T09:01:00.000Z",
      "source": "social_snapshot",
      "verified": false,
      "detail": {
        "change_in_period": 32
      }
    },
    "x_engagement": {
      "value": 77,
      "as_of": "2026-12-10T09:01:00.000Z",
      "source": "social_snapshot",
      "verified": false,
      "detail": {
        "posts_in_period": 2,
        "likes": 62,
        "comments": 9,
        "shares": 6,
        "views": 4900
      }
    },
    "instagram_followers": {
      "value": null,
      "as_of": null,
      "source": "social_snapshot",
      "verified": false,
      "reason": "Social account is not configured; no snapshot exists."
    },
    "instagram_engagement": {
      "value": null,
      "as_of": null,
      "source": "social_snapshot",
      "verified": false,
      "reason": "Social account is not configured; no snapshot exists."
    }
  }
}
```

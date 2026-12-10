import { expect, it, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ db: {} }));
// Force a flow day with no matching snapshot to exercise the defensive as_of fallback.
vi.mock('@/lib/stripe-evidence', () => ({
  stripeMetrics: () => [{ date: '2026-12-09', newSubs: 1, churned: 0 }],
}));
import { buildMetrics } from '../lib/crm-metrics';

it('returns a null as_of instead of throwing when no snapshot matches the flow date', () => {
  const out = buildMetrics('week', new Date('2026-12-10T12:00:00Z'), {
    stripeScopeConfigured: true,
    stripeSnapshots: [
      {
        capturedAt: '2026-12-10T04:00:00.000Z',
        scopeId: 's',
        productIds: [],
        customerIds: [],
        activeSubscriptions: 0,
        trialingSubscriptions: 0,
        pastDueSubscriptions: 0,
        grossMrr: 0,
        paidInvoiceAmountMonthToDate: 0,
        paidInvoicesMonthToDate: 0,
        warnings: [],
      },
    ],
    dailyMetrics: [],
    social: {
      x: { configured: false, snapshots: [] },
      instagram: { configured: false, snapshots: [] },
    },
    affiliate: { affiliates: 0, referrals: null, asOf: null, held: null },
  });
  expect(out.metrics.new_subscriptions).toMatchObject({ value: 1, as_of: null });
  expect(out.metrics.cancellations).toMatchObject({ value: 0, as_of: null });
});

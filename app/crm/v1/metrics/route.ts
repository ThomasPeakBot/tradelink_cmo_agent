import { NextResponse } from 'next/server';
import { bridgeEnabled, bridgeSecret, verifyRequest } from '@/lib/crm-bridge-auth';
import { buildMetrics, isPeriod, loadMetricInputs } from '@/lib/crm-metrics';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** GET /crm/v1/metrics?period=day|week|month — signed, aggregate-only. See docs/CRM_METRICS_BRIDGE.md. */
export async function GET(request: Request) {
  if (!bridgeEnabled()) return new NextResponse(null, { status: 404 });
  const secret = bridgeSecret();
  if (!secret) return json({ error: 'not_configured' }, 503);
  const auth = verifyRequest(request, secret);
  if (!auth.ok) return json({ error: auth.error }, 401);
  const params = new URL(request.url).searchParams;
  const period = params.get('period');
  if (
    !isPeriod(period) ||
    params.getAll('period').length !== 1 ||
    [...params.keys()].some((k) => k !== 'period')
  )
    return json({ error: 'invalid_period', allowed: ['day', 'week', 'month'] }, 400);
  try {
    const now = new Date();
    return json(buildMetrics(period, now, await loadMetricInputs(now)), 200);
  } catch {
    return json({ error: 'metrics_unavailable' }, 503);
  }
}

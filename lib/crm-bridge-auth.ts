import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC-SHA256 request signing for the PeakBot CRM metrics bridge (same scheme as the PeakBot SEO
 * bridge). Signed message: `${X-PeakBot-Timestamp}.${canonicalQuery}`; a GET has no body, so the
 * canonical query string stands in for it. See docs/CRM_METRICS_BRIDGE.md.
 */
export const SKEW_SECONDS = 300;
const MIN_SECRET_LENGTH = 32;
const MAX_REPLAY_ENTRIES = 10000;

export function bridgeEnabled(env: NodeJS.ProcessEnv = process.env) {
  const flag = env.CRM_METRICS_BRIDGE_ENABLED?.trim().toLowerCase();
  return flag === 'true' || flag === '1';
}

export function bridgeSecret(env: NodeJS.ProcessEnv = process.env) {
  const secret = env.CRM_METRICS_BRIDGE_SECRET?.trim();
  return secret && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

/** Query parameters sorted by key then value, form-encoded, without the leading `?`. */
export function canonicalQuery(url: URL) {
  const entries = [...url.searchParams.entries()].sort(([ak, av], [bk, bv]) =>
    ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
  );
  return new URLSearchParams(entries).toString();
}

export function sign(secret: string, timestamp: string, query: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${query}`).digest('hex');
}

// Per-instance replay cache: a signature is accepted once while its timestamp is inside the window.
const seen = new Map<string, number>();
export function resetReplayCache() {
  seen.clear();
}

export type AuthFailure = 'missing_headers' | 'expired' | 'bad_signature' | 'replayed';

export function verifyRequest(
  request: Request,
  secret: string,
  nowMs = Date.now(),
): { ok: true } | { ok: false; error: AuthFailure } {
  const timestamp = request.headers.get('x-peakbot-timestamp')?.trim() ?? '';
  const signature = request.headers.get('x-peakbot-signature')?.trim().toLowerCase() ?? '';
  if (!/^\d{1,12}$/.test(timestamp) || !signature) return { ok: false, error: 'missing_headers' };
  const now = Math.floor(nowMs / 1000);
  if (Math.abs(now - Number(timestamp)) > SKEW_SECONDS) return { ok: false, error: 'expired' };
  const expected = Buffer.from(
    sign(secret, timestamp, canonicalQuery(new URL(request.url))),
    'hex',
  );
  const supplied = /^[0-9a-f]{64}$/.test(signature) ? Buffer.from(signature, 'hex') : null;
  // Always run a constant-time compare of equal-length buffers, even for malformed input.
  const valid = timingSafeEqual(expected, supplied ?? Buffer.alloc(expected.length)) && !!supplied;
  if (!valid) return { ok: false, error: 'bad_signature' };
  for (const [key, expiry] of seen) if (expiry < now) seen.delete(key);
  if (seen.has(signature)) return { ok: false, error: 'replayed' };
  if (seen.size >= MAX_REPLAY_ENTRIES) seen.delete(seen.keys().next().value!);
  seen.set(signature, Number(timestamp) + SKEW_SECONDS);
  return { ok: true };
}

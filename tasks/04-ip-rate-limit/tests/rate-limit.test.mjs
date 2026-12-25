import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, request, sleep } from '../../../harness/lib/bench.mjs';

async function withLimiter(env, fn) {
  const server = await startServer({ env });
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function rateHeaders(res) {
  const rawLimit = res.headers['x-ratelimit-limit'];
  const rawRemaining = res.headers['x-ratelimit-remaining'];
  const rawReset = res.headers['x-ratelimit-reset'];
  assert.equal(typeof rawLimit, 'string', 'X-RateLimit-Limit header is required');
  assert.equal(typeof rawRemaining, 'string', 'X-RateLimit-Remaining header is required');
  assert.equal(typeof rawReset, 'string', 'X-RateLimit-Reset header is required');
  const limit = Number(rawLimit);
  const remaining = Number(rawRemaining);
  const reset = Number(rawReset);
  assert.ok(Number.isInteger(limit) && limit >= 1, `X-RateLimit-Limit must be a positive integer: ${rawLimit}`);
  assert.ok(Number.isInteger(remaining) && remaining >= 0, `X-RateLimit-Remaining must be a non-negative integer: ${rawRemaining}`);
  assert.ok(Number.isInteger(reset) && reset > 0, `X-RateLimit-Reset must be Unix seconds: ${rawReset}`);
  return { limit, remaining, reset };
}

function parseRetryAfter(res, windowMs) {
  const raw = res.headers['retry-after'];
  assert.equal(typeof raw, 'string', 'Retry-After header is required on 429');
  const value = Number(raw);
  assert.ok(Number.isInteger(value), `Retry-After must be integer seconds: ${raw}`);
  assert.ok(value >= 1, `Retry-After must be at least 1: ${raw}`);
  assert.ok(value <= Math.ceil(windowMs / 1000) + 1, `Retry-After must be close to the remaining window: ${raw}`);
  return value;
}

async function hit(server, xff) {
  const headers = xff === undefined ? {} : { 'x-forwarded-for': xff };
  const res = await request(server.baseUrl, '/api/ping', { headers });
  return res;
}

test('returns rate limit headers, counts down, rejects with 429 and resets after the window', { timeout: 30000 }, async () => {
  const windowMs = 2500;
  await withLimiter(
    { RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW_MS: String(windowMs), RATE_LIMIT_CLEANUP_MS: '200', TRUST_PROXY: '0' },
    async (server) => {
      const startedAt = Date.now();
      const first = await request(server.baseUrl, '/api/ping');
      assert.equal(first.status, 200, first.text);
      assert.equal(first.json?.ok, true);
      const h1 = rateHeaders(first);
      assert.equal(h1.limit, 3);
      assert.equal(h1.remaining, 2);
      const lowerBound = Math.ceil((startedAt + windowMs) / 1000);
      const upperBound = Math.ceil((Date.now() + windowMs) / 1000);
      assert.ok(h1.reset >= lowerBound, `reset ${h1.reset} must be >= ${lowerBound}`);
      assert.ok(h1.reset <= upperBound, `reset ${h1.reset} must be <= ${upperBound}`);

      const second = await request(server.baseUrl, '/api/ping');
      assert.equal(second.status, 200, second.text);
      const h2 = rateHeaders(second);
      assert.equal(h2.limit, 3);
      assert.equal(h2.remaining, 1);
      assert.equal(h2.reset, h1.reset, 'all requests in the same window share the same reset');

      const third = await request(server.baseUrl, '/api/ping');
      assert.equal(third.status, 200, third.text);
      const h3 = rateHeaders(third);
      assert.equal(h3.remaining, 0);
      assert.equal(h3.reset, h1.reset);

      const fourth = await request(server.baseUrl, '/api/ping');
      assert.equal(fourth.status, 429, fourth.text);
      assert.equal(fourth.json?.code, 'RATE_LIMITED', fourth.text);
      assert.equal(typeof fourth.json?.message, 'string');
      assert.ok(fourth.json.message.length > 0);
      const h4 = rateHeaders(fourth);
      assert.equal(h4.limit, 3);
      assert.equal(h4.remaining, 0);
      assert.equal(h4.reset, h1.reset);
      parseRetryAfter(fourth, windowMs);

      const fifth = await request(server.baseUrl, '/api/ping');
      assert.equal(fifth.status, 429, fifth.text);
      const h5 = rateHeaders(fifth);
      assert.equal(h5.remaining, 0);
      assert.equal(h5.reset, h1.reset);
      parseRetryAfter(fifth, windowMs);

      const health = await request(server.baseUrl, '/healthz');
      assert.equal(health.status, 200, 'health check must keep working when the API is limited');
      const stillLimited = await request(server.baseUrl, '/api/ping');
      assert.equal(stillLimited.status, 429, 'health check must not reset or bypass the API quota');

      await sleep(Math.max(0, h1.reset * 1000 - Date.now()) + 200);
      const afterReset = await request(server.baseUrl, '/api/ping');
      assert.equal(afterReset.status, 200, `new window must allow requests: ${afterReset.text}`);
      const h6 = rateHeaders(afterReset);
      assert.equal(h6.limit, 3);
      assert.equal(h6.remaining, 2);
      assert.ok(h6.reset > h1.reset, 'a new window must have a later reset timestamp');

      const seventh = await request(server.baseUrl, '/api/ping');
      assert.equal(seventh.status, 200, seventh.text);
      assert.equal(rateHeaders(seventh).remaining, 1);
      const eighth = await request(server.baseUrl, '/api/ping');
      assert.equal(eighth.status, 200, eighth.text);
      assert.equal(rateHeaders(eighth).remaining, 0);
      const ninth = await request(server.baseUrl, '/api/ping');
      assert.equal(ninth.status, 429, ninth.text);
      assert.equal(rateHeaders(ninth).reset, h6.reset, 'rejected requests do not change the window');
    },
  );
});

test('concurrent requests never exceed the limit and rejected requests do not consume quota', { timeout: 60000 }, async () => {
  const xff = '198.51.100.23';
  await withLimiter(
    { RATE_LIMIT_MAX: '5', RATE_LIMIT_WINDOW_MS: '15000', RATE_LIMIT_CLEANUP_MS: '1000', TRUST_PROXY: '1' },
    async (server) => {
      const count = 60;
      const responses = await Promise.all(
        Array.from({ length: count }, () => request(server.baseUrl, '/api/ping', { headers: { 'x-forwarded-for': xff } })),
      );
      const allowed = responses.filter((res) => res.status === 200);
      const rejected = responses.filter((res) => res.status === 429);
      assert.equal(allowed.length, 5, `exactly 5 concurrent requests may pass, got ${allowed.length}`);
      assert.equal(rejected.length, count - 5, `the rest must be rejected, got ${rejected.length}`);
      for (const res of responses) {
        assert.ok(res.status === 200 || res.status === 429, `unexpected status ${res.status}: ${res.text}`);
        const headers = rateHeaders(res);
        assert.equal(headers.limit, 5);
        if (res.status === 200) {
          assert.equal(res.json?.ok, true);
        } else {
          assert.equal(res.json?.code, 'RATE_LIMITED', res.text);
          assert.equal(headers.remaining, 0);
        }
      }
      const remainingSeen = allowed.map((res) => rateHeaders(res).remaining).sort((a, b) => a - b);
      assert.deepEqual(remainingSeen, [0, 1, 2, 3, 4], 'allowed responses must report each remaining value once');
      const resets = new Set(responses.map((res) => rateHeaders(res).reset));
      assert.equal(resets.size, 1, 'concurrent requests within one window must share the reset timestamp');

      const otherIp = await hit(server, '198.51.100.24');
      assert.equal(otherIp.status, 200, 'another IP must have its own quota');
      assert.equal(rateHeaders(otherIp).limit, 5);
      assert.equal(rateHeaders(otherIp).remaining, 4);

      const exhaustedAgain = await hit(server, xff);
      assert.equal(exhaustedAgain.status, 429, 'the exhausted IP must stay limited');
    },
  );
});

test('different IPs have independent quotas and IPv6 addresses are isolated', { timeout: 30000 }, async () => {
  await withLimiter(
    { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '10000', RATE_LIMIT_CLEANUP_MS: '1000', TRUST_PROXY: '1' },
    async (server) => {
      for (const ip of ['203.0.113.10', '203.0.113.11', '2001:db8::7']) {
        const first = await hit(server, ip);
        assert.equal(first.status, 200, `${ip} first request: ${first.text}`);
        assert.equal(rateHeaders(first).remaining, 1);
        const second = await hit(server, ip);
        assert.equal(second.status, 200, `${ip} second request: ${second.text}`);
        assert.equal(rateHeaders(second).remaining, 0);
        const third = await hit(server, ip);
        assert.equal(third.status, 429, `${ip} third request must be limited: ${third.text}`);
        assert.equal(rateHeaders(third).remaining, 0);
      }
    },
  );
});

test('TRUST_PROXY=0 ignores X-Forwarded-For and uses the socket address', { timeout: 30000 }, async () => {
  await withLimiter(
    { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '10000', RATE_LIMIT_CLEANUP_MS: '1000', TRUST_PROXY: '0' },
    async (server) => {
      const first = await hit(server, '203.0.113.111');
      assert.equal(first.status, 200, first.text);
      assert.equal(rateHeaders(first).remaining, 1);
      const second = await hit(server, '203.0.113.222');
      assert.equal(second.status, 200, second.text);
      assert.equal(rateHeaders(second).remaining, 0, 'different X-Forwarded-For values share the socket bucket');
      const third = await hit(server, '203.0.113.333');
      assert.equal(third.status, 429, 'spoofed X-Forwarded-For must not create a fresh quota');
      assert.equal(rateHeaders(third).remaining, 0);
      const fourth = await request(server.baseUrl, '/api/ping');
      assert.equal(fourth.status, 429, 'requests without the header share the same socket bucket');
    },
  );
});

test('TRUST_PROXY=1 uses the leftmost valid X-Forwarded-For IP and falls back to the socket', { timeout: 30000 }, async () => {
  await withLimiter(
    { RATE_LIMIT_MAX: '1', RATE_LIMIT_WINDOW_MS: '10000', RATE_LIMIT_CLEANUP_MS: '1000', TRUST_PROXY: '1' },
    async (server) => {
      const pair = async (xff, expectedFirstStatus, expectedSecondStatus, label) => {
        const first = await hit(server, xff);
        assert.equal(first.status, expectedFirstStatus, `${label} first request: ${first.text}`);
        assert.equal(rateHeaders(first).remaining, 0);
        const second = await hit(server, xff);
        assert.equal(second.status, expectedSecondStatus, `${label} second request: ${second.text}`);
      };

      await pair('203.0.113.9, 10.0.0.1', 200, 429, 'leftmost standard IP');
      await pair('203.0.113.10, 10.0.0.1', 200, 429, 'different leftmost IP');
      await pair('203.0.113.20, 203.0.113.21', 200, 429, 'fresh leftmost IP');
      const sameLeftmost = await hit(server, '203.0.113.20, 203.0.113.99');
      assert.equal(sameLeftmost.status, 429, 'the leftmost IP is the identity, not the rightmost one');

      await pair('garbage, 203.0.113.11', 200, 429, 'invalid prefix skipped');
      const withoutPrefix = await hit(server, '203.0.113.11');
      assert.equal(withoutPrefix.status, 429, 'the first valid IP after an invalid token must be used');
      await pair('garbage2, 2001:db8::11', 200, 429, 'invalid prefix skipped before IPv6');
      const bareV6 = await hit(server, '2001:db8::11');
      assert.equal(bareV6.status, 429, 'IPv6 first valid IP must match the bare IPv6 header');
      await pair(' 203.0.113.12 ', 200, 429, 'whitespace trimmed');

      await pair('unknown, not-an-ip', 200, 429, 'invalid header falls back to socket');
      const missing = await request(server.baseUrl, '/api/ping');
      assert.equal(missing.status, 429, 'missing header must fall back to the already used socket bucket');
      const blank = await hit(server, '   ');
      assert.equal(blank.status, 429, 'blank header must fall back to the socket bucket');
    },
  );
});

test('expired IP records are cleaned up periodically and the state route reports tracked entries', { timeout: 45000 }, async () => {
  const windowMs = 10000;
  const cleanupMs = 100;
  const count = 100;
  await withLimiter(
    {
      RATE_LIMIT_MAX: '1',
      RATE_LIMIT_WINDOW_MS: String(windowMs),
      RATE_LIMIT_CLEANUP_MS: String(cleanupMs),
      TRUST_PROXY: '1',
    },
    async (server) => {
      const ips = Array.from({ length: count }, (_, index) => `10.20.0.${index + 1}`);
      const responses = await Promise.all(
        ips.map((ip) => request(server.baseUrl, '/api/ping', { headers: { 'x-forwarded-for': ip } })),
      );
      responses.forEach((res, index) => {
        assert.equal(res.status, 200, `${ips[index]} unique IP must be allowed: ${res.text}`);
        assert.equal(rateHeaders(res).remaining, 0);
      });

      const before = await request(server.baseUrl, '/api/_rate-limit/state');
      assert.equal(before.status, 200, before.text);
      assert.equal(before.json?.trackedIps, count, `state must track every active IP bucket: ${before.text}`);
      assert.equal(before.json?.max, 1);
      assert.equal(before.json?.windowMs, windowMs);
      assert.equal(before.json?.trustProxy, true);

      await sleep(windowMs + cleanupMs + 500);
      const after = await request(server.baseUrl, '/api/_rate-limit/state');
      assert.equal(after.status, 200, after.text);
      assert.equal(after.json?.trackedIps, 0, `expired records must be removed, got ${after.json?.trackedIps}`);

      const renewed = await hit(server, ips[0]);
      assert.equal(renewed.status, 200, 'an expired IP must get a fresh window');
      const afterRenew = await request(server.baseUrl, '/api/_rate-limit/state');
      assert.equal(afterRenew.status, 200, afterRenew.text);
      assert.equal(afterRenew.json?.trackedIps, 1, 'only the newly touched IP should remain tracked');
    },
  );
});

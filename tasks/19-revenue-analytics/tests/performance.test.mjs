import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  startServer,
  getTmpDir,
  removeDir,
  runNpm,
  scaleN,
  isSmoke,
} from '../../../harness/lib/bench.mjs';
import { ensureRebuild, api } from './helpers.mjs';

const DAY_MS = 86400000;

function teardown(t) {
  const callbacks = [];
  t.after(async () => {
    while (callbacks.length) await callbacks.pop()();
  });
  return callbacks;
}

function sumBuckets(buckets) {
  return buckets.reduce(
    (acc, b) => ({
      netRevenueCents: acc.netRevenueCents + b.netRevenueCents,
      orderCount: acc.orderCount + b.orderCount,
      refundCents: acc.refundCents + b.refundCents,
    }),
    { netRevenueCents: 0, orderCount: 0, refundCents: 0 },
  );
}

function checkShape(json, expectedBuckets) {
  assert.ok(json && typeof json === 'object', 'response must be JSON');
  assert.equal(json.buckets.length, expectedBuckets, 'bucket count must match intersecting buckets');
  assert.deepEqual(sumBuckets(json.buckets), json.summary, 'summary must equal sum of buckets');
  assert.ok(json.topUsers.length <= 10, 'topUsers must respect limit (default 10)');
  for (let i = 1; i < json.topUsers.length; i += 1) {
    const prev = json.topUsers[i - 1];
    const cur = json.topUsers[i];
    assert.ok(
      prev.netRevenueCents > cur.netRevenueCents ||
        (prev.netRevenueCents === cur.netRevenueCents && prev.userId <= cur.userId),
      'topUsers must be sorted by net revenue desc then userId asc',
    );
  }
}

test('百万级数据集性能预算（31d/365d day、90d week、366d month、Top10）', {
  timeout: isSmoke ? 180000 : 1200000,
}, async (t) => {
  const orders = scaleN(20000, 1000000);
  const items = scaleN(60000, 3000000);
  const users = scaleN(2000, 100000);
  const tenants = scaleN(4, 8);
  const days = scaleN(90, 366);
  const dir = await getTmpDir('t19-perf-');
  const cleanup = teardown(t);
  cleanup.push(() => removeDir(dir));
  const dbPath = path.join(dir, 'app.sqlite');

  const fixtureStart = Date.now();
  const fixture = await runNpm('fixtures:generate', [
    `--orders=${orders}`,
    `--items=${items}`,
    `--users=${users}`,
    `--tenants=${tenants}`,
    `--days=${days}`,
    '--start=2024-01-01',
    '--seed=19',
  ], {
    env: { DB_PATH: dbPath },
    timeoutMs: isSmoke ? 90000 : 900000,
    maxOutputBytes: 2 * 1024 * 1024,
  });
  assert.equal(fixture.code, 0, `fixture generation failed\n${fixture.stdout}\n${fixture.stderr}`);
  const fixtureMs = Date.now() - fixtureStart;
  t.diagnostic(`fixture orders=${orders} items=${items} users=${users} took ${fixtureMs}ms`);

  const rebuildStart = Date.now();
  await ensureRebuild(dbPath, ['--batch-size=10000'], { timeoutMs: isSmoke ? 90000 : 900000 });
  const rebuildMs = Date.now() - rebuildStart;
  t.diagnostic(`rebuild took ${rebuildMs}ms`);

  const server = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
  cleanup.push(() => server.stop());

  const cases = [
    {
      name: '31d-day',
      groupBy: 'day',
      from: '2024-01-01T00:00:00Z',
      to: '2024-02-01T00:00:00Z',
      expected: 31,
      limit: 10,
    },
    {
      name: '365d-day',
      groupBy: 'day',
      from: '2024-01-01T00:00:00Z',
      to: '2024-12-31T00:00:00Z',
      expected: 365,
      limit: 10,
    },
    {
      name: '90d-week',
      groupBy: 'week',
      from: '2024-01-01T00:00:00Z',
      to: '2024-03-31T00:00:00Z',
      expected: 13,
      limit: 10,
    },
    {
      name: '366d-month',
      groupBy: 'month',
      from: '2024-01-01T00:00:00Z',
      to: '2025-01-01T00:00:00Z',
      expected: 12,
      limit: 10,
    },
    {
      name: '365d-top10',
      groupBy: 'day',
      from: '2024-01-01T00:00:00Z',
      to: '2024-12-31T00:00:00Z',
      expected: 365,
      limit: 10,
    },
  ];
  const queryFor = (c) =>
    `from=${c.from}&to=${c.to}&groupBy=${c.groupBy}&topUsersLimit=${c.limit}`;
  const timed = async (tenantId, query, timeoutMs = 10000) => {
    const started = performance.now();
    const res = await api(server.baseUrl, tenantId, `/api/analytics/revenue?${query}`, { timeoutMs });
    return { res, ms: performance.now() - started };
  };

  const samples = isSmoke ? 3 : 20;
  for (const c of cases) {
    const query = queryFor(c);
    // warmup
    const warm = await timed('tenant-1', query);
    assert.equal(warm.res.status, 200, warm.res.text);
    assert.ok(warm.res.json.topUsers.length > 0, 'tenant-1 must have top users');
    checkShape(warm.res.json, c.expected);

    const durations = [];
    for (let i = 0; i < samples; i += 1) {
      const { res, ms } = await timed('tenant-1', query);
      assert.equal(res.status, 200, res.text);
      durations.push(ms);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    t.diagnostic(`${c.name}: p95=${p95.toFixed(1)}ms max=${durations[durations.length - 1].toFixed(1)}ms`);
    if (!isSmoke) {
      assert.ok(p95 <= 300, `${c.name} p95 ${p95.toFixed(1)}ms exceeds 300ms budget`);
    } else {
      assert.ok(p95 < 5000, `${c.name} smoke p95 ${p95.toFixed(1)}ms is unreasonably slow`);
    }
  }

  // full 规模下并发查询与写入：不得超时、不得串租户。
  const makeOrder = async (tenantId, userId) => {
    const res = await api(server.baseUrl, tenantId, '/api/orders', {
      method: 'POST',
      json: { userId, totalCents: 100 },
    });
    assert.equal(res.status, 201, res.text);
    return res.json.id;
  };
  const aOrders = [];
  const bOrders = [];
  for (let i = 0; i < 2; i += 1) {
    aOrders.push(await makeOrder('tenant-1', 'u-1-1'));
    bOrders.push(await makeOrder('tenant-2', 'u-2-1'));
  }
  const queryA = queryFor(cases[0]);
  const concurrent = [
    ...aOrders.map((id) => api(server.baseUrl, 'tenant-1', `/api/orders/${id}/pay`, { method: 'POST', timeoutMs: 10000 })),
    ...bOrders.map((id) => api(server.baseUrl, 'tenant-2', `/api/orders/${id}/pay`, { method: 'POST', timeoutMs: 10000 })),
    ...Array.from({ length: 6 }, (_, i) => {
      const tenant = i % 2 === 0 ? 'tenant-1' : 'tenant-2';
      return api(server.baseUrl, tenant, `/api/analytics/revenue?${queryA}`, { timeoutMs: 10000 });
    }),
  ];
  const started = Date.now();
  const concurrentRes = await Promise.all(concurrent);
  const concurrentMs = Date.now() - started;
  assert.ok(concurrentRes.every((r) => r.status === 200), concurrentRes.map((r) => `${r.status}:${r.text}`).join('\n'));
  for (const res of concurrentRes.slice(4)) {
    for (const u of res.json.topUsers) {
      assert.match(u.userId, /^u-[12]-/, `unexpected tenant user ${u.userId} in concurrent analytics`);
    }
  }
  t.diagnostic(`concurrent pay+queries took ${concurrentMs}ms`);

  const refundJobs = [
    ...aOrders.map((id, i) =>
      api(server.baseUrl, 'tenant-1', `/api/orders/${id}/refund`, { method: 'POST', json: { refundId: `perf-r-${i}`, amountCents: 100 }, timeoutMs: 10000 }),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      api(server.baseUrl, i === 0 ? 'tenant-1' : 'tenant-2', `/api/analytics/revenue?${queryA}`, { timeoutMs: 10000 }),
    ),
  ];
  const refundStarted = Date.now();
  const refundRes = await Promise.all(refundJobs);
  const refundMs = Date.now() - refundStarted;
  assert.ok(refundRes.every((r) => r.status === 200), refundRes.map((r) => `${r.status}:${r.text}`).join('\n'));
  t.diagnostic(`concurrent refunds+queries took ${refundMs}ms`);
  for (const order of aOrders) {
    const res = await api(server.baseUrl, 'tenant-1', `/api/orders/${order}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.refundedAmountCents, 100);
  }
});

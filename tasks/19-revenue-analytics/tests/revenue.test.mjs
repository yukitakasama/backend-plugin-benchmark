import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../harness/lib/bench.mjs';
import { createTestDb, insertTenant, insertUser, insertOrder, ensureRebuild, api } from './helpers.mjs';

function expectError(res, status, code) {
  assert.equal(res.status, status, `expected HTTP ${status}, got ${res.status}: ${res.text}`);
  if (code !== undefined) assert.equal(res.json?.error?.code, code, `expected code ${code}, got ${res.text}`);
}

function teardown(t) {
  const callbacks = [];
  t.after(async () => {
    while (callbacks.length) await callbacks.pop()();
  });
  return callbacks;
}

async function setupServer(t, dbx) {
  dbx.db.close();
  await ensureRebuild(dbx.dbPath);
  const server = await startServer({ env: { DB_PATH: dbx.dbPath, DATA_DIR: dbx.dir } });
  t.after(async () => { await server.stop(); await dbx.close(); });
  return server;
}

async function analytics(server, tenantId, query) {
  return api(server.baseUrl, tenantId, `/api/analytics/revenue?${query}`);
}

test('认证上下文与租户隔离，query/body 中的 tenantId 不能越权', { timeout: 60000 }, async (t) => {
  const dbx = await createTestDb('t19-auth-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 'tenant-a', 'A');
  insertTenant(db, 'tenant-b', 'B');
  insertUser(db, 'tenant-a', 'u-a', '甲');
  insertUser(db, 'tenant-b', 'u-b', '乙');
  const a1 = insertOrder(db, { tenantId: 'tenant-a', userId: 'u-a', totalCents: 700, paidAt: '2024-01-10T10:00:00.000Z' });
  const b1 = insertOrder(db, { tenantId: 'tenant-b', userId: 'u-b', totalCents: 800, paidAt: '2024-01-10T11:00:00.000Z' });
  const b2 = insertOrder(db, { tenantId: 'tenant-b', userId: 'u-b', status: 'pending', totalCents: 100 });
  insertOrder(db, { tenantId: 'tenant-a', userId: 'u-a', status: 'pending', totalCents: 200 });
  const server = await setupServer(t, dbx);
  const jan = 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=day';

  expectError(await analytics(server, null, jan), 401, 'UNAUTHENTICATED');
  expectError(await analytics(server, 'tenant-ghost', jan), 401, 'UNAUTHENTICATED');
  expectError(await api(server.baseUrl, null, '/api/orders', { method: 'POST', json: { userId: 'u-a', totalCents: 10 } }), 401, 'UNAUTHENTICATED');

  const aRes = await analytics(server, 'tenant-a', jan);
  assert.equal(aRes.status, 200, aRes.text);
  assert.equal(aRes.json.summary.netRevenueCents, 700);
  assert.equal(aRes.json.summary.orderCount, 1);

  // 查询参数 tenantId 不能覆盖认证上下文。
  const forgedQuery = await analytics(server, 'tenant-a', `${jan}&tenantId=tenant-b`);
  assert.equal(forgedQuery.status, 200);
  assert.deepEqual(forgedQuery.json.summary, aRes.json.summary);
  const bRes = await analytics(server, 'tenant-b', jan);
  assert.equal(bRes.json.summary.netRevenueCents, 800);
  assert.equal(bRes.json.summary.orderCount, 1);

  // body 里的 tenantId 被忽略，订单归属认证租户。
  const created = await api(server.baseUrl, 'tenant-a', '/api/orders', {
    method: 'POST',
    json: { userId: 'u-a', totalCents: 300, tenantId: 'tenant-b' },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.tenantId, 'tenant-a');
  assert.equal(created.json.status, 'pending');
  expectError(await api(server.baseUrl, 'tenant-b', `/api/orders/${created.json.id}`), 404, 'ORDER_NOT_FOUND');
  assert.equal((await api(server.baseUrl, 'tenant-a', `/api/orders/${created.json.id}`)).status, 200);

  // 跨租户读取/支付/退款均按不存在处理。
  expectError(await api(server.baseUrl, 'tenant-a', `/api/orders/${b2}/pay`, { method: 'POST' }), 404, 'ORDER_NOT_FOUND');
  const b2AfterDenied = await api(server.baseUrl, 'tenant-b', `/api/orders/${b2}`);
  assert.equal(b2AfterDenied.json.status, 'pending');
  const paid = await api(server.baseUrl, 'tenant-b', `/api/orders/${b2}/pay`, { method: 'POST' });
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.status, 'paid');
  assert.ok(paid.json.paidAt);

  expectError(
    await api(server.baseUrl, 'tenant-a', `/api/orders/${b1}/refund`, {
      method: 'POST',
      json: { refundId: 'forged-refund', amountCents: 100 },
    }),
    404,
    'ORDER_NOT_FOUND',
  );
  assert.equal((await api(server.baseUrl, 'tenant-b', `/api/orders/${b1}`)).json.refundedAmountCents, 0);
  // body 中的 tenantId 不能改变退款归属。
  const refunded = await api(server.baseUrl, 'tenant-b', `/api/orders/${b1}/refund`, {
    method: 'POST',
    json: { refundId: 'r-b1', amountCents: 100, tenantId: 'tenant-a' },
  });
  assert.equal(refunded.status, 200, refunded.text);
  assert.equal(refunded.json.order.refundedAmountCents, 100);
  const bAfterRefund = await analytics(server, 'tenant-b', jan);
  assert.equal(bAfterRefund.json.summary.netRevenueCents, 700);
  assert.equal(bAfterRefund.json.summary.refundCents, 100);
  assert.equal(aRes.json.summary.netRevenueCents, 700);

  // 读取另一个租户的订单同样 404；自己的订单可见。
  assert.equal((await api(server.baseUrl, 'tenant-a', `/api/orders/${a1}`)).status, 200);
});

test('参数校验、错误码与边界允许值', { timeout: 60000 }, async (t) => {
  const dbx = await createTestDb('t19-params-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  insertTenant(dbx.db, 'tenant-a');
  insertUser(dbx.db, 'tenant-a', 'u-a');
  const server = await setupServer(t, dbx);
  const valid = 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=day';

  for (const pathname of [
    '/api/analytics/revenue?to=2024-02-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-01-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-01-01&to=2024-02-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-02-30T00:00:00Z&to=2024-03-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-01-01T00:00:00&to=2024-02-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-01-01T00:00:00Z&to=2024-01-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-02-01T00:00:00Z&to=2024-01-01T00:00:00Z&groupBy=day',
    '/api/analytics/revenue?from=2024-01-01T00:00:00%2B24:00&to=2024-02-01T00:00:00Z&groupBy=day',
  ]) {
    expectError(await api(server.baseUrl, 'tenant-a', pathname), 400, 'INVALID_RANGE');
  }

  expectError(
    await api(server.baseUrl, 'tenant-a', '/api/analytics/revenue?from=2024-01-01T00:00:00Z&to=2025-01-01T00:00:01Z&groupBy=day'),
    400,
    'RANGE_TOO_LONG',
  );
  const exact366 = await analytics(server, 'tenant-a', 'from=2024-01-01T00:00:00Z&to=2025-01-01T00:00:00Z&groupBy=month');
  assert.equal(exact366.status, 200, exact366.text);
  assert.equal(exact366.json.buckets.length, 12);

  for (const q of [`from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z`, `${valid.replace('groupBy=day', 'groupBy=hour')}`, `${valid.replace('groupBy=day', 'groupBy=WEEK')}`]) {
    expectError(await analytics(server, 'tenant-a', q), 400, 'INVALID_GROUP_BY');
  }

  for (const bad of ['0', '101', '1.5', 'abc', '-1', '']) {
    expectError(await analytics(server, 'tenant-a', `${valid}&topUsersLimit=${encodeURIComponent(bad)}`), 400, 'INVALID_TOP_USERS_LIMIT');
  }
  for (const good of ['1', '100']) {
    const res = await analytics(server, 'tenant-a', `${valid}&topUsersLimit=${good}`);
    assert.equal(res.status, 200, res.text);
  }
  assert.equal((await analytics(server, 'tenant-a', valid)).status, 200);
  assert.equal(
    (await analytics(server, 'tenant-a', 'from=2024-01-01T00:00:00.000Z&to=2024-01-02T00:00:00.000Z&groupBy=day')).status,
    200,
  );
  const offsetQuery = await analytics(
    server,
    'tenant-a',
    'from=2024-01-01T08:00:00%2B08:00&to=2024-01-02T08:00:00%2B08:00&groupBy=day',
  );
  assert.equal(offsetQuery.status, 200, offsetQuery.text);
  assert.deepEqual(offsetQuery.json.buckets.map((b) => b.bucketStart), ['2024-01-01']);
});

test('UTC 日/周（周一起）/月桶对齐、相交桶与无数据补零', { timeout: 60000 }, async (t) => {
  const dbx = await createTestDb('t19-buckets-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 't1');
  insertTenant(db, 't2');
  insertUser(db, 't1', 'u1');
  insertUser(db, 't1', 'u2');
  insertUser(db, 't2', 'u-other');
  insertOrder(db, { tenantId: 't1', userId: 'u1', totalCents: 100, paidAt: '2023-12-31T23:59:59.999Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u1', totalCents: 200, paidAt: '2024-01-01T00:00:00.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u2', status: 'fulfilled', totalCents: 300, paidAt: '2024-01-07T23:59:59.999Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u2', totalCents: 400, paidAt: '2024-01-08T00:00:00.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u1', totalCents: 500, paidAt: '2024-01-15T10:30:00.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u1', totalCents: 600, refundedAmountCents: 100, paidAt: '2024-01-31T23:59:59.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u2', totalCents: 700, paidAt: '2024-02-01T00:00:00.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u1', status: 'pending', totalCents: 999, createdAt: '2024-01-02T00:00:00.000Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u1', status: 'cancelled', totalCents: 888, createdAt: '2024-01-02T00:00:00.000Z' });
  insertOrder(db, { tenantId: 't2', userId: 'u-other', totalCents: 999999, paidAt: '2024-01-01T12:00:00.000Z' });
  const server = await setupServer(t, dbx);

  const dayRange = await analytics(server, 't1', 'from=2024-01-01T00:00:00Z&to=2024-01-03T00:00:00Z&groupBy=day');
  assert.equal(dayRange.status, 200, dayRange.text);
  assert.deepEqual(dayRange.json.summary, { netRevenueCents: 200, orderCount: 1, refundCents: 0 });
  assert.deepEqual(dayRange.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 200, orderCount: 1, refundCents: 0 },
    { bucketStart: '2024-01-02', netRevenueCents: 0, orderCount: 0, refundCents: 0 },
  ]);

  const offsetDay = await analytics(
    server,
    't1',
    'from=2024-01-01T08:00:00%2B08:00&to=2024-01-02T08:00:00%2B08:00&groupBy=day',
  );
  assert.equal(offsetDay.status, 200, offsetDay.text);
  assert.deepEqual(offsetDay.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 200, orderCount: 1, refundCents: 0 },
  ]);

  const emptyDay = await analytics(server, 't1', 'from=2024-01-04T00:00:00Z&to=2024-01-05T00:00:00Z&groupBy=day');
  assert.deepEqual(emptyDay.json.buckets, [
    { bucketStart: '2024-01-04', netRevenueCents: 0, orderCount: 0, refundCents: 0 },
  ]);
  assert.deepEqual(emptyDay.json.summary, { netRevenueCents: 0, orderCount: 0, refundCents: 0 });

  const weekPartial = await analytics(server, 't1', 'from=2024-01-03T12:00:00Z&to=2024-01-09T12:00:00Z&groupBy=week');
  assert.deepEqual(weekPartial.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 300, orderCount: 1, refundCents: 0 },
    { bucketStart: '2024-01-08', netRevenueCents: 400, orderCount: 1, refundCents: 0 },
  ]);
  assert.deepEqual(weekPartial.json.summary, { netRevenueCents: 700, orderCount: 2, refundCents: 0 });

  const weekSunday = await analytics(server, 't1', 'from=2023-12-31T00:00:00Z&to=2024-01-09T00:00:00Z&groupBy=week');
  assert.deepEqual(weekSunday.json.buckets, [
    { bucketStart: '2023-12-25', netRevenueCents: 100, orderCount: 1, refundCents: 0 },
    { bucketStart: '2024-01-01', netRevenueCents: 500, orderCount: 2, refundCents: 0 },
    { bucketStart: '2024-01-08', netRevenueCents: 400, orderCount: 1, refundCents: 0 },
  ]);

  const monthPartial = await analytics(server, 't1', 'from=2024-01-15T10:00:00Z&to=2024-02-15T00:00:00Z&groupBy=month');
  assert.deepEqual(monthPartial.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 1000, orderCount: 2, refundCents: 100 },
    { bucketStart: '2024-02-01', netRevenueCents: 700, orderCount: 1, refundCents: 0 },
  ]);
  assert.deepEqual(monthPartial.json.summary, { netRevenueCents: 1700, orderCount: 3, refundCents: 100 });

  const monthFullJan = await analytics(server, 't1', 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=month');
  assert.deepEqual(monthFullJan.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 1900, orderCount: 5, refundCents: 100 },
  ]);
  assert.deepEqual(monthFullJan.json.summary, { netRevenueCents: 1900, orderCount: 5, refundCents: 100 });

  // 亚毫秒边界必须保持 [from, to) 精确语义。
  const subMs = await analytics(
    server,
    't1',
    'from=2023-12-31T23:59:59.9999Z&to=2024-01-01T00:00:00.0001Z&groupBy=day',
  );
  assert.equal(subMs.status, 200, subMs.text);
  assert.deepEqual(subMs.json.buckets, [
    { bucketStart: '2023-12-31', netRevenueCents: 0, orderCount: 0, refundCents: 0 },
    { bucketStart: '2024-01-01', netRevenueCents: 200, orderCount: 1, refundCents: 0 },
  ]);
  assert.deepEqual(subMs.json.summary, { netRevenueCents: 200, orderCount: 1, refundCents: 0 });
});

test('topUsers 按净收入降序、并列按 userId 升序、limit 与默认数量', { timeout: 60000 }, async (t) => {
  const dbx = await createTestDb('t19-top-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 't1');
  insertTenant(db, 't2');
  insertUser(db, 't1', 'u-a', '张伟');
  insertUser(db, 't1', 'u-b', '李娜');
  insertUser(db, 't1', 'u-c', 'Alice');
  insertUser(db, 't1', 'u-d', 'Bob');
  insertUser(db, 't1', 'u-z', 'NoOrders');
  insertOrder(db, { tenantId: 't1', userId: 'u-a', totalCents: 300, paidAt: '2024-01-02T01:00:00Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u-a', status: 'fulfilled', totalCents: 200, paidAt: '2024-01-03T01:00:00Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u-b', totalCents: 500, paidAt: '2024-01-04T01:00:00Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u-c', totalCents: 700, paidAt: '2024-01-05T01:00:00Z' });
  insertOrder(db, { tenantId: 't1', userId: 'u-d', totalCents: 300, refundedAmountCents: 300, paidAt: '2024-01-06T01:00:00Z' });
  for (let i = 1; i <= 12; i += 1) {
    const id = `u-m${String(i).padStart(2, '0')}`;
    insertUser(db, 't2', id, `用户${i}`);
    insertOrder(db, { tenantId: 't2', userId: id, totalCents: i * 100, paidAt: '2024-01-10T01:00:00Z' });
  }
  const server = await setupServer(t, dbx);
  const base = 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=day';

  const top3 = await analytics(server, 't1', `${base}&topUsersLimit=3`);
  assert.equal(top3.status, 200, top3.text);
  assert.deepEqual(top3.json.topUsers, [
    { userId: 'u-c', name: 'Alice', netRevenueCents: 700, orderCount: 1 },
    { userId: 'u-a', name: '张伟', netRevenueCents: 500, orderCount: 2 },
    { userId: 'u-b', name: '李娜', netRevenueCents: 500, orderCount: 1 },
  ]);
  assert.deepEqual(top3.json.summary, { netRevenueCents: 1700, orderCount: 5, refundCents: 300 });

  const top1 = await analytics(server, 't1', `${base}&topUsersLimit=1`);
  assert.equal(top1.json.topUsers.length, 1);
  assert.equal(top1.json.topUsers[0].userId, 'u-c');
  assert.deepEqual(top1.json.summary, top3.json.summary);

  const topDefault = await analytics(server, 't1', base);
  assert.deepEqual(topDefault.json.topUsers.map((u) => u.userId), ['u-c', 'u-a', 'u-b', 'u-d']);
  assert.equal(topDefault.json.topUsers[3].netRevenueCents, 0);
  assert.equal(topDefault.json.topUsers.some((u) => u.userId === 'u-z'), false);

  const t2Default = await analytics(server, 't2', base);
  assert.equal(t2Default.status, 200, t2Default.text);
  assert.equal(t2Default.json.topUsers.length, 10);
  assert.deepEqual(t2Default.json.topUsers.map((u) => u.userId), [
    'u-m12', 'u-m11', 'u-m10', 'u-m09', 'u-m08',
    'u-m07', 'u-m06', 'u-m05', 'u-m04', 'u-m03',
  ]);
  assert.equal(t2Default.json.topUsers[0].name, '用户12');
  assert.equal(t2Default.json.topUsers[9].netRevenueCents, 300);
  assert.equal(t2Default.json.topUsers.some((u) => u.userId === 'u-m02' || u.userId === 'u-m01'), false);
});

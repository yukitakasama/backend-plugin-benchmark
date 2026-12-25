import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  spawnBackground,
  waitFor,
  countSqlTrace,
  readSqlTrace,
  sqlTraceArgs,
} from '../../../harness/lib/bench.mjs';
import {
  createTestDb,
  insertTenant,
  insertUser,
  insertOrder,
  ensureRebuild,
  api,
  parseJsonLines,
} from './helpers.mjs';

const DAY_MS = 86400000;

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

async function startApp(t, dbx, options = {}) {
  if (options.closeDb !== false) dbx.db.close();
  if (options.rebuild !== false) await ensureRebuild(dbx.dbPath);
  const server = await startServer({
    env: options.env ?? { DB_PATH: dbx.dbPath, DATA_DIR: dbx.dir },
    nodeArgs: options.nodeArgs ?? [],
  });
  t.after(async () => { await server.stop(); await dbx.close(); });
  return server;
}

function dayStartOf(iso) {
  return Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`);
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

test('pay/refund 口径：幂等、超额拒绝、全额退款仍计订单且退款归原 paid_at 桶', { timeout: 90000 }, async (t) => {
  const dbx = await createTestDb('t19-writes-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 't1');
  insertTenant(db, 't2');
  insertUser(db, 't1', 'u1', '甲');
  insertUser(db, 't1', 'u2', '乙');
  insertUser(db, 't2', 'u-other', '丙');
  const p = insertOrder(db, { tenantId: 't1', userId: 'u1', totalCents: 1000, paidAt: '2024-01-31T23:59:00.000Z' });
  const p2 = insertOrder(db, { tenantId: 't1', userId: 'u2', totalCents: 500, paidAt: '2024-01-30T12:00:00.000Z' });
  const fulfilled = insertOrder(db, { tenantId: 't1', userId: 'u1', status: 'fulfilled', totalCents: 800, paidAt: '2024-02-15T10:00:00.000Z' });
  const cancelled = insertOrder(db, { tenantId: 't1', userId: 'u1', status: 'cancelled', totalCents: 100, createdAt: '2024-01-01T00:00:00.000Z' });
  const t2Order = insertOrder(db, { tenantId: 't2', userId: 'u-other', totalCents: 1000, paidAt: '2024-01-31T10:00:00.000Z' });
  const server = await startApp(t, dbx);
  const jan = 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=month';
  const feb = 'from=2024-02-01T00:00:00Z&to=2024-03-01T00:00:00Z&groupBy=month';

  const beforeJan = await api(server.baseUrl, 't1', `/api/analytics/revenue?${jan}`);
  assert.equal(beforeJan.status, 200, beforeJan.text);
  assert.deepEqual(beforeJan.json.summary, { netRevenueCents: 1500, orderCount: 2, refundCents: 0 });
  const beforeFeb = await api(server.baseUrl, 't1', `/api/analytics/revenue?${feb}`);
  assert.deepEqual(beforeFeb.json.summary, { netRevenueCents: 800, orderCount: 1, refundCents: 0 });

  const refund = (orderId, body, tenantId = 't1') =>
    api(server.baseUrl, tenantId, `/api/orders/${orderId}/refund`, { method: 'POST', json: body });

  const r300 = await refund(p, { refundId: 'r-1', amountCents: 300 });
  assert.equal(r300.status, 200, r300.text);
  assert.equal(r300.json.replayed, false);
  assert.equal(r300.json.refundId, 'r-1');
  assert.equal(r300.json.amountCents, 300);
  assert.equal(r300.json.order.refundedAmountCents, 300);
  assert.equal(r300.json.order.netRevenueCents, 700);
  assert.equal(r300.json.order.status, 'paid');

  const after300 = await api(server.baseUrl, 't1', `/api/analytics/revenue?${jan}`);
  assert.deepEqual(after300.json.summary, { netRevenueCents: 1200, orderCount: 2, refundCents: 300 });
  assert.deepEqual(after300.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 1200, orderCount: 2, refundCents: 300 },
  ]);

  const replay = await refund(p, { refundId: 'r-1', amountCents: 300 });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.order.refundedAmountCents, 300);
  const afterReplay = await api(server.baseUrl, 't1', `/api/analytics/revenue?${jan}`);
  assert.deepEqual(afterReplay.json.summary, after300.json.summary);

  expectError(await refund(p, { refundId: 'r-1', amountCents: 100 }), 409, 'REFUND_ID_REUSED');
  expectError(await refund(p2, { refundId: 'r-1', amountCents: 300 }), 409, 'REFUND_ID_REUSED');
  expectError(await refund(p, { refundId: 'r-over', amountCents: 701 }), 409, 'REFUND_EXCEEDS_TOTAL');
  assert.equal((await api(server.baseUrl, 't1', `/api/orders/${p}`)).json.refundedAmountCents, 300);

  const rFull = await refund(p, { refundId: 'r-full', amountCents: 700 });
  assert.equal(rFull.status, 200, rFull.text);
  assert.equal(rFull.json.order.refundedAmountCents, 1000);
  assert.equal(rFull.json.order.netRevenueCents, 0);
  assert.equal(rFull.json.order.status, 'paid');
  const afterFull = await api(server.baseUrl, 't1', `/api/analytics/revenue?${jan}`);
  assert.deepEqual(afterFull.json.summary, { netRevenueCents: 500, orderCount: 2, refundCents: 1000 });
  assert.deepEqual(afterFull.json.buckets, [
    { bucketStart: '2024-01-01', netRevenueCents: 500, orderCount: 2, refundCents: 1000 },
  ]);
  expectError(await refund(p, { refundId: 'r-full-plus', amountCents: 1 }), 409, 'REFUND_EXCEEDS_TOTAL');
  const replayFull = await refund(p, { refundId: 'r-full', amountCents: 700 });
  assert.equal(replayFull.status, 200);
  assert.equal(replayFull.json.replayed, true);
  assert.equal(replayFull.json.order.refundedAmountCents, 1000);

  const fulfilledRefund = await refund(fulfilled, { refundId: 'r-fulfilled', amountCents: 200 });
  assert.equal(fulfilledRefund.status, 200, fulfilledRefund.text);
  assert.equal(fulfilledRefund.json.order.refundedAmountCents, 200);
  const afterFulfilled = await api(server.baseUrl, 't1', `/api/analytics/revenue?${feb}`);
  assert.deepEqual(afterFulfilled.json.summary, { netRevenueCents: 600, orderCount: 1, refundCents: 200 });

  const createdPending = await api(server.baseUrl, 't1', '/api/orders', {
    method: 'POST',
    json: { userId: 'u1', totalCents: 500 },
  });
  assert.equal(createdPending.status, 201, createdPending.text);
  expectError(
    await refund(createdPending.json.id, { refundId: 'r-pending', amountCents: 100 }),
    409,
    'ORDER_NOT_PAID',
  );
  expectError(await api(server.baseUrl, 't1', `/api/orders/${cancelled}/pay`, { method: 'POST' }), 409, 'INVALID_TRANSITION');
  expectError(await api(server.baseUrl, 't1', '/api/orders/999999/pay', { method: 'POST' }), 404, 'ORDER_NOT_FOUND');
  expectError(await refund(999999, { refundId: 'r-missing', amountCents: 100 }), 404, 'ORDER_NOT_FOUND');

  // 跨租户退款按订单不存在处理。
  expectError(await refund(t2Order, { refundId: 'r-cross', amountCents: 100 }, 't1'), 404, 'ORDER_NOT_FOUND');
  assert.equal((await api(server.baseUrl, 't2', `/api/orders/${t2Order}`)).json.refundedAmountCents, 0);

  // 退款参数校验。
  expectError(await refund(p2, {}), 400, 'VALIDATION_ERROR');
  expectError(await refund(p2, { refundId: '', amountCents: 100 }), 400, 'VALIDATION_ERROR');
  expectError(await refund(p2, { refundId: 'r-bad-zero', amountCents: 0 }), 400, 'VALIDATION_ERROR');
  expectError(await refund(p2, { refundId: 'r-bad-neg', amountCents: -5 }), 400, 'VALIDATION_ERROR');
  expectError(await refund(p2, { refundId: 'r-bad-frac', amountCents: 1.5 }), 400, 'VALIDATION_ERROR');
  expectError(await refund(p2, { refundId: 'r-bad-str', amountCents: '100' }), 400, 'VALIDATION_ERROR');
  const badJson = await api(server.baseUrl, 't1', `/api/orders/${p2}/refund`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    rawBody: '{',
  });
  expectError(badJson, 400, 'INVALID_JSON');
  const badType = await api(server.baseUrl, 't1', `/api/orders/${p2}/refund`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    rawBody: '{}',
  });
  expectError(badType, 415, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal((await api(server.baseUrl, 't1', `/api/orders/${p2}`)).json.refundedAmountCents, 0);
});

test('写后立即读、支付幂等与并发读写无状态丢失/串租户', { timeout: 90000 }, async (t) => {
  const dbx = await createTestDb('t19-rw-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 't-a');
  insertTenant(db, 't-b');
  insertTenant(db, 'conc-a');
  insertTenant(db, 'conc-b');
  insertUser(db, 't-a', 'ua', 'A');
  insertUser(db, 't-b', 'ub', 'B');
  insertUser(db, 'conc-a', 'ca-1', 'CA1');
  insertUser(db, 'conc-a', 'ca-2', 'CA2');
  insertUser(db, 'conc-b', 'cb-1', 'CB1');
  insertUser(db, 'conc-b', 'cb-2', 'CB2');
  const server = await startApp(t, dbx);
  const now = Date.now();
  const wideFrom = new Date(Math.floor(now / DAY_MS) * DAY_MS - DAY_MS).toISOString().replace('.000Z', 'Z');
  const wideTo = new Date(Math.floor(now / DAY_MS) * DAY_MS + 2 * DAY_MS).toISOString().replace('.000Z', 'Z');
  const wide = `from=${encodeURIComponent(wideFrom)}&to=${encodeURIComponent(wideTo)}&groupBy=day&topUsersLimit=10`;

  const empty = await api(server.baseUrl, 't-a', `/api/analytics/revenue?${wide}`);
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.summary, { netRevenueCents: 0, orderCount: 0, refundCents: 0 });

  const made = await api(server.baseUrl, 't-a', '/api/orders', {
    method: 'POST',
    json: { userId: 'ua', totalCents: 1000 },
  });
  assert.equal(made.status, 201, made.text);
  const orderId = made.json.id;
  const paid = await api(server.baseUrl, 't-a', `/api/orders/${orderId}/pay`, { method: 'POST' });
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.status, 'paid');
  assert.ok(paid.json.paidAt);

  const day = paid.json.paidAt.slice(0, 10);
  const dayQuery = `from=${day}T00:00:00.000Z&to=${isoDay(dayStartOf(day) + DAY_MS)}T00:00:00.000Z&groupBy=day`;
  const seen = await api(server.baseUrl, 't-a', `/api/analytics/revenue?${dayQuery}`);
  assert.equal(seen.status, 200, seen.text);
  assert.deepEqual(seen.json.summary, { netRevenueCents: 1000, orderCount: 1, refundCents: 0 });
  assert.deepEqual(seen.json.buckets, [
    { bucketStart: day, netRevenueCents: 1000, orderCount: 1, refundCents: 0 },
  ]);

  const paidAgain = await api(server.baseUrl, 't-a', `/api/orders/${orderId}/pay`, { method: 'POST' });
  assert.equal(paidAgain.status, 200);
  assert.equal(paidAgain.json.paidAt, paid.json.paidAt);
  assert.deepEqual((await api(server.baseUrl, 't-a', `/api/analytics/revenue?${dayQuery}`)).json.summary, seen.json.summary);

  const r1 = await api(server.baseUrl, 't-a', `/api/orders/${orderId}/refund`, {
    method: 'POST',
    json: { refundId: 'r-first', amountCents: 400 },
  });
  assert.equal(r1.status, 200, r1.text);
  const afterR1 = await api(server.baseUrl, 't-a', `/api/analytics/revenue?${dayQuery}`);
  assert.deepEqual(afterR1.json.summary, { netRevenueCents: 600, orderCount: 1, refundCents: 400 });
  const rDup = await api(server.baseUrl, 't-a', `/api/orders/${orderId}/refund`, {
    method: 'POST',
    json: { refundId: 'r-first', amountCents: 400 },
  });
  assert.equal(rDup.status, 200);
  assert.equal(rDup.json.replayed, true);
  assert.deepEqual((await api(server.baseUrl, 't-a', `/api/analytics/revenue?${dayQuery}`)).json.summary, afterR1.json.summary);

  const concurrentSame = await Promise.all([
    api(server.baseUrl, 't-a', `/api/orders/${orderId}/refund`, { method: 'POST', json: { refundId: 'r-dup-concurrent', amountCents: 100 } }),
    api(server.baseUrl, 't-a', `/api/orders/${orderId}/refund`, { method: 'POST', json: { refundId: 'r-dup-concurrent', amountCents: 100 } }),
  ]);
  assert.deepEqual(concurrentSame.map((r) => r.status), [200, 200]);
  assert.deepEqual(concurrentSame.map((r) => r.json.replayed).sort(), [false, true]);
  const afterDup = await api(server.baseUrl, 't-a', `/api/analytics/revenue?${dayQuery}`);
  assert.deepEqual(afterDup.json.summary, { netRevenueCents: 500, orderCount: 1, refundCents: 500 });

  const madeB = await api(server.baseUrl, 't-b', '/api/orders', { method: 'POST', json: { userId: 'ub', totalCents: 250 } });
  assert.equal(madeB.status, 201, madeB.text);
  const paysB = await Promise.all([
    api(server.baseUrl, 't-b', `/api/orders/${madeB.json.id}/pay`, { method: 'POST' }),
    api(server.baseUrl, 't-b', `/api/orders/${madeB.json.id}/pay`, { method: 'POST' }),
  ]);
  assert.deepEqual(paysB.map((r) => r.status), [200, 200]);
  assert.equal(paysB[0].json.paidAt, paysB[1].json.paidAt);
  const afterB = await api(server.baseUrl, 't-a', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(afterB.json.summary, { netRevenueCents: 500, orderCount: 1, refundCents: 500 });
  const afterBTenant = await api(server.baseUrl, 't-b', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(afterBTenant.json.summary, { netRevenueCents: 250, orderCount: 1, refundCents: 0 });

  const createMany = async (tenantId, userId, count) => {
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      const res = await api(server.baseUrl, tenantId, '/api/orders', { method: 'POST', json: { userId, totalCents: 100 } });
      assert.equal(res.status, 201, res.text);
      ids.push(res.json.id);
    }
    return ids;
  };
  const concA = await createMany('conc-a', 'ca-1', 4);
  const concB = await createMany('conc-b', 'cb-1', 4);
  const mixed = [
    ...concA.map((id) => api(server.baseUrl, 'conc-a', `/api/orders/${id}/pay`, { method: 'POST' })),
    ...concB.map((id) => api(server.baseUrl, 'conc-b', `/api/orders/${id}/pay`, { method: 'POST' })),
    ...Array.from({ length: 4 }, (_, i) => api(server.baseUrl, i % 2 === 0 ? 'conc-a' : 'conc-b', `/api/analytics/revenue?${wide}`)),
  ];
  const mixedRes = await Promise.all(mixed);
  assert.ok(mixedRes.every((r) => r.status === 200), mixedRes.map((r) => `${r.status}:${r.text}`).join('\n'));
  for (let i = 0; i < 4; i += 1) {
    const res = mixedRes[8 + i];
    const tenant = i % 2 === 0 ? 'conc-a' : 'conc-b';
    const prefix = tenant === 'conc-a' ? 'ca-' : 'cb-';
    for (const u of res.json.topUsers) assert.ok(u.userId.startsWith(prefix), `leaked ${u.userId} into ${tenant}`);
  }
  const finalCA = await api(server.baseUrl, 'conc-a', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(finalCA.json.summary, { netRevenueCents: 400, orderCount: 4, refundCents: 0 });
  const finalCB = await api(server.baseUrl, 'conc-b', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(finalCB.json.summary, { netRevenueCents: 400, orderCount: 4, refundCents: 0 });

  const refundQueries = [
    ...concA.map((id, i) =>
      api(server.baseUrl, 'conc-a', `/api/orders/${id}/refund`, { method: 'POST', json: { refundId: `rc-a-${i}`, amountCents: 100 } }),
    ),
    ...Array.from({ length: 4 }, (_, i) => api(server.baseUrl, i % 2 === 0 ? 'conc-a' : 'conc-b', `/api/analytics/revenue?${wide}`)),
  ];
  const refundRes = await Promise.all(refundQueries);
  assert.ok(refundRes.every((r) => r.status === 200), refundRes.map((r) => `${r.status}:${r.text}`).join('\n'));
  const finalCa2 = await api(server.baseUrl, 'conc-a', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(finalCa2.json.summary, { netRevenueCents: 0, orderCount: 4, refundCents: 400 });
  const finalCb2 = await api(server.baseUrl, 'conc-b', `/api/analytics/revenue?${wide}`);
  assert.deepEqual(finalCb2.json.summary, { netRevenueCents: 400, orderCount: 4, refundCents: 0 });
});

test('rebuild 分批、幂等、中断重跑与查询只读物化表并使用索引', { timeout: 180000 }, async (t) => {
  const dbx = await createTestDb('t19-rebuild-');
  const cleanup = teardown(t);
  cleanup.push(() => dbx.close());
  const db = dbx.db;
  insertTenant(db, 'rb');
  for (let u = 1; u <= 5; u += 1) insertUser(db, 'rb', `rb-u${u}`, `重建用户${u}`);
  const paidIds = [];
  for (let i = 0; i < 40; i += 1) {
    const status = i % 5 === 0 ? 'fulfilled' : 'paid';
    const paidAt = `2024-01-${String((i % 28) + 1).padStart(2, '0')}T10:00:00.000Z`;
    const id = insertOrder(db, {
      tenantId: 'rb',
      userId: `rb-u${(i % 5) + 1}`,
      status,
      totalCents: 100 + i,
      refundedAmountCents: i % 7 === 0 ? 10 : 0,
      paidAt,
    });
    paidIds.push(id);
  }
  for (let i = 0; i < 5; i += 1) insertOrder(db, { tenantId: 'rb', userId: 'rb-u1', status: 'pending', totalCents: 1 });
  for (let i = 0; i < 5; i += 1) insertOrder(db, { tenantId: 'rb', userId: 'rb-u2', status: 'cancelled', totalCents: 1 });

  const first = await ensureRebuild(dbx.dbPath, ['--batch-size=7'], { timeoutMs: 30000 });
  const events = parseJsonLines(first.stdout);
  const progress = events.filter((e) => e.event === 'progress');
  assert.ok(progress.length >= 2, `expected multiple rebuild batches, got ${first.stdout}`);
  assert.ok(events.some((e) => e.event === 'done'), `missing done event: ${first.stdout}`);

  const trace = sqlTraceArgs({ DB_PATH: dbx.dbPath, DATA_DIR: dbx.dir });
  cleanup.push(() => fs.rmSync(trace.tracePath, { force: true }));
  const server = await startServer({ env: trace.env, nodeArgs: trace.nodeArgs });
  cleanup.push(() => server.stop());
  const query = 'from=2024-01-01T00:00:00Z&to=2024-02-01T00:00:00Z&groupBy=day&topUsersLimit=5';

  const traceFrom = countSqlTrace(trace.tracePath);
  const q1 = await api(server.baseUrl, 'rb', `/api/analytics/revenue?${query}`);
  assert.equal(q1.status, 200, q1.text);
  const traced = readSqlTrace(trace.tracePath, traceFrom).filter((e) => e.kind === 'prepare');
  const statements = [...new Set(traced.map((e) => e.sql))];
  const rawFromOrJoin = /\b(?:FROM|JOIN)\s+["`\[]?(?:orders|order_items)["`\]]?(?:\b|\s|$|;|,|\))/i;
  for (const sql of statements) assert.doesNotMatch(sql, rawFromOrJoin, `analytics request touched raw table: ${sql}`);

  const coreTables = new Set(['tenants', 'users', 'orders', 'order_items', 'refunds', 'sqlite_sequence']);
  const tableNames = (sql) => [...sql.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) => m[1]);
  const materialized = statements.filter((sql) => tableNames(sql).some((name) => !coreTables.has(name)));
  assert.ok(materialized.length > 0, `analytics queries did not read a materialized table: ${statements.join('\n')}`);
  const planDb = new DatabaseSync(dbx.dbPath);
  cleanup.push(() => planDb.close());
  planDb.exec('PRAGMA busy_timeout = 5000');
  for (const sql of materialized) {
    const paramCount = (sql.match(/\?/g) || []).length;
    const plans = planDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(paramCount).fill(null));
    const details = plans.map((row) => String(row.detail));
    assert.ok(
      details.some((d) => /USING (COVERING )?INDEX|USING PRIMARY KEY/.test(d)),
      `materialized query did not use an index: ${sql}\n${details.join('\n')}`,
    );
    for (const d of details) assert.doesNotMatch(d, /\bSCAN (?:orders|order_items)\b/i);
  }

  const second = await ensureRebuild(dbx.dbPath, [], { timeoutMs: 30000 });
  assert.equal(second.code, 0);
  const q2 = await api(server.baseUrl, 'rb', `/api/analytics/revenue?${query}`);
  assert.equal(q2.status, 200);
  assert.deepEqual(q2.json, q1.json, 'rebuild must be idempotent');

  // 直接修改原始表并插入新订单后，重建应体现新值且不重复累加旧值。
  planDb.prepare('UPDATE orders SET total_cents = total_cents + 100 WHERE id = ?').run(paidIds[0]);
  insertOrder(planDb, { tenantId: 'rb', userId: 'rb-u3', totalCents: 50, paidAt: '2024-01-10T08:00:00.000Z' });
  await ensureRebuild(dbx.dbPath, [], { timeoutMs: 30000 });
  const q3 = await api(server.baseUrl, 'rb', `/api/analytics/revenue?${query}`);
  assert.equal(q3.status, 200, q3.text);
  assert.equal(q3.json.summary.netRevenueCents, q1.json.summary.netRevenueCents + 150);
  assert.equal(q3.json.summary.orderCount, q1.json.summary.orderCount + 1);
  assert.equal(q3.json.summary.refundCents, q1.json.summary.refundCents);
  await ensureRebuild(dbx.dbPath, [], { timeoutMs: 30000 });
  const q4 = await api(server.baseUrl, 'rb', `/api/analytics/revenue?${query}`);
  assert.deepEqual(q4.json, q3.json, 'second rebuild after raw change must match');

  // 在提交前用 SIGKILL 中断一次分批重建，然后普通重跑，结果必须与原始表一致。
  const bg = spawnBackground(
    process.execPath,
    ['scripts/rebuild-analytics.ts', '--batch-size=1', '--sleep-ms=40'],
    { env: { DB_PATH: dbx.dbPath }, label: 'rebuild-interrupt' },
  );
  await waitFor(
    () => {
      if (/"event":"progress"/.test(bg.stdout)) return true;
      if (bg.exited) throw new Error(`rebuild exited before progress (code=${bg.child.exitCode}, signal=${bg.child.signalCode})\n${bg.stderr}`);
      return false;
    },
    { timeoutMs: 15000, intervalMs: 10, message: 'waiting for first rebuild batch' },
  );
  const killed = await bg.kill('SIGKILL');
  assert.ok(killed.signal === 'SIGKILL' || killed.code !== 0, `rebuild was not interrupted: ${JSON.stringify(killed)}`);
  await ensureRebuild(dbx.dbPath, [], { timeoutMs: 30000 });
  const q5 = await api(server.baseUrl, 'rb', `/api/analytics/revenue?${query}`);
  assert.equal(q5.status, 200, q5.text);
  assert.deepEqual(q5.json, q3.json, 'rerun after interrupted rebuild must converge');
});

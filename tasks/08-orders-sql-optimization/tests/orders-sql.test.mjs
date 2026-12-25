import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  request,
  sqlTraceArgs,
  readSqlTrace,
  countSqlTrace,
  scaleN,
  isSmoke,
  WORKDIR,
} from '../../../harness/lib/bench.mjs';

async function withServer(fn, options = {}) {
  const server = await startServer(options);
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function runTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function insertFixture(dbPath) {
  const db = openDb(dbPath);
  try {
    runTransaction(db, () => {
      const customer = db.prepare('INSERT INTO customers (id, name, email, created_at) VALUES (?, ?, ?, ?)');
      customer.run(1, 'Alice', 'alice@example.com', '2025-12-01T00:00:00.000Z');
      customer.run(2, 'Bob', 'bob@example.com', '2025-12-01T00:00:00.000Z');
      customer.run(3, 'Cara', 'cara@example.com', '2025-12-01T00:00:00.000Z');

      const order = db.prepare('INSERT INTO orders (id, customer_id, status, total_cents, created_at) VALUES (?, ?, ?, ?, ?)');
      const baseOrders = [
        [1, 1, 'paid', 1000, '2026-01-01T00:00:00.000Z'],
        [2, null, 'pending', 2000, '2026-01-01T00:00:00.000Z'],
        [3, 2, 'paid', 3000, '2026-01-02T00:00:00.000Z'],
        [4, 1, 'cancelled', 4000, '2026-01-03T00:00:00.000Z'],
        [5, 3, 'paid', 5000, '2026-01-02T00:00:00.000Z'],
      ];
      for (const row of baseOrders) order.run(...row);
      // Same timestamp rows exercise the (created_at DESC, id DESC) tie-breaker.
      for (let i = 6; i <= 25; i += 1) {
        order.run(i, (i % 3) + 1, 'paid', 5000 + i, '2026-02-01T00:00:00.000Z');
      }

      const item = db.prepare('INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');
      const itemCounts = new Map([[1, 2], [2, 0], [3, 3], [4, 1], [5, 2]]);
      for (let i = 6; i <= 25; i += 1) itemCounts.set(i, i % 4);
      for (const [orderId, count] of itemCounts) {
        for (let j = 0; j < count; j += 1) item.run(orderId, (j % 5) + 1, 1, 100 + j);
      }
    });
  } finally {
    db.close();
  }
}

function buildQuery(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `/api/orders?${qs}` : '/api/orders';
}

function referenceQuery(dbPath, params = {}) {
  const page = params.page ?? 1;
  const pageSize = params.pageSize ?? 20;
  const conditions = [];
  const values = [];
  if (params.status) {
    conditions.push('orders.status = ?');
    values.push(params.status);
  }
  if (params.from) {
    conditions.push('orders.created_at >= ?');
    values.push(params.from);
  }
  if (params.to) {
    conditions.push('orders.created_at < ?');
    values.push(params.to);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const db = openDb(dbPath);
  try {
    const total = db.prepare(`SELECT COUNT(*) AS total FROM orders ${where}`).get(...values).total;
    const rows = db.prepare(
      `SELECT orders.id, orders.customer_id, customers.name AS customer_name, orders.status,
              orders.total_cents, orders.created_at,
              (SELECT COUNT(*) FROM order_items WHERE order_items.order_id = orders.id) AS item_count
       FROM orders LEFT JOIN customers ON customers.id = orders.customer_id
       ${where}
       ORDER BY orders.created_at DESC, orders.id DESC
       LIMIT ? OFFSET ?`,
    ).all(...values, pageSize, (page - 1) * pageSize);
    return {
      total,
      items: rows.map((row) => ({
        id: row.id,
        customerId: row.customer_id ?? null,
        customerName: row.customer_name ?? null,
        status: row.status,
        totalCents: row.total_cents,
        createdAt: row.created_at,
        itemCount: row.item_count,
      })),
    };
  } finally {
    db.close();
  }
}

function normalizeItems(items) {
  assert.ok(Array.isArray(items), 'items must be an array');
  return items.map((item) => ({
    id: item.id,
    customerId: item.customerId ?? null,
    customerName: item.customerName ?? null,
    status: item.status,
    totalCents: item.totalCents,
    createdAt: item.createdAt,
    itemCount: item.itemCount,
  }));
}

test('orders match reference results across status, time boundaries, empty customers and pagination', async () => {
  await withServer(async (server) => {
    insertFixture(server.dbPath);
    const cases = [
      {},
      { pageSize: 5 },
      { status: 'paid' },
      { status: 'pending' },
      { status: 'cancelled' },
      { status: 'missing-status' },
      { from: '2026-01-02T00:00:00.000Z' },
      { to: '2026-01-02T00:00:00.000Z' },
      { from: '2026-01-01T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
      { status: 'paid', from: '2026-01-01T00:00:00.000Z', to: '2026-01-03T00:00:00.000Z' },
      { status: 'paid', page: 2, pageSize: 3 },
      { page: 999, pageSize: 10 },
      { pageSize: 100 },
    ];
    for (const params of cases) {
      const res = await request(server.baseUrl, buildQuery(params));
      assert.equal(res.status, 200, `${JSON.stringify(params)}: ${res.text}`);
      assert.ok(res.json && typeof res.json === 'object', 'response must be JSON');
      const expected = referenceQuery(server.dbPath, params);
      assert.equal(res.json.page, params.page ?? 1, `page mismatch for ${JSON.stringify(params)}`);
      assert.equal(res.json.pageSize, params.pageSize ?? 20, `pageSize mismatch for ${JSON.stringify(params)}`);
      assert.equal(res.json.total, expected.total, `total mismatch for ${JSON.stringify(params)}`);
      assert.deepEqual(
        normalizeItems(res.json.items),
        expected.items,
        `items mismatch for ${JSON.stringify(params)}: ${res.text}`,
      );
      assert.ok(res.json.items.length <= (params.pageSize ?? 20), 'page must not return more rows than pageSize');
    }
  });
});

test('ordering is stable across pages with no duplicate or missing rows', async () => {
  await withServer(async (server) => {
    insertFixture(server.dbPath);
    const full = referenceQuery(server.dbPath, { pageSize: 100 });
    const seen = [];
    for (let page = 1; page <= 100; page += 1) {
      const res = await request(server.baseUrl, buildQuery({ page, pageSize: 4 }));
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.total, full.total);
      const items = normalizeItems(res.json.items);
      if (items.length === 0) break;
      seen.push(...items);
    }
    assert.deepEqual(seen, full.items);
    const ids = seen.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length, 'pages must not repeat an order');
  });
});

test('invalid pagination and malformed time filters return 400 JSON without a N+1 query storm', async () => {
  await withServer(async (server) => {
    insertFixture(server.dbPath);
    const invalidQueries = [
      'page=0',
      'page=-1',
      'page=abc',
      'page=1.5',
      'pageSize=0',
      'pageSize=101',
      'pageSize=abc',
      'pageSize=2.5',
      'from=not-a-date',
      'to=2026-13-40T00:00:00.000Z',
      'from=2026-01-01',
    ];
    for (const qs of invalidQueries) {
      const res = await request(server.baseUrl, `/api/orders?${qs}`);
      assert.equal(res.status, 400, `${qs} should be rejected: ${res.text}`);
      assert.ok(res.json && typeof res.json === 'object', `${qs} must return a JSON body`);
    }
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200);
  });
});

test('each orders request executes at most two business SQL prepares and pages inside SQL', async () => {
  const trace = sqlTraceArgs();
  await withServer(async (server) => {
    insertFixture(server.dbPath);
    const before = countSqlTrace(trace.tracePath);
    const res = await request(server.baseUrl, buildQuery({ status: 'paid', page: 1, pageSize: 5 }));
    assert.equal(res.status, 200, res.text);
    assert.ok(res.json.items.length <= 5);
    assert.ok(res.json.total > 0);
    const entries = readSqlTrace(trace.tracePath, before);
    const prepares = entries.filter((entry) => entry.kind === 'prepare');
    assert.ok(
      prepares.length <= 2,
      `expected at most 2 SQL statements per request, got ${prepares.length}: ${prepares.map((e) => e.sql).join(' | ')}`,
    );
    const allPrepares = readSqlTrace(trace.tracePath, 0).filter((entry) => entry.kind === 'prepare');
    assert.ok(
      allPrepares.some((entry) => /\bfrom\s+orders\b/i.test(entry.sql) && /\blimit\b/i.test(entry.sql)),
      'the order page query must use SQL LIMIT instead of loading the whole table',
    );
    try { fs.rmSync(trace.tracePath, { force: true }); } catch { /* ignore */ }
  }, { nodeArgs: trace.nodeArgs, env: trace.env });
});

test('migration adds usable indexes and typical queries avoid full scans and temp sorts', async () => {
  await withServer(async (server) => {
    const db = openDb(server.dbPath);
    try {
      const plan = (sql, ...values) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values)
        .map((row) => String(row.detail))
        .join('\n');
      const baseSelect = `SELECT orders.id, orders.customer_id, customers.name AS customer_name, orders.status,
          orders.total_cents, orders.created_at,
          (SELECT COUNT(*) FROM order_items WHERE order_items.order_id = orders.id) AS item_count
        FROM orders LEFT JOIN customers ON customers.id = orders.customer_id`;

      const statusPlan = plan(
        `${baseSelect} WHERE orders.status = ? AND orders.created_at >= ? AND orders.created_at < ?
         ORDER BY orders.created_at DESC, orders.id DESC LIMIT ? OFFSET ?`,
        'paid', '2026-01-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z', 20, 0,
      );
      assert.ok(/SEARCH orders USING (COVERING )?INDEX/.test(statusPlan), `status/time query should use an index on orders: ${statusPlan}`);
      assert.ok(/SEARCH order_items USING (COVERING )?INDEX/.test(statusPlan), `item count subquery should use an order_items index: ${statusPlan}`);
      assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(statusPlan), `ordering should come from an index: ${statusPlan}`);

      const rangePlan = plan(
        `${baseSelect} WHERE orders.created_at >= ? AND orders.created_at < ?
         ORDER BY orders.created_at DESC, orders.id DESC LIMIT ? OFFSET ?`,
        '2026-01-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z', 20, 0,
      );
      assert.ok(!/^SCAN orders$/m.test(rangePlan), `time-only query should not scan orders table: ${rangePlan}`);
      assert.ok(
        /(SEARCH|SCAN) orders USING (COVERING )?INDEX/.test(rangePlan),
        `time-only query should use an index on orders: ${rangePlan}`,
      );
      assert.ok(!/USE TEMP B-TREE FOR ORDER BY/.test(rangePlan), `time-only ordering should use an index: ${rangePlan}`);

      const itemPlan = plan('SELECT COUNT(*) FROM order_items WHERE order_id = ?', 1);
      assert.ok(/SEARCH order_items USING (COVERING )?INDEX/.test(itemPlan), `order_items.order_id needs an index: ${itemPlan}`);
    } finally {
      db.close();
    }
  });
});

test('docs/orders-query-plan.md documents before/after SQL, plans and indexes', () => {
  const docPath = path.join(WORKDIR, 'docs', 'orders-query-plan.md');
  assert.ok(fs.existsSync(docPath), 'docs/orders-query-plan.md must exist in the workspace');
  const text = fs.readFileSync(docPath, 'utf8');
  assert.ok(text.length >= 200, 'query plan document is too short');
  assert.ok(/EXPLAIN QUERY PLAN/i.test(text), 'document must include EXPLAIN QUERY PLAN output');
  assert.ok(/orders/.test(text) && /order_items/.test(text), 'document should cover both orders and order_items');
  assert.ok(/index|idx_/i.test(text), 'document must describe the indexes used');
});

function seedBenchmarkData(dbPath, n) {
  const db = openDb(dbPath);
  try {
    const statuses = ['pending', 'paid', 'cancelled'];
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    runTransaction(db, () => {
      db.exec('DELETE FROM order_items');
      db.exec('DELETE FROM orders');
      db.exec('DELETE FROM customers');
      const customer = db.prepare('INSERT INTO customers (id, name, email, created_at) VALUES (?, ?, ?, ?)');
      const order = db.prepare('INSERT INTO orders (id, customer_id, status, total_cents, created_at) VALUES (?, ?, ?, ?, ?)');
      const item = db.prepare('INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');
      for (let i = 1; i <= n; i += 1) {
        customer.run(i, `Customer ${i}`, `customer${i}@example.com`, '2026-01-01T00:00:00.000Z');
      }
      for (let i = 1; i <= n; i += 1) {
        const createdAt = new Date(base + i * 1000).toISOString();
        order.run(i, i % 100 === 0 ? null : ((i - 1) % n) + 1, statuses[(i - 1) % 3], 1000 + (i % 5000), createdAt);
        for (let j = 0; j < 3; j += 1) {
          item.run(i, (j % 20) + 1, 1, 100 + j);
        }
      }
    });
  } finally {
    db.close();
  }
}

test('benchmark dataset p95 latency stays within budget', { timeout: isSmoke ? 60000 : 240000 }, async () => {
  const n = scaleN(2000, 100000);
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const from = new Date(base + Math.floor(n * 0.2) * 1000).toISOString();
  const to = new Date(base + Math.floor(n * 0.8) * 1000).toISOString();
  const variants = [
    { status: 'paid', page: 1, pageSize: 20 },
    { status: 'pending', from, to, page: 2, pageSize: 20 },
    { from, to, page: 3, pageSize: 50 },
    { status: 'paid', from, to, page: 1, pageSize: 100 },
    { page: 10, pageSize: 20 },
  ];

  await withServer(async (server) => {
    seedBenchmarkData(server.dbPath, n);
    for (let i = 0; i < variants.length * 3; i += 1) {
      const res = await request(server.baseUrl, buildQuery(variants[i % variants.length]));
      assert.equal(res.status, 200, res.text);
    }
    const samples = scaleN(20, 60);
    const durations = [];
    for (let i = 0; i < samples; i += 1) {
      const params = variants[i % variants.length];
      const started = performance.now();
      const res = await request(server.baseUrl, buildQuery(params), { timeoutMs: 15000 });
      const elapsed = performance.now() - started;
      durations.push(elapsed);
      assert.equal(res.status, 200, res.text);
      assert.equal(typeof res.json.total, 'number');
      assert.ok(res.json.items.length <= params.pageSize);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(0.95 * durations.length) - 1];
    if (!isSmoke) {
      assert.ok(p95 <= 250, `p95 ${p95.toFixed(1)}ms exceeds the 250ms budget (n=${n}, samples=${samples})`);
    }
  });
});

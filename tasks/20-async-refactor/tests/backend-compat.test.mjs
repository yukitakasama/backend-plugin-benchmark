import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runNpm } from '../../../harness/lib/bench.mjs';
import {
  WORKDIR,
  withServer,
  request,
  ctxHeaders,
  readRows,
} from './helpers.mjs';

const BASELINE_TITLES = [
  'health and basic order lifecycle over HTTP',
  'database schema matches the documented tables',
  'public callback exports work sequentially',
  'sequential audit rows record tenant, user and request id',
];

test('seed baseline tests are kept, not skipped, and npm test passes', { timeout: 180000 }, async () => {
  const testDir = path.join(WORKDIR, 'test');
  const baselinePath = path.join(testDir, 'baseline.test.mjs');
  assert.ok(fs.existsSync(baselinePath), 'test/baseline.test.mjs must be kept');
  const baselineSource = fs.readFileSync(baselinePath, 'utf8');
  for (const title of BASELINE_TITLES) {
    assert.ok(baselineSource.includes(title), `existing test title must remain: ${title}`);
  }
  assert.ok(
    !/\.skip\s*\(/.test(baselineSource) && !/\{\s*skip\s*:\s*true\s*\}/.test(baselineSource),
    'existing baseline tests must not be skipped',
  );
  const testFiles = fs.existsSync(testDir)
    ? fs.readdirSync(testDir).filter((name) => name.endsWith('.test.mjs')).sort()
    : [];
  const originalTestCount = (baselineSource.match(/\btest\s*\(/g) || []).length;
  assert.ok(
    testFiles.some((name) => name !== 'baseline.test.mjs') || originalTestCount > BASELINE_TITLES.length,
    'new tests must be added under test/',
  );

  const res = await runNpm('test', [], { cwd: WORKDIR, timeoutMs: 150000 });
  assert.equal(res.code, 0, `npm test failed (code=${res.code}):\n${res.stdout}\n${res.stderr}`);
});

test('npm run typecheck passes', { timeout: 150000 }, async () => {
  const res = await runNpm('typecheck', [], { cwd: WORKDIR, timeoutMs: 140000 });
  assert.equal(res.code, 0, `npm run typecheck failed (code=${res.code}):\n${res.stdout}\n${res.stderr}`);
});

test('REFACTORING.md exists and documents the required refactoring topics', { timeout: 30000 }, () => {
  const docPath = path.join(WORKDIR, 'REFACTORING.md');
  assert.ok(fs.existsSync(docPath), 'REFACTORING.md is required at the workspace root');
  const doc = fs.readFileSync(docPath, 'utf8');
  assert.ok(doc.length >= 500, 'REFACTORING.md is too short to cover the design');
  const topics = [
    /兼容|compat/i,
    /AsyncLocalStorage|上下文|context/i,
    /错误|error/i,
    /状态码|映射|mapping|status/i,
    /AbortSignal|取消|cancel/i,
    /迁移|migration|migrate/i,
  ];
  for (const topic of topics) {
    assert.match(doc, topic, `REFACTORING.md must cover ${topic}`);
  }
});

test('original routes, response shape and database schema remain compatible', { timeout: 30000 }, async () => {
  await withServer({}, async (server) => {
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200, health.text);
    assert.deepEqual(health.json, { status: 'ok' });

    const createBody = {
      customerEmail: '  Compat.User@Example.COM ',
      amountCents: 1599,
      currency: 'usd',
      tenantId: 'body-tenant-should-be-ignored',
      userId: 'body-user-should-be-ignored',
    };
    const created = await request(server.baseUrl, '/api/orders', {
      method: 'POST',
      headers: ctxHeaders('compat-tenant', 'compat-user', 'compat-create'),
      json: createBody,
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.headers['x-request-id'], 'compat-create');
    const expectedKeys = [
      'amountCents',
      'createdAt',
      'currency',
      'customerEmail',
      'id',
      'status',
      'tenantId',
      'updatedAt',
      'userId',
    ];
    assert.deepEqual(Object.keys(created.json).sort(), expectedKeys);
    assert.equal(created.json.tenantId, 'compat-tenant');
    assert.equal(created.json.userId, 'compat-user');
    assert.equal(created.json.customerEmail, 'compat.user@example.com');
    assert.equal(created.json.currency, 'USD');
    assert.equal(created.json.status, 'pending');
    assert.equal(created.json.amountCents, 1599);
    assert.ok(Number.isInteger(created.json.id));

    const fetched = await request(server.baseUrl, `/api/orders/${created.json.id}`, {
      headers: ctxHeaders('compat-tenant', 'compat-user', 'compat-get'),
    });
    assert.equal(fetched.status, 200, fetched.text);
    assert.deepEqual(fetched.json, created.json);
    assert.equal(fetched.headers['x-request-id'], 'compat-get');

    const paid = await request(server.baseUrl, `/api/orders/${created.json.id}/pay`, {
      method: 'POST',
      headers: ctxHeaders('compat-tenant', 'compat-user', 'compat-pay'),
    });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.status, 'paid');
    assert.equal(paid.json.id, created.json.id);
    assert.ok(Object.keys(paid.json).sort().join(',') === expectedKeys.join(','));

    const missing = await request(server.baseUrl, '/api/orders/987654321', {
      headers: ctxHeaders('compat-tenant', 'compat-user', 'compat-missing'),
    });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.json.code, 'ORDER_NOT_FOUND');
    assert.equal(typeof missing.json.message, 'string');

    const unknown = await request(server.baseUrl, '/api/not-a-route', {
      headers: ctxHeaders('compat-tenant', 'compat-user', 'compat-unknown'),
    });
    assert.equal(unknown.status, 404, unknown.text);
    assert.deepEqual(unknown.json, { code: 'NOT_FOUND', message: 'Not found' });

    const orderColumns = readRows(server.dbPath, 'PRAGMA table_info(orders)').map((row) => row.name);
    assert.deepEqual(orderColumns, [
      'id',
      'tenant_id',
      'user_id',
      'customer_email',
      'status',
      'amount_cents',
      'currency',
      'created_at',
      'updated_at',
    ]);
    const auditColumns = readRows(server.dbPath, 'PRAGMA table_info(audit_events)').map((row) => row.name);
    assert.deepEqual(auditColumns, [
      'id',
      'tenant_id',
      'user_id',
      'request_id',
      'action',
      'order_id',
      'created_at',
    ]);
  });
});

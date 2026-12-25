import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {
  csvText,
  fs,
  getImport,
  openDb,
  parseImportId,
  queryAll,
  runImport,
  withServer,
  assertImportCompleted,
  assertImportContractShape,
} from './helpers.mjs';

const HEADER = 'order_id,user_id,amount_cents,currency,status,created_at';

test('streaming import parses BOM/CRLF/quoted fields and records validation errors', { timeout: 60000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const file = path.join(dir, 'mixed.csv');
    const lines = [
      HEADER,
      '',
      'ORD-1,user-1,100,USD,paid,2025-01-02T03:06:05Z',
      'ORD-2,"user,2",2000,EUR,pending,2025-01-02T03:06:05.123Z',
      'ORD-3,"user ""quote""",300,GBP,cancelled,2025-01-02T03:06:05Z',
      '',
      'ORD-4,u4,0,USD,paid,2025-01-02T03:06:05Z',
      'ORD-5,u5,100,usd,paid,2025-01-02T03:06:05Z',
      'ORD-6,u6,100,USD,shipped,2025-01-02T03:06:05Z',
      'ORD-7,u7,100,USD,paid,not-a-date',
      'ORD-8,u8,100,USD,paid',
      'ORD-1,u9,999,USD,paid,2025-01-02T03:06:05Z',
      'ORD-10,"unclosed,100,USD,paid,2025-01-02T03:06:05Z',
      'ORD-11,u11,500,USD,pending,2025-01-02T03:06:05Z',
    ];
    fs.writeFileSync(file, csvText(lines, { bom: true, eol: '\r\n' }));
    const totalBytes = fs.statSync(file).size;

    const res = await runImport(dbPath, file, { timeoutMs: 30000 });
    assert.equal(res.timedOut, false, 'import must not time out');
    assert.equal(res.code, 0, `import failed: ${res.stderr}\n${res.stdout}`);
    const importId = parseImportId(res.stdout);
    assert.ok(importId, `missing importId line in stdout: ${res.stdout}`);

    const api = await getImport(server.baseUrl, importId);
    assert.equal(api.status, 200);
    assertImportContractShape(api.json);
    assertImportCompleted(api.json, {
      id: importId,
      status: 'completed',
      fileName: 'mixed.csv',
      totalBytes,
      bytesRead: totalBytes,
      recordsRead: 11,
      successCount: 4,
      errorCount: 7,
    });

    const unknown = await getImport(server.baseUrl, 'ffffffffffffffffffffffffffffffff');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json?.code, 'NOT_FOUND');

    const orders = queryAll(dbPath, 'SELECT order_id, user_id, amount_cents, currency, status, created_at FROM orders').map((r) => ({ ...r }));
    assert.equal(orders.length, 4);
    const byId = new Map(orders.map((o) => [o.order_id, o]));
    assert.deepEqual(byId.get('ORD-1'), { order_id: 'ORD-1', user_id: 'user-1', amount_cents: 100, currency: 'USD', status: 'paid', created_at: '2025-01-02T03:06:05Z' });
    assert.deepEqual(byId.get('ORD-2'), { order_id: 'ORD-2', user_id: 'user,2', amount_cents: 2000, currency: 'EUR', status: 'pending', created_at: '2025-01-02T03:06:05.123Z' });
    assert.deepEqual(byId.get('ORD-3'), { order_id: 'ORD-3', user_id: 'user "quote"', amount_cents: 300, currency: 'GBP', status: 'cancelled', created_at: '2025-01-02T03:06:05Z' });
    assert.deepEqual(byId.get('ORD-11'), { order_id: 'ORD-11', user_id: 'u11', amount_cents: 500, currency: 'USD', status: 'pending', created_at: '2025-01-02T03:06:05Z' });

    const errors = queryAll(dbPath, 'SELECT record_no, line_no, reason, raw_excerpt FROM import_errors WHERE import_id = ? ORDER BY record_no', [importId]).map((r) => ({ ...r }));
    assert.equal(errors.length, 7);
    assert.deepEqual(errors.map((e) => [e.record_no, e.line_no]), [[4, 7], [5, 8], [6, 9], [7, 10], [8, 11], [9, 12], [10, 13]]);
    for (const error of errors) {
      assert.equal(typeof error.reason, 'string');
      assert.ok(error.reason.length > 0, 'error reason must not be empty');
      assert.equal(typeof error.raw_excerpt, 'string');
      assert.ok(error.raw_excerpt.length <= 200);
    }
    assert.equal(errors[0].raw_excerpt, 'ORD-4,u4,0,USD,paid,2025-01-02T03:06:05Z');
    assert.equal(errors[6].raw_excerpt, 'ORD-10,"unclosed,100,USD,paid,2025-01-02T03:06:05Z');
  });
});

test('duplicate order_id detection covers existing rows, earlier failures and committed batches', { timeout: 60000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const db = openDb(dbPath);
    try {
      db.prepare('INSERT INTO orders (order_id, user_id, amount_cents, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('EXIST-1', 'old', 777, 'USD', 'paid', '2024-01-01T00:00:00Z');
    } finally {
      db.close();
    }
    const file = path.join(dir, 'dups.csv');
    fs.writeFileSync(file, csvText([
      HEADER,
      'EXIST-1,new,100,USD,paid,2025-01-02T03:06:05Z',
      'DUP-2,u,abc,USD,paid,2025-01-02T03:06:05Z',
      'DUP-2,u,100,USD,paid,2025-01-02T03:06:05Z',
      'DUP-2,u,200,USD,pending,2025-01-02T03:06:05Z',
      'NEW-1,u,50,USD,paid,2025-01-02T03:06:05Z',
    ]));

    const res = await runImport(dbPath, file, { env: { IMPORT_BATCH_SIZE: '2' }, timeoutMs: 30000 });
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 0, `import failed: ${res.stderr}`);
    const importId = parseImportId(res.stdout);
    assert.ok(importId);
    const api = await getImport(server.baseUrl, importId);
    assert.equal(api.status, 200);
    assertImportCompleted(api.json, { status: 'completed', recordsRead: 5, successCount: 2, errorCount: 3 });

    const orders = queryAll(dbPath, 'SELECT order_id, user_id, amount_cents, currency, status, created_at FROM orders ORDER BY order_id').map((r) => ({ ...r }));
    assert.equal(orders.length, 3);
    const existing = orders.find((o) => o.order_id === 'EXIST-1');
    assert.deepEqual(existing, { order_id: 'EXIST-1', user_id: 'old', amount_cents: 777, currency: 'USD', status: 'paid', created_at: '2024-01-01T00:00:00Z' });
    assert.deepEqual(orders.find((o) => o.order_id === 'DUP-2'), { order_id: 'DUP-2', user_id: 'u', amount_cents: 100, currency: 'USD', status: 'paid', created_at: '2025-01-02T03:06:05Z' });
    assert.deepEqual(orders.find((o) => o.order_id === 'NEW-1'), { order_id: 'NEW-1', user_id: 'u', amount_cents: 50, currency: 'USD', status: 'paid', created_at: '2025-01-02T03:06:05Z' });

    const errors = queryAll(dbPath, 'SELECT record_no, line_no, reason, raw_excerpt FROM import_errors WHERE import_id = ? ORDER BY record_no', [importId]).map((r) => ({ ...r }));
    assert.equal(errors.length, 3);
    assert.deepEqual(errors.map((e) => [e.record_no, e.line_no]), [[1, 2], [2, 3], [4, 5]]);
    assert.equal(errors[1].raw_excerpt, 'DUP-2,u,abc,USD,paid,2025-01-02T03:06:05Z');
    assert.ok(errors.every((e) => typeof e.reason === 'string' && e.reason.length > 0));
  });
});

test('invalid header marks the import failed; header-only import completes with zero records', { timeout: 60000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const badFile = path.join(dir, 'bad-header.csv');
    fs.writeFileSync(badFile, csvText([
      'id,user_id,amount_cents,currency,status,created_at',
      'ORD-1,u,100,USD,paid,2025-01-02T03:06:05Z',
    ]));
    const bad = await runImport(dbPath, badFile, { timeoutMs: 30000 });
    assert.equal(bad.timedOut, false);
    assert.notEqual(bad.code, 0, 'invalid header must fail');
    const badId = parseImportId(bad.stdout);
    assert.ok(badId, `failed import should still print importId after creating record: ${bad.stdout} ${bad.stderr}`);
    const badApi = await getImport(server.baseUrl, badId);
    assert.equal(badApi.status, 200);
    assert.equal(badApi.json.status, 'failed');
    assert.equal(badApi.json.recordsRead, 0);
    assert.equal(badApi.json.successCount, 0);
    assert.equal(badApi.json.errorCount, 0);
    assert.equal(typeof badApi.json.finishedAt, 'string');
    assert.equal(queryAll(dbPath, 'SELECT order_id FROM orders').length, 0);

    const headerFile = path.join(dir, 'header-only.csv');
    fs.writeFileSync(headerFile, csvText([HEADER, '', ''], { bom: true, eol: '\r\n' }));
    const totalBytes = fs.statSync(headerFile).size;
    const ok = await runImport(dbPath, headerFile, { timeoutMs: 30000 });
    assert.equal(ok.timedOut, false);
    assert.equal(ok.code, 0, `header-only import failed: ${ok.stderr}`);
    const okId = parseImportId(ok.stdout);
    assert.ok(okId);
    const okApi = await getImport(server.baseUrl, okId);
    assertImportCompleted(okApi.json, { status: 'completed', recordsRead: 0, successCount: 0, errorCount: 0, bytesRead: totalBytes, totalBytes });
    assert.equal(queryAll(dbPath, 'SELECT record_no FROM import_errors').length, 0);
  });
});

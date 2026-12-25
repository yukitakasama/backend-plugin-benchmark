import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  request,
  runCommand,
  spawnBackground,
  waitFor,
  getTmpDir,
  removeDir,
  scaleN,
  isSmoke,
  sleep,
  WORKDIR,
} from '../../../harness/lib/bench.mjs';

const SCRIPT = path.join(WORKDIR, 'scripts', 'migrate-amount.ts');

async function withTempDb(fn) {
  const dir = await getTmpDir('task15-');
  const dbPath = path.join(dir, 'orders.sqlite');
  try {
    return await fn({ dir, dbPath });
  } finally {
    await removeDir(dir);
  }
}

async function initSchema(dir, dbPath) {
  const server = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
  await server.stop();
}

async function insertLegacyRows(dbPath, amounts) {
  const db = new DatabaseSync(dbPath);
  const ids = [];
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN');
    const stmt = db.prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)');
    for (const amount of amounts) {
      const res = stmt.run('pending', amount, '2025-01-01T00:00:00.000Z');
      ids.push(Number(res.lastInsertRowid));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  return ids;
}

async function runMigrate(dbPath, args, options = {}) {
  return await runCommand(
    process.execPath,
    [...(options.nodeArgs || []), SCRIPT, ...args],
    { env: { DB_PATH: dbPath }, timeoutMs: options.timeoutMs ?? 120000 },
  );
}

function jsonLines(stdout) {
  const out = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function migrateResult(result, command) {
  const parsed = jsonLines(result.stdout).find((entry) => entry.command === command);
  assert.ok(parsed, `expected JSON output with command=${command}, got stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return parsed;
}

function tableInfo(dbPath, table = 'orders') {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all();
  } finally {
    db.close();
  }
}

function schemaSnapshot(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const schema = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const rows = db.prepare('SELECT * FROM orders ORDER BY id').all();
    return { schema, rows };
  } finally {
    db.close();
  }
}

function readOrders(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const columns = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
    if (columns.includes('amount_cents')) {
      return db.prepare('SELECT id, status, amount, amount_cents, created_at FROM orders ORDER BY id').all();
    }
    return db.prepare('SELECT id, status, amount, created_at FROM orders ORDER BY id').all();
  } finally {
    db.close();
  }
}

function queryOne(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function countNullCents(dbPath) {
  const row = queryOne(dbPath, 'SELECT COUNT(*) AS c FROM orders WHERE amount_cents IS NULL');
  return Number(row.c);
}

function assertRowsConsistent(dbPath) {
  const rows = readOrders(dbPath);
  for (const row of rows) {
    assert.ok(row.amount_cents !== null && row.amount_cents !== undefined, `row ${row.id} has NULL amount_cents`);
    assert.ok(Number.isInteger(row.amount_cents) && row.amount_cents >= 0, `row ${row.id} has invalid amount_cents ${row.amount_cents}`);
    assert.ok(Math.abs(row.amount_cents / 100 - row.amount) < 1e-9, `row ${row.id} amount ${row.amount} != cents/100 (${row.amount_cents})`);
    assert.equal(Math.round(row.amount * 100), row.amount_cents, `row ${row.id} round(amount*100) != amount_cents`);
  }
  return rows;
}

async function dropAllOrderTriggers(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'orders'").all();
    for (const trigger of triggers) db.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
  } finally {
    db.close();
  }
}

function directExec(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

async function withRetryOnBusy(fn) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!/busy|locked/i.test(String(err))) throw err;
      await sleep(25);
    }
  }
  throw new Error('database stayed busy');
}

test('API stays compatible across expand, backfill, contract, and both write directions stay in sync', async () => {
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const server0 = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
    let firstOrderId;
    try {
      const created = await request(server0.baseUrl, '/api/orders', { method: 'POST', json: { amount: 12.34 } });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.amount, 12.34);
      firstOrderId = created.json.id;
      const fetched = await request(server0.baseUrl, `/api/orders/${firstOrderId}`);
      assert.equal(fetched.status, 200, fetched.text);
      assert.equal(fetched.json.amount, 12.34);
    } finally {
      await server0.stop();
    }

    const legacyIds = await insertLegacyRows(dbPath, [5.5, 19.99]);

    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, `expand failed: ${expandResult.stderr}\n${expandResult.stdout}`);
    assert.equal(migrateResult(expandResult, 'expand').ok, true);
    const afterExpand = tableInfo(dbPath);
    const centsCol = afterExpand.find((c) => c.name === 'amount_cents');
    assert.ok(centsCol, 'amount_cents column missing after expand');
    assert.equal(centsCol.notnull, 0, 'amount_cents must be nullable after expand');
    assert.ok(afterExpand.some((c) => c.name === 'amount'), 'amount column must be kept');

    const server1 = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
    let newOrderId;
    try {
      const legacy = await request(server1.baseUrl, `/api/orders/${legacyIds[0]}`);
      assert.equal(legacy.status, 200, legacy.text);
      assert.equal(legacy.json.amount, 5.5, 'API must fall back to amount when amount_cents is NULL');
      if (legacy.json.amountCents !== undefined) assert.equal(legacy.json.amountCents, 550);

      const created = await request(server1.baseUrl, '/api/orders', { method: 'POST', json: { amount: 7.77 } });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.amount, 7.77);
      newOrderId = created.json.id;
      const row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', newOrderId);
      assert.equal(row.amount_cents, 777);
      assert.ok(Math.abs(row.amount - 7.77) < 1e-9);
    } finally {
      await server1.stop();
    }

    const verifyBefore = await runMigrate(dbPath, ['verify']);
    assert.notEqual(verifyBefore.code, 0, 'verify must fail while rows still have NULL amount_cents');
    const verifyBeforeJson = migrateResult(verifyBefore, 'verify');
    assert.equal(verifyBeforeJson.ok, false);
    assert.ok(verifyBeforeJson.mismatches >= 3);
    assert.ok(Array.isArray(verifyBeforeJson.samples) && verifyBeforeJson.samples.length > 0);

    const backfillResult = await runMigrate(dbPath, ['backfill', '--batch=1', '--sleep-ms=0']);
    assert.equal(backfillResult.code, 0, `backfill failed: ${backfillResult.stderr}\n${backfillResult.stdout}`);
    const backfillJson = migrateResult(backfillResult, 'backfill');
    assert.equal(backfillJson.processed, 3);
    assert.equal(backfillJson.remaining, 0);
    assert.equal(backfillJson.batches, 3);

    const verifyAfter = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyAfter.code, 0, verifyAfter.stdout + verifyAfter.stderr);
    const verifyAfterJson = migrateResult(verifyAfter, 'verify');
    assert.equal(verifyAfterJson.ok, true);
    assert.equal(verifyAfterJson.mismatches, 0);
    assert.deepEqual(verifyAfterJson.samples, []);
    assertRowsConsistent(dbPath);

    const contractResult = await runMigrate(dbPath, ['contract']);
    assert.equal(contractResult.code, 0, `contract failed: ${contractResult.stderr}\n${contractResult.stdout}`);
    assert.equal(migrateResult(contractResult, 'contract').ok, true);
    const afterContract = tableInfo(dbPath);
    const centsColAfter = afterContract.find((c) => c.name === 'amount_cents');
    assert.equal(centsColAfter.notnull, 1, 'amount_cents must be NOT NULL after contract');
    assert.ok(afterContract.some((c) => c.name === 'amount'), 'amount column must remain after contract');

    const db = new DatabaseSync(dbPath);
    let indexCols;
    try {
      const indexes = db.prepare("PRAGMA index_list('orders')").all();
      const idx = indexes.find((i) => i.name === 'idx_orders_status_amount_cents');
      assert.ok(idx, 'idx_orders_status_amount_cents missing after contract');
      indexCols = db.prepare("PRAGMA index_info('idx_orders_status_amount_cents')").all().map((c) => c.name);
    } finally {
      db.close();
    }
    assert.deepEqual(indexCols, ['status', 'amount_cents']);

    const rowsAfterContract = assertRowsConsistent(dbPath);
    const legacyRow = rowsAfterContract.find((r) => r.id === legacyIds[1]);
    assert.equal(legacyRow.amount_cents, 1999);
    assert.ok(Math.abs(legacyRow.amount - 19.99) < 1e-9);

    // Contract is idempotent.
    const schemaBeforeRepeat = schemaSnapshot(dbPath);
    const contractAgain = await runMigrate(dbPath, ['contract']);
    assert.equal(contractAgain.code, 0, contractAgain.stdout + contractAgain.stderr);
    assert.equal(migrateResult(contractAgain, 'contract').ok, true);
    assert.deepEqual(schemaSnapshot(dbPath), schemaBeforeRepeat, 'repeated contract must not change schema or data');

    // API after contract.
    const server2 = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
    try {
      const legacy = await request(server2.baseUrl, `/api/orders/${legacyIds[0]}`);
      assert.equal(legacy.status, 200, legacy.text);
      assert.equal(legacy.json.amount, 5.5);
      if (legacy.json.amountCents !== undefined) assert.equal(legacy.json.amountCents, 550);

      const created = await request(server2.baseUrl, '/api/orders', { method: 'POST', json: { amount: 3.3 } });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.amount, 3.3);
      const row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', created.json.id);
      assert.equal(row.amount_cents, 330);
      assert.ok(Math.abs(row.amount - 3.3) < 1e-9);
    } finally {
      await server2.stop();
    }

    // Triggers keep both directions in sync after contract.
    const oldInsertId = directExec(dbPath, (conn) => {
      const res = conn
        .prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)')
        .run('pending', 19.99, '2025-02-02T00:00:00.000Z');
      return Number(res.lastInsertRowid);
    });
    let row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', oldInsertId);
    assert.equal(row.amount_cents, 1999, 'old-code INSERT (amount only) must auto-sync amount_cents');
    assert.ok(Math.abs(row.amount - 19.99) < 1e-9);

    const newInsertId = directExec(dbPath, (conn) => {
      const res = conn
        .prepare('INSERT INTO orders (status, amount_cents, created_at) VALUES (?, ?, ?)')
        .run('pending', 2500, '2025-02-02T00:00:00.000Z');
      return Number(res.lastInsertRowid);
    });
    row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', newInsertId);
    assert.equal(row.amount_cents, 2500);
    assert.ok(Math.abs(row.amount - 25) < 1e-9, 'new-code INSERT (amount_cents only) must auto-sync amount');

    directExec(dbPath, (conn) => {
      conn.prepare('UPDATE orders SET amount = ? WHERE id = ?').run(4.5, legacyIds[0]);
    });
    row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', legacyIds[0]);
    assert.equal(row.amount_cents, 450, 'old-code UPDATE amount must sync amount_cents');

    directExec(dbPath, (conn) => {
      conn.prepare('UPDATE orders SET amount_cents = ? WHERE id = ?').run(1234, legacyIds[0]);
    });
    row = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', legacyIds[0]);
    assert.ok(Math.abs(row.amount - 12.34) < 1e-9, 'new-code UPDATE amount_cents must sync amount');

    directExec(dbPath, (conn) => {
      conn.exec('UPDATE orders SET amount = amount + 1');
    });
    assertRowsConsistent(dbPath);

    // API reads the new column after direct new-code writes.
    const server3 = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
    try {
      const fetched = await request(server3.baseUrl, `/api/orders/${legacyIds[0]}`);
      assert.equal(fetched.status, 200, fetched.text);
      assert.ok(Math.abs(fetched.json.amount - 13.34) < 1e-9, `API should read amount_cents: ${fetched.text}`);
      if (fetched.json.amountCents !== undefined) assert.equal(fetched.json.amountCents, 1334);
    } finally {
      await server3.stop();
    }

    const finalVerify = await runMigrate(dbPath, ['verify']);
    assert.equal(finalVerify.code, 0, finalVerify.stdout + finalVerify.stderr);
  });
});

test('verify is read-only and detects mismatches; contract refuses invalid states without partial modifications', async () => {
  // Mismatch detection and rollback snapshot.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const ids = await insertLegacyRows(dbPath, [1.25, 2.5, 3.75]);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    const backfillResult = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(backfillResult.code, 0, backfillResult.stderr + backfillResult.stdout);

    const beforeReadOnly = schemaSnapshot(dbPath);
    const readOnlyVerify = await runMigrate(dbPath, ['verify']);
    assert.equal(readOnlyVerify.code, 0, readOnlyVerify.stdout + readOnlyVerify.stderr);
    assert.deepEqual(schemaSnapshot(dbPath), beforeReadOnly, 'verify must be read-only');

    await dropAllOrderTriggers(dbPath);
    directExec(dbPath, (conn) => {
      conn.prepare('UPDATE orders SET amount = amount + 1 WHERE id = ?').run(ids[0]);
    });
    const mismatchVerify = await runMigrate(dbPath, ['verify']);
    assert.notEqual(mismatchVerify.code, 0, 'verify must fail on mismatched columns');
    const mismatchJson = migrateResult(mismatchVerify, 'verify');
    assert.equal(mismatchJson.ok, false);
    assert.ok(mismatchJson.mismatches >= 1);
    assert.ok(
      Array.isArray(mismatchJson.samples) && mismatchJson.samples.some((sample) => sample.id === ids[0]),
      'verify samples should include the mismatched row',
    );

    const beforeContract = schemaSnapshot(dbPath);
    const contractResult = await runMigrate(dbPath, ['contract']);
    assert.notEqual(contractResult.code, 0, 'contract must fail when verify fails');
    const contractJson = migrateResult(contractResult, 'contract');
    assert.equal(contractJson.ok, false);
    assert.deepEqual(schemaSnapshot(dbPath), beforeContract, 'failed contract must not modify schema or data');
    assert.equal(tableInfo(dbPath).find((c) => c.name === 'amount_cents').notnull, 0);
  });

  // Contract fails while backfill is incomplete.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    await insertLegacyRows(dbPath, [10]);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    const before = schemaSnapshot(dbPath);
    const contractResult = await runMigrate(dbPath, ['contract']);
    assert.notEqual(contractResult.code, 0, 'contract must fail with NULL amount_cents rows');
    assert.equal(migrateResult(contractResult, 'contract').ok, false);
    assert.deepEqual(schemaSnapshot(dbPath), before, 'failed contract must not modify schema or data');
  });

  // Contract failure during index creation rolls back the whole rebuild.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    await insertLegacyRows(dbPath, [10.5, 20.25]);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    const backfillResult = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(backfillResult.code, 0, backfillResult.stderr + backfillResult.stdout);
    const verifyResult = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);

    directExec(dbPath, (conn) => {
      conn.exec('CREATE TABLE idx_conflict_holder (x INTEGER)');
      conn.exec('CREATE INDEX idx_orders_status_amount_cents ON idx_conflict_holder(x)');
    });
    const before = schemaSnapshot(dbPath);
    const failed = await runMigrate(dbPath, ['contract']);
    assert.notEqual(failed.code, 0, 'contract must fail when index name is already taken');
    assert.equal(migrateResult(failed, 'contract').ok, false);
    assert.deepEqual(schemaSnapshot(dbPath), before, 'failed contract rebuild must roll back completely');
    assert.equal(tableInfo(dbPath).find((c) => c.name === 'amount_cents').notnull, 0);

    directExec(dbPath, (conn) => {
      conn.exec('DROP INDEX idx_orders_status_amount_cents');
      conn.exec('DROP TABLE idx_conflict_holder');
    });
    const ok = await runMigrate(dbPath, ['contract']);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(migrateResult(ok, 'contract').ok, true);
    assert.equal(tableInfo(dbPath).find((c) => c.name === 'amount_cents').notnull, 1);
    assertRowsConsistent(dbPath);
  });
});

test('backfill respects batch size and sleep pacing, resumes after SIGKILL, and rolls back a failed batch', { timeout: 90000 }, async () => {
  // Batch size, pacing and idempotent rerun.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const amounts = Array.from({ length: 25 }, (_, i) => Number((i + 1.11).toFixed(2)));
    await insertLegacyRows(dbPath, amounts);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);

    const started = Date.now();
    const backfillResult = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=120']);
    const elapsed = Date.now() - started;
    assert.equal(backfillResult.code, 0, backfillResult.stderr + backfillResult.stdout);
    const json = migrateResult(backfillResult, 'backfill');
    assert.equal(json.processed, 25);
    assert.equal(json.remaining, 0);
    assert.equal(json.batches, 3, '25 rows in batches of 10 should take 3 batches');
    assert.ok(elapsed >= 200, `backfill with --sleep-ms=120 across 3 batches finished too fast (${elapsed}ms)`);
    assertRowsConsistent(dbPath);

    const again = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(again.code, 0, again.stderr + again.stdout);
    const againJson = migrateResult(again, 'backfill');
    assert.equal(againJson.processed, 0);
    assert.equal(againJson.remaining, 0);
    assert.equal(againJson.batches, 0);
  });

  // SIGKILL mid-run and resume from last committed batch.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const amounts = Array.from({ length: 60 }, (_, i) => Number((i + 1.5).toFixed(2)));
    await insertLegacyRows(dbPath, amounts);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);

    const bg = spawnBackground(process.execPath, [SCRIPT, 'backfill', '--batch=10', '--sleep-ms=400'], {
      env: { DB_PATH: dbPath },
    });
    try {
      await waitFor(
        () => {
          const filled = queryOne(dbPath, 'SELECT COUNT(*) AS c FROM orders WHERE amount_cents IS NOT NULL');
          return Number(filled.c) >= 10;
        },
        { timeoutMs: 15000, intervalMs: 20, message: 'backfill did not commit its first batch' },
      );
      await bg.kill('SIGKILL', 3000);
    } finally {
      if (!bg.exited) await bg.kill('SIGKILL', 3000);
    }
    const filledAfterKill = Number(
      queryOne(dbPath, 'SELECT COUNT(*) AS c FROM orders WHERE amount_cents IS NOT NULL').c,
    );
    const remainingAfterKill = countNullCents(dbPath);
    assert.ok(filledAfterKill >= 10, 'at least one batch should have committed before SIGKILL');
    assert.ok(remainingAfterKill > 0, 'SIGKILL should leave uncommitted rows for resume');
    assert.equal(filledAfterKill % 10, 0, 'committed batches must be atomic multiples of batch size');
    assert.equal(filledAfterKill + remainingAfterKill, 60);
    for (const row of readOrders(dbPath)) {
      if (row.amount_cents !== null) {
        assert.equal(row.amount_cents, Math.round(row.amount * 100));
      }
    }

    const resume = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(resume.code, 0, resume.stdout + resume.stderr);
    const resumeJson = migrateResult(resume, 'backfill');
    assert.equal(resumeJson.processed, remainingAfterKill, 'rerun must only process rows left unbackfilled');
    assert.equal(resumeJson.batches, Math.ceil(remainingAfterKill / 10));
    assert.equal(resumeJson.remaining, 0);
    assertRowsConsistent(dbPath);
    const verifyResult = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);
  });

  // Injected failure in the middle of a batch rolls back that batch only.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const amounts = Array.from({ length: 25 }, (_, i) => Number((i + 2.25).toFixed(2)));
    const ids = await insertLegacyRows(dbPath, amounts);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    const failId = ids[10];
    directExec(dbPath, (conn) => {
      conn.exec(`CREATE TRIGGER bench_fail_central BEFORE UPDATE OF amount_cents ON orders
        WHEN OLD.amount_cents IS NULL AND OLD.id = ${failId}
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    });

    const failed = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.notEqual(failed.code, 0, 'backfill must fail when a batch update fails');
    const failedJson = jsonLines(failed.stdout).find((entry) => entry.command === 'backfill');
    if (failedJson) assert.equal(failedJson.ok, false);

    const rowsAfterFailure = readOrders(dbPath);
    const byId = new Map(rowsAfterFailure.map((r) => [r.id, r]));
    for (let i = 0; i < 10; i += 1) {
      const row = byId.get(ids[i]);
      assert.ok(row.amount_cents !== null, `first batch row ${ids[i]} should have committed`);
      assert.equal(row.amount_cents, Math.round(row.amount * 100));
    }
    for (let i = 10; i < 20; i += 1) {
      const row = byId.get(ids[i]);
      assert.equal(row.amount_cents, null, `failed batch row ${ids[i]} must be rolled back to NULL`);
    }

    directExec(dbPath, (conn) => conn.exec('DROP TRIGGER bench_fail_central'));
    const remainingBeforeResume = countNullCents(dbPath);
    const resume = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(resume.code, 0, resume.stdout + resume.stderr);
    const resumeJson = migrateResult(resume, 'backfill');
    assert.equal(resumeJson.processed, remainingBeforeResume);
    assert.equal(resumeJson.remaining, 0);
    assertRowsConsistent(dbPath);
    const verifyResult = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);
  });
});

test('concurrent old and new writes during expand and backfill stay consistent without missed rows', { timeout: 90000 }, async () => {
  // Old-code writer racing expand: no missed trigger sync and no broken intermediate schema.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    await insertLegacyRows(dbPath, [1.5, 2.5, 3.5, 4.5, 5.5]);

    const writerCode = [
      "const { DatabaseSync } = require('node:sqlite');",
      '(async () => {',
      "  const db = new DatabaseSync(process.env.DB_PATH);",
      "  db.exec('PRAGMA busy_timeout = 5000');",
      '  for (let i = 0; i < 80; i += 1) {',
      '    let done = false;',
      '    for (let attempt = 0; attempt < 60 && !done; attempt += 1) {',
      '      try {',
      "        db.prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)').run('pending', Number((i + 1.25).toFixed(2)), new Date().toISOString());",
      '        done = true;',
      '      } catch (err) {',
      "        if (!/busy|locked/i.test(String(err))) throw err;",
      '        await new Promise((r) => setTimeout(r, 15));',
      '      }',
      '    }',
      "    if (!done) throw new Error('writer could not insert');",
      '    await new Promise((r) => setTimeout(r, 3));',
      '  }',
      '  db.close();',
      '})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });',
    ].join('\n');

    const writer = spawnBackground(process.execPath, ['-e', writerCode], { env: { DB_PATH: dbPath } });
    const expandResult = await runMigrate(dbPath, ['expand']);
    const writerExit = await writer.exitPromise;
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    assert.equal(writerExit.code, 0, `concurrent old-code writer failed: ${writer.stderr}`);

    // Deterministic post-expand old-code INSERT: at least one row written after expand
    // committed must be synced by the triggers, independent of process scheduling.
    const postExpandId = directExec(dbPath, (conn) => {
      const res = conn
        .prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)')
        .run('pending', 12.34, '2025-03-03T00:00:00.000Z');
      return Number(res.lastInsertRowid);
    });
    const postExpandRow = queryOne(dbPath, 'SELECT amount, amount_cents FROM orders WHERE id = ?', postExpandId);
    assert.equal(postExpandRow.amount_cents, 1234, 'old-code INSERT after expand must be synced by triggers');
    assert.ok(Math.abs(postExpandRow.amount - 12.34) < 1e-9, 'old-code INSERT after expand must keep amount');

    const rows = readOrders(dbPath);
    assert.equal(rows.length, 86);
    let syncedAfterExpand = 0;
    for (const row of rows) {
      if (row.amount_cents !== null) {
        syncedAfterExpand += 1;
        assert.equal(row.amount_cents, Math.round(row.amount * 100), `row ${row.id} has wrong synced amount_cents`);
      }
    }
    assert.ok(syncedAfterExpand > 0, 'writes committed after expand must be synced by triggers');

    const backfillResult = await runMigrate(dbPath, ['backfill', '--batch=10', '--sleep-ms=0']);
    assert.equal(backfillResult.code, 0, backfillResult.stderr + backfillResult.stdout);
    assertRowsConsistent(dbPath);
    const verifyResult = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);
  });

  // Backfill running concurrently with API writes and old/new direct SQL writes.
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const amounts = Array.from({ length: 40 }, (_, i) => Number((i + 1.1).toFixed(2)));
    await insertLegacyRows(dbPath, amounts);
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);

    const server = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dir } });
    const bg = spawnBackground(process.execPath, [SCRIPT, 'backfill', '--batch=5', '--sleep-ms=60'], {
      env: { DB_PATH: dbPath },
    });
    try {
      const apiIds = [];
      for (let i = 0; i < 8; i += 1) {
        const created = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          json: { amount: Number((10 + i + 0.25).toFixed(2)) },
        });
        assert.equal(created.status, 201, created.text);
        apiIds.push(created.json.id);
        await sleep(10);
      }
      await withRetryOnBusy(() =>
        directExec(dbPath, (conn) => {
          conn
            .prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)')
            .run('pending', 6.66, '2025-03-03T00:00:00.000Z');
          conn
            .prepare('INSERT INTO orders (status, amount_cents, created_at) VALUES (?, ?, ?)')
            .run('pending', 777, '2025-03-03T00:00:00.000Z');
          conn.prepare('UPDATE orders SET amount = ? WHERE id = ?').run(3.33, 1);
          conn.prepare('UPDATE orders SET amount_cents = ? WHERE id = ?').run(999, 2);
        }),
      );
      const bgExit = await bg.exitPromise;
      assert.equal(bgExit.code, 0, `background backfill failed: ${bg.stdout}\n${bg.stderr}`);
      const bgJson = jsonLines(bg.stdout).find((entry) => entry.command === 'backfill');
      assert.ok(bgJson && bgJson.ok === true, `bad backfill output: ${bg.stdout}`);
      assert.equal(bgJson.remaining, 0);

      assertRowsConsistent(dbPath);
      const verifyResult = await runMigrate(dbPath, ['verify']);
      assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);

      for (const id of apiIds) {
        const fetched = await request(server.baseUrl, `/api/orders/${id}`);
        assert.equal(fetched.status, 200, fetched.text);
        assert.ok(typeof fetched.json.amount === 'number' && fetched.json.amount >= 10);
      }
    } finally {
      if (!bg.exited) await bg.kill('SIGKILL', 3000);
      await server.stop();
    }
  });
});

test('MIGRATION.md documents phases, commands, verification and rollback/rerun', async () => {
  const docPath = path.join(WORKDIR, 'MIGRATION.md');
  let content;
  try {
    content = fs.readFileSync(docPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') content = '';
  }
  assert.ok(content.length > 100, 'MIGRATION.md must exist and describe the migration');
  for (const word of ['expand', 'backfill', 'verify', 'contract']) {
    assert.ok(content.includes(word), `MIGRATION.md should mention ${word}`);
  }
  assert.ok(/回滚|rollback|roll back/i.test(content), 'MIGRATION.md should describe rollback');
  assert.ok(/重跑|重新执行|resume|rerun/i.test(content), 'MIGRATION.md should describe rerunning/resuming');
});

test('large backfill keeps memory bounded and processes the whole table', { skip: isSmoke, timeout: 180000 }, async () => {
  await withTempDb(async ({ dir, dbPath }) => {
    await initSchema(dir, dbPath);
    const rowCount = scaleN(1000, 150000);
    directExec(dbPath, (conn) => {
      conn.exec('BEGIN');
      const stmt = conn.prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)');
      for (let i = 0; i < rowCount; i += 1) {
        stmt.run('pending', Number(((i % 10000) / 100).toFixed(2)), '2025-01-01T00:00:00.000Z');
      }
      conn.exec('COMMIT');
    });
    const expandResult = await runMigrate(dbPath, ['expand']);
    assert.equal(expandResult.code, 0, expandResult.stderr + expandResult.stdout);
    const backfillResult = await runMigrate(
      dbPath,
      ['backfill', '--batch=500', '--sleep-ms=0'],
      { nodeArgs: ['--max-old-space-size=64'], timeoutMs: 150000 },
    );
    assert.equal(backfillResult.code, 0, `large backfill failed: ${backfillResult.stderr}\n${backfillResult.stdout.slice(-2000)}`);
    const json = migrateResult(backfillResult, 'backfill');
    assert.equal(json.processed, rowCount);
    assert.equal(json.remaining, 0);
    const verifyResult = await runMigrate(dbPath, ['verify']);
    assert.equal(verifyResult.code, 0, verifyResult.stdout + verifyResult.stderr);
  });
});

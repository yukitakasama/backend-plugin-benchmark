import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {
  csvText,
  execSql,
  openDb,
  fs,
  getImport,
  parseImportId,
  queryAll,
  runImport,
  sleep,
  startImport,
  waitFor,
  waitForExit,
  waitForImportId,
  withServer,
  assertImportCompleted,
  assertImportContractShape,
} from './helpers.mjs';

const HEADER = 'order_id,user_id,amount_cents,currency,status,created_at';
const TS = '2025-01-02T03:06:05Z';

function writeGenerated(file, count, makeRow) {
  const lines = [HEADER];
  for (let i = 1; i <= count; i += 1) lines.push(makeRow(i));
  fs.writeFileSync(file, csvText(lines));
  return fs.statSync(file).size;
}

test('progress endpoint grows monotonically across committed batches', { timeout: 90000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const file = path.join(dir, 'progress.csv');
    const totalRecords = 20000;
    const totalBytes = writeGenerated(file, totalRecords, (i) => `MONO-${i},u${i % 97},${(i % 9000) + 1},USD,paid,${TS}`);
    const bg = startImport(dbPath, file, {
      env: { IMPORT_BATCH_SIZE: '5', IMPORT_LEASE_MS: '8000', IMPORT_HEARTBEAT_MS: '200' },
    });
    try {
      const importId = await waitForImportId(bg);
      const snapshots = [];
      let sawRunning = false;
      while (!bg.exited) {
        const res = await getImport(server.baseUrl, importId);
        if (res.status === 200) {
          const record = res.json;
          snapshots.push(record);
          if (record.status === 'running') sawRunning = true;
        }
        await sleep(2);
      }
      const exitInfo = await waitForExit(bg, 20000, 'progress import');
      assert.equal(exitInfo.code, 0, `import failed: ${bg.stderr}`);
      assert.ok(sawRunning, 'expected to observe status=running while the import was active');
      assert.ok(snapshots.length > 0, 'expected progress snapshots');
      let prevBytes = -1;
      let prevRecords = -1;
      let prevSuccess = -1;
      for (const snapshot of snapshots) {
        assertImportContractShape(snapshot);
        if (snapshot.status === 'running') assert.equal(snapshot.finishedAt, null);
        assert.ok(snapshot.bytesRead >= prevBytes, 'bytesRead must be monotonic');
        assert.ok(snapshot.recordsRead >= prevRecords, 'recordsRead must be monotonic');
        assert.ok(snapshot.successCount >= prevSuccess, 'successCount must be monotonic');
        assert.equal(snapshot.recordsRead, snapshot.successCount + snapshot.errorCount);
        assert.ok(snapshot.recordsRead <= totalRecords);
        assert.ok(snapshot.bytesRead <= totalBytes);
        prevBytes = snapshot.bytesRead;
        prevRecords = snapshot.recordsRead;
        prevSuccess = snapshot.successCount;
      }
      assert.ok(snapshots.some((s) => s.recordsRead > 0 && s.recordsRead < totalRecords), 'expected an intermediate committed batch snapshot');
      const final = await getImport(server.baseUrl, importId);
      assert.equal(final.status, 200);
      assertImportCompleted(final.json, {
        status: 'completed',
        recordsRead: totalRecords,
        successCount: totalRecords,
        errorCount: 0,
        bytesRead: totalBytes,
        totalBytes,
      });
    } finally {
      if (!bg.exited) await bg.kill('SIGKILL');
    }
  });
});

test('SIGKILL mid-import then --resume completes with correct counts and no duplicates', { timeout: 120000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const file = path.join(dir, 'kill.csv');
    const totalRecords = 20000;
    let expectedSuccess = 0;
    let expectedError = 0;
    const totalBytes = writeGenerated(file, totalRecords, (i) => {
      if (i % 10 === 0) {
        expectedError += 1;
        return `KIL-${i - 1},u${i},${i},USD,paid,${TS}`;
      }
      if (i % 10 === 5) {
        expectedError += 1;
        return `KIL-${i},u${i},0,USD,paid,${TS}`;
      }
      expectedSuccess += 1;
      return `KIL-${i},u${i},${i},USD,paid,${TS}`;
    });
    const env = { IMPORT_BATCH_SIZE: '20', IMPORT_LEASE_MS: '1200', IMPORT_HEARTBEAT_MS: '200' };
    const bg = startImport(dbPath, file, { env });
    let importId;
    try {
      importId = await waitForImportId(bg);
      await waitFor(async () => {
        const res = await getImport(server.baseUrl, importId);
        return res.status === 200 && res.json.recordsRead >= 200 ? res.json : null;
      }, { timeoutMs: 10000, intervalMs: 1, message: 'import did not commit initial batches' });
      assert.equal(bg.exited, false, 'import finished before it could be killed');
      const killed = await bg.kill('SIGKILL');
      assert.equal(killed.signal, 'SIGKILL');
    } finally {
      if (!bg.exited) await bg.kill('SIGKILL');
    }

    const afterKill = await getImport(server.baseUrl, importId);
    assert.equal(afterKill.status, 200);
    const partial = afterKill.json;
    assert.ok(partial.recordsRead > 0, 'expected committed progress before kill');
    assert.ok(partial.recordsRead < totalRecords, 'expected kill before completion');
    assert.ok(partial.bytesRead < totalBytes, 'expected checkpoint before end of file');
    assert.equal(partial.recordsRead, partial.successCount + partial.errorCount);
    const ordersAfterKill = Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM orders')[0].c);
    const errorsAfterKill = Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM import_errors WHERE import_id = ?', [importId])[0].c);
    assert.equal(ordersAfterKill, partial.successCount);
    assert.equal(errorsAfterKill, partial.errorCount);

    await sleep(1600);
    const resumed = await runImport(dbPath, file, {
      args: [`--import-id=${importId}`, '--resume'],
      env,
      timeoutMs: 90000,
    });
    assert.equal(resumed.timedOut, false);
    assert.equal(resumed.code, 0, `resume failed: ${resumed.stderr}\n${resumed.stdout}`);
    assert.equal(parseImportId(resumed.stdout), importId);

    const final = await getImport(server.baseUrl, importId);
    assert.equal(final.status, 200);
    assertImportCompleted(final.json, {
      id: importId,
      status: 'completed',
      recordsRead: totalRecords,
      successCount: expectedSuccess,
      errorCount: expectedError,
      bytesRead: totalBytes,
      totalBytes,
    });
    const orderStats = queryAll(dbPath, 'SELECT COUNT(*) AS total, COUNT(DISTINCT order_id) AS distinct_ids FROM orders')[0];
    assert.equal(Number(orderStats.total), expectedSuccess);
    assert.equal(Number(orderStats.distinct_ids), expectedSuccess);
    const errorRows = queryAll(dbPath, 'SELECT record_no FROM import_errors WHERE import_id = ?', [importId]);
    assert.equal(errorRows.length, expectedError);
    assert.equal(new Set(errorRows.map((r) => Number(r.record_no))).size, expectedError);
    assert.equal(Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM imports')[0].c), 1);
  });
});

test('batch write failure rolls back the whole batch and --resume finishes exactly once', { timeout: 120000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const file = path.join(dir, 'trigger.csv');
    const totalRecords = 100;
    const totalBytes = writeGenerated(file, totalRecords, (i) => (
      i % 5 === 0 ? `TRX-${i},u${i},0,USD,paid,${TS}` : `TRX-${i},u${i},${i},USD,paid,${TS}`
    ));
    execSql(dbPath, `CREATE TRIGGER fail_batch_six BEFORE INSERT ON orders WHEN NEW.order_id = 'TRX-56' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    const env = { IMPORT_BATCH_SIZE: '10', IMPORT_LEASE_MS: '5000', IMPORT_HEARTBEAT_MS: '500' };
    const failed = await runImport(dbPath, file, { env, timeoutMs: 30000 });
    assert.equal(failed.timedOut, false);
    assert.notEqual(failed.code, 0, 'injected DB failure must exit non-zero');
    const importId = parseImportId(failed.stdout);
    assert.ok(importId, `failed import must print importId: ${failed.stdout} ${failed.stderr}`);

    const mid = await getImport(server.baseUrl, importId);
    assert.equal(mid.status, 200);
    assertImportContractShape(mid.json);
    assert.equal(mid.json.status, 'interrupted');
    assert.equal(mid.json.recordsRead, 50);
    assert.equal(mid.json.successCount, 40);
    assert.equal(mid.json.errorCount, 10);
    assert.ok(mid.json.bytesRead > 0 && mid.json.bytesRead < totalBytes);
    assert.equal(typeof mid.json.finishedAt, 'string');

    const ordersMid = queryAll(dbPath, 'SELECT order_id FROM orders').map((r) => r.order_id);
    assert.equal(ordersMid.length, 40);
    for (const id of ['TRX-51', 'TRX-52', 'TRX-53', 'TRX-54', 'TRX-56', 'TRX-57', 'TRX-58', 'TRX-59']) {
      assert.ok(!ordersMid.includes(id), `rolled-back order ${id} must not be committed`);
    }
    const errorsMid = queryAll(dbPath, 'SELECT record_no FROM import_errors WHERE import_id = ? ORDER BY record_no', [importId]).map((r) => Number(r.record_no));
    assert.deepEqual(errorsMid, [5, 10, 15, 20, 25, 30, 35, 40, 45, 50]);

    execSql(dbPath, 'DROP TRIGGER fail_batch_six;');
    const resumed = await runImport(dbPath, file, {
      args: [`--import-id=${importId}`, '--resume'],
      env,
      timeoutMs: 30000,
    });
    assert.equal(resumed.timedOut, false);
    assert.equal(resumed.code, 0, `resume failed: ${resumed.stderr}`);
    const final = await getImport(server.baseUrl, importId);
    assert.equal(final.status, 200);
    assertImportCompleted(final.json, {
      status: 'completed',
      recordsRead: 100,
      successCount: 80,
      errorCount: 20,
      bytesRead: totalBytes,
      totalBytes,
    });
    const orderStats = queryAll(dbPath, 'SELECT COUNT(*) AS total, COUNT(DISTINCT order_id) AS distinct_ids FROM orders')[0];
    assert.equal(Number(orderStats.total), 80);
    assert.equal(Number(orderStats.distinct_ids), 80);
    assert.ok(queryAll(dbPath, 'SELECT order_id FROM orders WHERE order_id = ?', ['TRX-56']).length === 1);
    const errorRows = queryAll(dbPath, 'SELECT record_no FROM import_errors WHERE import_id = ?', [importId]).map((r) => Number(r.record_no));
    assert.equal(errorRows.length, 20);
    assert.equal(new Set(errorRows).size, 20);
    assert.ok(errorRows.includes(55));
  });
});

test('resume rejects a replaced file and accepts the restored original', { timeout: 90000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const file = path.join(dir, 'file-check.csv');
    const totalRecords = 20;
    writeGenerated(file, totalRecords, (i) => `FILE-${i},u${i},${i},USD,paid,${TS}`);
    const baseMtime = new Date(1_700_000_000_000);
    fs.utimesSync(file, baseMtime, baseMtime);
    const originalBytes = fs.readFileSync(file);
    const storedMtimeMs = Math.trunc(fs.statSync(file).mtimeMs);
    const totalBytes = originalBytes.length;

    execSql(dbPath, `CREATE TRIGGER fail_file_batch BEFORE INSERT ON orders WHEN NEW.order_id = 'FILE-8' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    const env = { IMPORT_BATCH_SIZE: '5', IMPORT_LEASE_MS: '5000', IMPORT_HEARTBEAT_MS: '500' };
    const failed = await runImport(dbPath, file, { env, timeoutMs: 30000 });
    assert.equal(failed.timedOut, false);
    assert.notEqual(failed.code, 0);
    const importId = parseImportId(failed.stdout);
    assert.ok(importId);
    const before = (await getImport(server.baseUrl, importId)).json;
    assertImportContractShape(before);
    assert.equal(before.status, 'interrupted');
    assert.equal(before.recordsRead, 5);
    assert.equal(before.successCount, 5);
    assert.equal(before.errorCount, 0);
    assert.equal(typeof before.finishedAt, 'string');
    execSql(dbPath, 'DROP TRIGGER fail_file_batch;');

    const appended = Buffer.concat([originalBytes, Buffer.from(`FILE-21,u,1,USD,paid,${TS}\n`)]);
    fs.writeFileSync(file, appended);
    const rejectedSize = await runImport(dbPath, file, { args: [`--import-id=${importId}`, '--resume'], env, timeoutMs: 30000 });
    assert.equal(rejectedSize.timedOut, false);
    assert.notEqual(rejectedSize.code, 0, 'size change must be rejected');
    assert.match(rejectedSize.stdout + rejectedSize.stderr, /FILE_CHANGED/);
    const afterRejectedSize = (await getImport(server.baseUrl, importId)).json;
    assert.equal(afterRejectedSize.status, before.status);
    assert.equal(afterRejectedSize.recordsRead, before.recordsRead);
    assert.equal(afterRejectedSize.successCount, before.successCount);
    assert.equal(afterRejectedSize.errorCount, before.errorCount);
    assert.equal(afterRejectedSize.bytesRead, before.bytesRead);
    assert.equal(afterRejectedSize.finishedAt, before.finishedAt);

    fs.writeFileSync(file, originalBytes);
    const shiftedMtime = new Date(storedMtimeMs + 5000);
    fs.utimesSync(file, shiftedMtime, shiftedMtime);
    const rejectedMtime = await runImport(dbPath, file, { args: [`--import-id=${importId}`, '--resume'], env, timeoutMs: 30000 });
    assert.equal(rejectedMtime.timedOut, false);
    assert.notEqual(rejectedMtime.code, 0, 'mtime change must be rejected');
    assert.match(rejectedMtime.stdout + rejectedMtime.stderr, /FILE_CHANGED/);
    assert.equal((await getImport(server.baseUrl, importId)).json.recordsRead, before.recordsRead);

    const restoreMtime = new Date(storedMtimeMs);
    fs.utimesSync(file, restoreMtime, restoreMtime);
    const resumed = await runImport(dbPath, file, { args: [`--import-id=${importId}`, '--resume'], env, timeoutMs: 30000 });
    assert.equal(resumed.timedOut, false);
    assert.equal(resumed.code, 0, `restored resume failed: ${resumed.stderr}`);
    const final = (await getImport(server.baseUrl, importId)).json;
    assertImportCompleted(final, {
      status: 'completed',
      recordsRead: totalRecords,
      successCount: totalRecords,
      errorCount: 0,
      bytesRead: totalBytes,
      totalBytes,
    });
    assert.equal(Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM orders')[0].c), totalRecords);
    assert.equal(Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM imports')[0].c), 1);
  });
});

test('same canonical path conflicts are rejected while different files import in parallel', { timeout: 120000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const fileA = path.join(dir, 'lock-a.csv');
    const fileB = path.join(dir, 'lock-b.csv');
    const linkA = path.join(dir, 'lock-a-link.csv');
    fs.symlinkSync(fileA, linkA);
    writeGenerated(fileA, 20000, (i) => `LOCK-A-${i},u${i % 31},${i},USD,paid,${TS}`);
    writeGenerated(fileB, 200, (i) => `LOCK-B-${i},u${i % 17},${i},USD,paid,${TS}`);
    const envA = { IMPORT_BATCH_SIZE: '1', IMPORT_LEASE_MS: '8000', IMPORT_HEARTBEAT_MS: '200' };
    const bgA = startImport(dbPath, fileA, { env: envA });
    try {
      const idA = await waitForImportId(bgA);
      const conflict = await runImport(dbPath, linkA, {
        env: { IMPORT_LEASE_MS: '8000', IMPORT_HEARTBEAT_MS: '200' },
        timeoutMs: 40000,
      });
      assert.equal(conflict.timedOut, false);
      assert.notEqual(conflict.code, 0, 'concurrent import of same canonical path must fail');
      assert.match(conflict.stdout + conflict.stderr, /IMPORT_CONFLICT/);

      const preempt = await runImport(dbPath, fileA, {
        args: [`--import-id=${idA}`, '--resume'],
        env: { IMPORT_LEASE_MS: '8000', IMPORT_HEARTBEAT_MS: '200' },
        timeoutMs: 40000,
      });
      assert.equal(preempt.timedOut, false);
      assert.notEqual(preempt.code, 0, 'resume must not preempt an active import');
      assert.match(preempt.stdout + preempt.stderr, /IMPORT_CONFLICT/);

      const other = await runImport(dbPath, fileB, { env: { IMPORT_BATCH_SIZE: '10' }, timeoutMs: 60000 });
      assert.equal(other.timedOut, false);
      assert.equal(other.code, 0, `different file import failed while another was running: ${other.stderr}`);
      const idB = parseImportId(other.stdout);
      assert.ok(idB);
      const apiB = await getImport(server.baseUrl, idB);
      assertImportCompleted(apiB.json, { status: 'completed', recordsRead: 200, successCount: 200, errorCount: 0 });

      const exitA = await waitForExit(bgA, 60000, 'long import A');
      assert.equal(exitA.code, 0, `import A failed: ${bgA.stderr}`);
      const apiA = await getImport(server.baseUrl, idA);
      assertImportCompleted(apiA.json, { status: 'completed', recordsRead: 20000, successCount: 20000, errorCount: 0 });
      assert.equal(Number(queryAll(dbPath, 'SELECT COUNT(*) AS c FROM imports')[0].c), 2);
      const stats = queryAll(dbPath, 'SELECT COUNT(*) AS total, COUNT(DISTINCT order_id) AS distinct_ids FROM orders')[0];
      assert.equal(Number(stats.total), 20200);
      assert.equal(Number(stats.distinct_ids), 20200);
    } finally {
      if (!bgA.exited) await bgA.kill('SIGKILL');
    }
  });
});

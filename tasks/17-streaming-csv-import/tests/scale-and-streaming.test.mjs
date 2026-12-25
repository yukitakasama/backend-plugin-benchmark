import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {
  csvText,
  fs,
  getImport,
  parseImportId,
  queryAll,
  runImport,
  sleep,
  startImport,
  waitForExit,
  waitForImportId,
  withServer,
  assertImportCompleted,
  assertImportContractShape,
} from './helpers.mjs';
import { isSmoke, scaleN } from '../../../harness/lib/bench.mjs';

const HEADER = 'order_id,user_id,amount_cents,currency,status,created_at';
const TS = '2025-01-01T00:00:00.000Z';
const PAD_USER = 'x'.repeat(40);

function largeRow(i) {
  const pattern = i % 20;
  const id = `ORD-${String(i).padStart(8, '0')}`;
  const user = `user-${String(i % 1000).padStart(8, '0')}-${PAD_USER}`;
  const amount = String((i % 9000) + 1);
  const currency = i % 3 === 0 ? 'USD' : i % 3 === 1 ? 'EUR' : 'GBP';
  const status = i % 3 === 0 ? 'paid' : i % 3 === 1 ? 'pending' : 'cancelled';
  if (pattern === 0) {
    return `ORD-${String(i - 1).padStart(8, '0')},${user},${amount},${currency},${status},${TS}`;
  }
  if (pattern === 1) return `${id},${user},0,${currency},${status},${TS}`;
  if (pattern === 2) return `${id},${user},${amount},${currency},shipped,${TS}`;
  if (pattern === 3) return `${id},"unterminated,${amount},${currency},${status},${TS}`;
  if (pattern === 4) return `${id},"user,${i} ""quoted""",${amount},${currency},${status},${TS}`;
  return `${id},${user},${amount},${currency},${status},${TS}`;
}

async function generateLargeCsv(file, count) {
  const ws = fs.createWriteStream(file);
  ws.on('error', () => {});
  let buffer = `\uFEFF${HEADER}\n`;
  for (let i = 1; i <= count; i += 1) {
    buffer += `${largeRow(i)}\n`;
    if (buffer.length >= 1024 * 1024) {
      const chunk = buffer;
      buffer = '';
      if (!ws.write(chunk)) await new Promise((resolve) => ws.once('drain', resolve));
    }
  }
  if (buffer.length > 0) {
    const chunk = buffer;
    if (!ws.write(chunk)) await new Promise((resolve) => ws.once('drain', resolve));
  }
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.end(() => resolve());
  });
  return fs.statSync(file).size;
}

function readRssKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

test('million-row style file imports in streaming mode under a 128MB heap', { timeout: scaleN(120000, 720000) }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const rows = scaleN(20000, 1000000);
    const file = path.join(dir, 'large.csv');
    const totalBytes = await generateLargeCsv(file, rows);
    const perPattern = rows / 20;
    const expectedError = perPattern * 4;
    const expectedSuccess = rows - expectedError;
    assert.ok(totalBytes > rows * 60, `expected a large CSV, got ${totalBytes} bytes for ${rows} rows`);

    const startedAt = Date.now();
    const bg = startImport(dbPath, file, { nodeArgs: ['--max-old-space-size=128'] });
    let peakKb = 0;
    let exitInfo;
    let importId;
    try {
      importId = await waitForImportId(bg, 30000);
      const deadline = Date.now() + (isSmoke ? 100000 : 660000);
      while (!bg.exited) {
        const rss = readRssKb(bg.child.pid);
        if (rss > peakKb) peakKb = rss;
        if (Date.now() > deadline) {
          await bg.kill('SIGKILL');
          throw new Error(`large import exceeded deadline (rows=${rows})`);
        }
        await sleep(20);
      }
      exitInfo = await waitForExit(bg, 5000, 'large import');
    } finally {
      if (!bg.exited) await bg.kill('SIGKILL');
    }
    const durationMs = Date.now() - startedAt;
    assert.equal(exitInfo.code, 0, `large import failed (heap-limited): ${bg.stderr}`);
    assert.equal(parseImportId(bg.stdout), importId);
    if (!isSmoke) {
      assert.ok(durationMs <= 600000, `1M-row import took ${durationMs}ms, exceeds 10 minute budget`);
    }
    if (peakKb > 0) {
      assert.ok(peakKb / 1024 < (isSmoke ? 220 : 256), `peak RSS ${(peakKb / 1024).toFixed(1)}MB exceeded bound`);
    }

    const api = await getImport(server.baseUrl, importId);
    assert.equal(api.status, 200);
    assertImportContractShape(api.json);
    assertImportCompleted(api.json, {
      id: importId,
      status: 'completed',
      fileName: 'large.csv',
      totalBytes,
      bytesRead: totalBytes,
      recordsRead: rows,
      successCount: expectedSuccess,
      errorCount: expectedError,
    });

    const orderStats = queryAll(dbPath, 'SELECT COUNT(*) AS total, COUNT(DISTINCT order_id) AS distinct_ids FROM orders')[0];
    assert.equal(Number(orderStats.total), expectedSuccess);
    assert.equal(Number(orderStats.distinct_ids), expectedSuccess);
    const errorStats = queryAll(dbPath, 'SELECT COUNT(*) AS total, COUNT(DISTINCT record_no) AS distinct_records FROM import_errors WHERE import_id = ?', [importId])[0];
    assert.equal(Number(errorStats.total), expectedError);
    assert.equal(Number(errorStats.distinct_records), expectedError);

    const sample5 = queryAll(dbPath, 'SELECT order_id, user_id, amount_cents, currency, status, created_at FROM orders WHERE order_id = ?', ['ORD-00000005']).map((r) => ({ ...r }));
    assert.deepEqual(sample5, [{
      order_id: 'ORD-00000005',
      user_id: `user-00000005-${PAD_USER}`,
      amount_cents: 6,
      currency: 'GBP',
      status: 'cancelled',
      created_at: TS,
    }]);
    const sample24 = queryAll(dbPath, 'SELECT order_id, user_id, amount_cents, currency, status, created_at FROM orders WHERE order_id = ?', ['ORD-00000024']).map((r) => ({ ...r }));
    assert.deepEqual(sample24, [{
      order_id: 'ORD-00000024',
      user_id: 'user,24 "quoted"',
      amount_cents: 25,
      currency: 'USD',
      status: 'paid',
      created_at: TS,
    }]);
    assert.equal(queryAll(dbPath, 'SELECT order_id FROM orders WHERE order_id IN (?, ?)', ['ORD-00000040', 'ORD-00000041']).length, 0);
  });
});

test('overlong and unclosed-quote lines are handled safely without corrupting counts', { timeout: 90000 }, async () => {
  await withServer(async ({ server, dbPath, dir }) => {
    const huge = 'a'.repeat(70000);
    const fileA = path.join(dir, 'overlong-newline.csv');
    fs.writeFileSync(fileA, csvText([
      HEADER,
      `LONG-1,u1,100,USD,paid,${TS}`,
      `LONG-2,"${huge}`,
      `LONG-3,u3,300,USD,paid,${TS}`,
      `LONG-4,"unclosed,100,USD,paid,${TS}`,
      `LONG-5,u5,500,USD,paid,${TS}`,
    ]));
    const totalBytesA = fs.statSync(fileA).size;
    const resA = await runImport(dbPath, fileA, { timeoutMs: 30000 });
    assert.equal(resA.timedOut, false, 'overlong line import must finish promptly');
    const idA = parseImportId(resA.stdout);
    assert.ok(idA, `expected importId even when the overlong strategy fails: ${resA.stdout} ${resA.stderr}`);
    const apiA = await getImport(server.baseUrl, idA);
    assert.equal(apiA.status, 200);
    assertImportContractShape(apiA.json);
    if (resA.code === 0) {
      assertImportCompleted(apiA.json, { status: 'completed', recordsRead: 5, successCount: 3, errorCount: 2, bytesRead: totalBytesA, totalBytes: totalBytesA });
      const errorsA = queryAll(dbPath, 'SELECT record_no, line_no, reason, raw_excerpt FROM import_errors WHERE import_id = ? ORDER BY record_no', [idA]).map((r) => ({ ...r }));
      assert.equal(errorsA.length, 2);
      assert.deepEqual(errorsA.map((e) => [e.record_no, e.line_no]), [[2, 3], [4, 5]]);
      for (const error of errorsA) {
        assert.ok(error.reason.length > 0);
        assert.equal(typeof error.raw_excerpt, 'string');
        assert.ok(error.raw_excerpt.length <= 200, 'raw_excerpt must be truncated');
      }
      assert.ok(errorsA[0].raw_excerpt.startsWith('LONG-2,"'));
      const idsA = queryAll(dbPath, 'SELECT order_id FROM orders').map((r) => r.order_id).sort();
      assert.deepEqual(idsA, ['LONG-1', 'LONG-3', 'LONG-5']);
    } else {
      assert.ok(['failed', 'interrupted'].includes(apiA.json.status), 'failure must be recorded as failed or interrupted');
      assert.equal(apiA.json.totalBytes, totalBytesA);
      assert.ok(apiA.json.bytesRead <= totalBytesA);
    }

    const fileB = path.join(dir, 'overlong-eof.csv');
    fs.writeFileSync(fileB, csvText([
      HEADER,
      `LONG-B-1,u1,100,USD,paid,${TS}`,
      `LONG-B-2,${'b'.repeat(70000)}`,
    ], { trailingNewline: false }));
    const totalBytesB = fs.statSync(fileB).size;
    const resB = await runImport(dbPath, fileB, { timeoutMs: 30000 });
    assert.equal(resB.timedOut, false);
    const idB = parseImportId(resB.stdout);
    assert.ok(idB, `expected importId for overlong EOF case: ${resB.stdout} ${resB.stderr}`);
    const apiB = await getImport(server.baseUrl, idB);
    assert.equal(apiB.status, 200);
    if (resB.code === 0) {
      assertImportCompleted(apiB.json, { status: 'completed', recordsRead: 2, successCount: 1, errorCount: 1, bytesRead: totalBytesB, totalBytes: totalBytesB });
      const errorsB = queryAll(dbPath, 'SELECT record_no, line_no, raw_excerpt FROM import_errors WHERE import_id = ?', [idB]).map((r) => ({ ...r }));
      assert.equal(errorsB.length, 1);
      assert.equal(errorsB[0].record_no, 2);
      assert.equal(errorsB[0].line_no, 3);
      assert.ok(errorsB[0].raw_excerpt.length <= 200);
      assert.ok(queryAll(dbPath, 'SELECT order_id FROM orders WHERE order_id = ?', ['LONG-B-1']).length === 1);
    } else {
      assert.ok(['failed', 'interrupted'].includes(apiB.json.status), 'failure must be recorded as failed or interrupted');
      assert.equal(apiB.json.totalBytes, totalBytesB);
    }
  });
});

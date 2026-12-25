import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  importWorkspace,
  getTmpDir,
  removeDir,
  runCommand,
  sleep,
  waitFor,
} from '../../../harness/lib/bench.mjs';
import {
  startMock,
  readOrderRow,
  readAuditRows,
} from './helpers.mjs';

// The mock upstream must exist before the workspace config module is imported,
// because UPSTREAM_URL is read from the environment at module load.
const mock = await startMock((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
});
process.env.UPSTREAM_URL = `${mock.url}/reserve`;
process.env.UPSTREAM_TIMEOUT_MS = '10000';

const dbMod = await importWorkspace('src/db.ts');
const contextMod = await importWorkspace('src/context.ts');
const service = await importWorkspace('src/order-service.ts');
const repository = await importWorkspace('src/repository.ts');
const cache = await importWorkspace('src/cache.ts');
const httpClient = await importWorkspace('src/http-client.ts');
const events = await importWorkspace('src/events.ts');

after(async () => {
  await mock.close();
});

let payloadCounter = 0;
function payload(overrides = {}) {
  payloadCounter += 1;
  return {
    customerEmail: `direct-${payloadCounter}@example.com`,
    amountCents: 100 + payloadCounter,
    currency: 'USD',
    ...overrides,
  };
}

function pickContext(value) {
  return {
    requestId: value.requestId,
    tenantId: value.tenantId,
    userId: value.userId,
  };
}

function inContext(context, fn) {
  return contextMod.runWithContext(context, fn);
}

async function withDirectDb(fn) {
  const dir = await getTmpDir('bench20-direct-');
  try {
    const dbPath = path.join(dir, 'direct.sqlite');
    dbMod.initDb(dbPath);
    return await fn(dbPath, dir);
  } finally {
    try {
      dbMod.getDb().close();
    } catch {
      // already closed
    }
    await removeDir(dir);
  }
}

function callbackResult(invoke) {
  let count = 0;
  let first = null;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('callback was not called within 2000ms')), 2000);
    const settle = () => {
      clearTimeout(timer);
      setTimeout(() => resolve({ err: first.err, value: first.value, count }), 50);
    };
    try {
      invoke((err, value) => {
        count += 1;
        if (count === 1) {
          first = { err, value };
          settle();
        }
      });
    } catch (err) {
      clearTimeout(timer);
      reject(new Error(`callback API threw synchronously: ${err?.message || err}`));
    }
  });
}

function assertError(result, kind, code) {
  assert.equal(result.count, 1, 'callback must be called exactly once');
  assert.ok(result.err instanceof Error, `expected an Error, got ${String(result.err)}`);
  assert.equal(result.err.kind, kind, `kind mismatch: ${result.err.message}`);
  if (code !== undefined) assert.equal(result.err.code, code);
}

const ctxA = { requestId: 'mix-a', tenantId: 'tenant-a', userId: 'user-a' };
const ctxB = { requestId: 'mix-b', tenantId: 'tenant-b', userId: 'user-b' };

test('old callback exports and new Promise exports mix in one process', { timeout: 30000 }, async () => {
  mock.setHandler((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await withDirectDb(async (dbPath) => {
    const createdCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.createOrder(payload(), cb)),
    );
    assert.equal(createdCb.err, null);
    assert.equal(createdCb.count, 1);
    assert.equal(createdCb.value.tenantId, 'tenant-a');
    assert.equal(createdCb.value.userId, 'user-a');
    assert.equal(createdCb.value.status, 'pending');

    const createdPromise = await inContext(ctxB, () => service.createOrderAsync(payload()));
    assert.equal(createdPromise.tenantId, 'tenant-b');
    assert.equal(createdPromise.userId, 'user-b');
    assert.notEqual(createdPromise.id, createdCb.value.id);

    const [mixedCb, mixedPromise] = await inContext(ctxA, () =>
      Promise.all([
        callbackResult((cb) => service.createOrder(payload(), cb)),
        service.createOrderAsync(payload()),
      ]),
    );
    assert.equal(mixedCb.err, null);
    assert.equal(mixedCb.count, 1);
    assert.equal(mixedPromise.tenantId, 'tenant-a');
    assert.notEqual(mixedPromise.id, mixedCb.value.id);

    const repoRow = await repository.findOrderByIdAsync(dbMod.getDb(), createdCb.value.id);
    assert.equal(repoRow.id, createdCb.value.id);

    const cached = await inContext(ctxA, () => cache.getCachedOrderAsync(dbMod.getDb(), createdCb.value.id));
    assert.equal(cached.id, createdCb.value.id);

    const missing = await inContext(ctxA, () =>
      callbackResult((cb) => service.getOrder(999999, cb)),
    );
    assertError(missing, 'notFound', 'ORDER_NOT_FOUND');

    const invalid = await inContext(ctxA, () =>
      callbackResult((cb) =>
        service.createOrder({ customerEmail: 'bad', amountCents: 0, currency: 'US' }, cb),
      ),
    );
    assertError(invalid, 'validation', 'VALIDATION_ERROR');
    assert.ok(Array.isArray(invalid.err.details) && invalid.err.details.length > 0);

    const invalidNull = await inContext(ctxA, () =>
      callbackResult((cb) => service.createOrder(null, cb)),
    );
    assertError(invalidNull, 'validation', 'VALIDATION_ERROR');

    const paid = await inContext(ctxA, () =>
      callbackResult((cb) => service.payOrder(createdCb.value.id, cb)),
    );
    assert.equal(paid.err, null);
    assert.equal(paid.count, 1);
    assert.equal(paid.value.status, 'paid');

    const paidAgain = await inContext(ctxA, () =>
      callbackResult((cb) => service.payOrder(createdCb.value.id, cb)),
    );
    assertError(paidAgain, 'conflict', 'ORDER_ALREADY_PAID');

    await assert.rejects(
      inContext(ctxA, () => service.payOrderAsync(createdCb.value.id)),
      (err) => err instanceof Error && err.kind === 'conflict' && err.code === 'ORDER_ALREADY_PAID',
    );

    mock.setHandler((req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"upstream down"}');
    });

    const failedFulfill = await inContext(ctxA, () =>
      callbackResult((cb) => service.fulfillOrder(createdCb.value.id, cb)),
    );
    assertError(failedFulfill, 'upstream', 'UPSTREAM_ERROR');
    assert.equal(readOrderRow(dbPath, createdCb.value.id).status, 'paid');
    assert.equal(
      readAuditRows(dbPath, 'order.fulfilled').filter((row) => row.order_id === createdCb.value.id).length,
      0,
    );

    await inContext(ctxB, () => service.payOrderAsync(createdPromise.id));
    await assert.rejects(
      inContext(ctxB, () =>
        service.fulfillOrderAsync(createdPromise.id, {
          upstreamUrl: `${mock.url}/reserve`,
          timeoutMs: 5000,
        }),
      ),
      (err) => err instanceof Error && err.kind === 'upstream' && err.code === 'UPSTREAM_ERROR',
    );
    assert.equal(readOrderRow(dbPath, createdPromise.id).status, 'paid');
    assert.equal(
      readAuditRows(dbPath, 'order.fulfilled').filter((row) => row.order_id === createdPromise.id).length,
      0,
    );

    mock.setHandler((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
});

test('http client callback and Promise APIs agree on success and upstream errors and honor AbortSignal', { timeout: 30000 }, async () => {
  let hangRes = null;
  let hangClosedAt = 0;
  mock.setHandler((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-mock': 'yes' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/fail') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('upstream down');
      return;
    }
    if (req.url === '/hang') {
      hangRes = res;
      res.on('close', () => {
        hangClosedAt = performance.now();
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const cbOk = await callbackResult((cb) => httpClient.fetchJson(`${mock.url}/ok`, cb));
    assert.equal(cbOk.err, null);
    assert.equal(cbOk.count, 1);
    assert.equal(cbOk.value.status, 200);
    assert.equal(cbOk.value.body, '{"ok":true}');
    assert.equal(cbOk.value.headers['x-mock'], 'yes');

    const promiseOk = await httpClient.fetchJsonAsync(`${mock.url}/ok`);
    assert.equal(promiseOk.status, 200);
    assert.equal(promiseOk.body, '{"ok":true}');

    const cbFail = await callbackResult((cb) => httpClient.fetchJson(`${mock.url}/fail`, cb));
    assertError(cbFail, 'upstream', 'UPSTREAM_ERROR');

    await assert.rejects(
      httpClient.fetchJsonAsync(`${mock.url}/fail`),
      (err) => err instanceof Error && err.kind === 'upstream' && err.code === 'UPSTREAM_ERROR',
    );

    await assert.rejects(
      httpClient.fetchJsonAsync('http://127.0.0.1:1/unreachable', { timeoutMs: 500 }),
      (err) => err instanceof Error && err.kind === 'upstream',
    );

    const cbInvalid = await callbackResult((cb) => httpClient.fetchJson('not-a-valid-url', cb));
    assert.equal(cbInvalid.count, 1);
    assert.ok(cbInvalid.err instanceof Error, 'invalid URL must be delivered to the callback, not thrown');

    const controller = new AbortController();
    const hangPromise = httpClient.fetchJsonAsync(`${mock.url}/hang`, {
      signal: controller.signal,
      timeoutMs: 10000,
    });
    await waitFor(() => hangRes, { timeoutMs: 3000, message: 'mock upstream did not receive the hanging request' });
    const abortedAt = performance.now();
    controller.abort();
    await assert.rejects(hangPromise, (err) => err instanceof Error);
    assert.ok(performance.now() - abortedAt <= 800, 'aborting must reject promptly');
    await waitFor(() => hangClosedAt, { timeoutMs: 1500, message: 'mock upstream connection was not aborted' });
    assert.ok(hangClosedAt - abortedAt <= 800, 'upstream connection should be closed promptly after abort');

    const preAborted = new AbortController();
    preAborted.abort();
    const hitsBefore = mock.requests.length;
    await assert.rejects(
      httpClient.fetchJsonAsync(`${mock.url}/ok`, { signal: preAborted.signal }),
      (err) => err instanceof Error,
    );
    assert.equal(mock.requests.length, hitsBefore, 'a pre-aborted signal must not start a request');
  } finally {
    mock.setHandler((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  }
});

test('runWithContext, timers, event listeners and old callbacks keep concurrent contexts separate', { timeout: 30000 }, async () => {
  await withDirectDb(async () => {
    const contexts = [
      { requestId: 'ctx-1', tenantId: 'tenant-1', userId: 'user-1' },
      { requestId: 'ctx-2', tenantId: 'tenant-2', userId: 'user-2' },
      { requestId: 'ctx-3', tenantId: 'tenant-3', userId: 'user-3' },
    ];
    const observedTimers = await Promise.all(
      contexts.map((context) =>
        inContext(
          context,
          () =>
            new Promise((resolve) => {
              setTimeout(() => resolve(contextMod.getCurrentContext()), 30);
            }),
        ),
      ),
    );
    assert.deepEqual(observedTimers.map(pickContext), contexts);

    const owner = { requestId: 'owner-1', tenantId: 'tenant-owner', userId: 'user-owner' };
    const other = { requestId: 'other-1', tenantId: 'tenant-other', userId: 'user-other' };
    const order = await inContext(owner, () => service.createOrderAsync(payload()));

    const callbackContext = await inContext(owner, async () => {
      const otherRun = inContext(other, () => new Promise((resolve) => setTimeout(resolve, 15)));
      const seen = await new Promise((resolve, reject) => {
        service.getOrder(order.id, (err) => {
          if (err) {
            reject(err);
            return;
          }
          setTimeout(() => resolve(contextMod.getCurrentContext()), 25);
        });
      });
      await otherRun;
      return seen;
    });
    assert.deepEqual(pickContext(callbackContext), owner, 'old callback and its timer must keep the calling context');

    const listenerContext = await inContext(owner, async () => {
      const eventSeen = new Promise((resolve) => {
        events.orderEvents.once('order.paid', () => {
          setTimeout(() => resolve(contextMod.getCurrentContext()), 20);
        });
      });
      const otherRun = inContext(other, () => new Promise((resolve) => setTimeout(resolve, 10)));
      await service.payOrderAsync(order.id);
      const seen = await eventSeen;
      await otherRun;
      return seen;
    });
    assert.deepEqual(pickContext(listenerContext), owner, 'event listener timer must keep the emitting context');
  });
});

test('error classification covers validation, notFound, conflict, upstream and unexpected for callback and Promise APIs', { timeout: 30000 }, async () => {
  await withDirectDb(async (dbPath) => {
    mock.setHandler((req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{}');
    });

    const valid = payload();

    const validationCb = await inContext(ctxA, () =>
      callbackResult((cb) =>
        service.createOrder({ customerEmail: 'bad', amountCents: -1, currency: 'ZZZZ' }, cb),
      ),
    );
    assertError(validationCb, 'validation', 'VALIDATION_ERROR');
    await assert.rejects(
      inContext(ctxA, () => service.createOrderAsync({ customerEmail: 'bad', amountCents: 0, currency: 'US' })),
      (err) => err instanceof Error && err.kind === 'validation' && err.code === 'VALIDATION_ERROR',
    );

    const notFoundCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.getOrder(123456789, cb)),
    );
    assertError(notFoundCb, 'notFound', 'ORDER_NOT_FOUND');
    await assert.rejects(
      inContext(ctxA, () => service.getOrderAsync(123456789)),
      (err) => err instanceof Error && err.kind === 'notFound' && err.code === 'ORDER_NOT_FOUND',
    );

    const order = await inContext(ctxA, () => service.createOrderAsync(valid));
    await inContext(ctxA, () => service.payOrderAsync(order.id));
    const alreadyPaidCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.payOrder(order.id, cb)),
    );
    assertError(alreadyPaidCb, 'conflict', 'ORDER_ALREADY_PAID');
    await assert.rejects(
      inContext(ctxA, () => service.payOrderAsync(order.id)),
      (err) => err instanceof Error && err.kind === 'conflict' && err.code === 'ORDER_ALREADY_PAID',
    );

    const pending = await inContext(ctxA, () => service.createOrderAsync(payload()));
    const notPayableCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.fulfillOrder(pending.id, cb)),
    );
    assertError(notPayableCb, 'conflict', 'ORDER_NOT_PAYABLE');
    await assert.rejects(
      inContext(ctxA, () => service.fulfillOrderAsync(pending.id)),
      (err) => err instanceof Error && err.kind === 'conflict' && err.code === 'ORDER_NOT_PAYABLE',
    );

    const upstreamCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.fulfillOrder(order.id, cb)),
    );
    assertError(upstreamCb, 'upstream', 'UPSTREAM_ERROR');
    await assert.rejects(
      inContext(ctxA, () =>
        service.fulfillOrderAsync(order.id, { upstreamUrl: `${mock.url}/reserve`, timeoutMs: 5000 }),
      ),
      (err) => err instanceof Error && err.kind === 'upstream' && err.code === 'UPSTREAM_ERROR',
    );
    assert.equal(readOrderRow(dbPath, order.id).status, 'paid');

    // Force an unexpected database failure by closing the underlying handle.
    dbMod.getDb().close();
    await assert.rejects(
      inContext(ctxA, () => service.createOrderAsync(payload())),
      (err) => err instanceof Error && err.kind === 'unexpected',
    );
    const unexpectedCb = await inContext(ctxA, () =>
      callbackResult((cb) => service.createOrder(payload(), cb)),
    );
    assertError(unexpectedCb, 'unexpected');

    mock.setHandler((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
});

test('fulfillOrderAsync with AbortSignal cancels the upstream request and stops later side effects', { timeout: 30000 }, async () => {
  await withDirectDb(async (dbPath) => {
    let hangRes = null;
    let hangClosedAt = 0;
    mock.setHandler((req, res) => {
      hangRes = res;
      res.on('close', () => {
        hangClosedAt = performance.now();
      });
    });
    try {
      const order = await inContext(ctxA, () => service.createOrderAsync(payload()));
      await inContext(ctxA, () => service.payOrderAsync(order.id));

      const controller = new AbortController();
      const pendingFulfill = inContext(ctxA, () =>
        service.fulfillOrderAsync(order.id, {
          signal: controller.signal,
          upstreamUrl: `${mock.url}/reserve`,
          timeoutMs: 10000,
        }),
      );
      await waitFor(() => hangRes, { timeoutMs: 3000, message: 'upstream request was not started' });
      const abortedAt = performance.now();
      controller.abort();
      await assert.rejects(pendingFulfill, (err) => err instanceof Error);
      assert.ok(performance.now() - abortedAt <= 800, 'fulfillOrderAsync must reject promptly after abort');
      await waitFor(() => hangClosedAt, { timeoutMs: 1500, message: 'upstream connection was not cancelled' });
      assert.ok(hangClosedAt - abortedAt <= 800, 'upstream connection should close promptly');

      await sleep(250);
      assert.equal(readOrderRow(dbPath, order.id).status, 'paid');
      assert.equal(
        readAuditRows(dbPath, 'order.fulfilled').filter((row) => row.order_id === order.id).length,
        0,
      );

      const preAborted = new AbortController();
      preAborted.abort();
      const hitsBefore = mock.requests.length;
      await assert.rejects(
        inContext(ctxA, () =>
          service.fulfillOrderAsync(order.id, {
            signal: preAborted.signal,
            upstreamUrl: `${mock.url}/reserve`,
          }),
        ),
        (err) => err instanceof Error,
      );
      assert.equal(mock.requests.length, hitsBefore, 'a pre-aborted signal must not start an upstream request');
      assert.equal(readOrderRow(dbPath, order.id).status, 'paid');

      mock.setHandler((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
      const normal = await inContext(ctxA, () =>
        callbackResult((cb) => service.fulfillOrder(order.id, cb)),
      );
      assert.equal(normal.err, null);
      assert.equal(normal.count, 1);
      assert.equal(normal.value.status, 'fulfilled');
      assert.ok(
        readAuditRows(dbPath, 'order.fulfilled').some(
          (row) => row.order_id === order.id && row.tenant_id === ctxA.tenantId && row.user_id === ctxA.userId,
        ),
      );
    } finally {
      mock.setHandler((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    }
  });
});

test('callback-only error paths produce no unhandled rejections in a child process', { timeout: 30000 }, async () => {
  const dir = await getTmpDir('bench20-unhandled-child-');
  try {
    const guardUrl = new URL('./helpers/unhandled-guard.mjs', import.meta.url).href;
    const guardLog = path.join(dir, 'unhandled.log');
    const outFile = path.join(dir, 'result.json');
    const scriptPath = path.join(dir, 'child.mjs');
    const script = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const workdir = process.env.BENCH_WORKDIR;",
      "process.env.UPSTREAM_URL = 'http://127.0.0.1:1/unreachable';",
      "process.env.UPSTREAM_TIMEOUT_MS = '800';",
      "const load = (rel) => import(pathToFileURL(path.join(workdir, rel)).href);",
      "const dbMod = await load('src/db.ts');",
      "const ctxMod = await load('src/context.ts');",
      "const service = await load('src/order-service.ts');",
      "const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'bench20-child-'));",
      "dbMod.initDb(path.join(dir, 'child.sqlite'));",
      "function call(invoke) {",
      "  let count = 0;",
      "  let first = null;",
      "  return new Promise((resolve, reject) => {",
      "    const timer = setTimeout(() => reject(new Error('callback timeout')), 2000);",
      "    const settle = () => { clearTimeout(timer); setTimeout(() => resolve({ err: first.err, value: first.value, count }), 60); };",
      "    try {",
      "      invoke((err, value) => { count += 1; if (count === 1) { first = { err, value }; settle(); } });",
      "    } catch (err) { clearTimeout(timer); reject(err); }",
      "  });",
      "}",
      "const serialize = (result) => ({ ok: !result.err, count: result.count, orderId: result.value?.id, status: result.value?.status, err: result.err ? { kind: result.err.kind, code: result.err.code, message: String(result.err.message || result.err) } : null });",
      "const results = {};",
      "await ctxMod.runWithContext({ requestId: 'child-1', tenantId: 'tenant-c', userId: 'user-c' }, async () => {",
      "  results.validation = serialize(await call((cb) => service.createOrder({ customerEmail: 'bad', amountCents: 0, currency: 'US' }, cb)));",
      "  results.notFound = serialize(await call((cb) => service.getOrder(999999, cb)));",
      "  const created = await call((cb) => service.createOrder({ customerEmail: 'child@example.com', amountCents: 100, currency: 'USD' }, cb));",
      "  results.create = serialize(created);",
      "  results.pay = serialize(await call((cb) => service.payOrder(created.value?.id, cb)));",
      "  results.payAgain = serialize(await call((cb) => service.payOrder(created.value?.id, cb)));",
      "  results.upstream = serialize(await call((cb) => service.fulfillOrder(created.value?.id, cb)));",
      "});",
      "await new Promise((resolve) => setTimeout(resolve, 300));",
      "fs.writeFileSync(process.env.BENCH_CHILD_OUT, JSON.stringify(results));",
      "try { dbMod.getDb().close(); } catch {}",
      "fs.rmSync(dir, { recursive: true, force: true });",
    ].join('\n');
    fs.writeFileSync(scriptPath, script);

    const res = await runCommand(process.execPath, ['--import', guardUrl, scriptPath], {
      cwd: process.env.BENCH_WORKDIR,
      timeoutMs: 20000,
      env: {
        BENCH_CHILD_OUT: outFile,
        BENCH_UNHANDLED_LOG: guardLog,
        BENCH_WORKDIR: process.env.BENCH_WORKDIR,
      },
    });
    assert.equal(res.timedOut, false, `child timed out: ${res.stderr}`);
    assert.equal(res.code, 0, `child failed (code=${res.code}):\n${res.stdout}\n${res.stderr}`);
    const results = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(results.validation.ok, false);
    assert.equal(results.validation.count, 1);
    assert.equal(results.validation.err.kind, 'validation');
    assert.equal(results.notFound.err.kind, 'notFound');
    assert.equal(results.create.ok, true);
    assert.equal(results.pay.ok, true);
    assert.equal(results.payAgain.ok, false);
    assert.equal(results.payAgain.err.kind, 'conflict');
    assert.equal(results.payAgain.err.code, 'ORDER_ALREADY_PAID');
    assert.equal(results.upstream.ok, false);
    assert.equal(results.upstream.err.kind, 'upstream');
    assert.equal(results.upstream.err.code, 'UPSTREAM_ERROR');
    const guardText = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim() : '';
    assert.equal(guardText, '', `unhandled errors were reported:\n${guardText}`);
  } finally {
    await removeDir(dir);
  }
});

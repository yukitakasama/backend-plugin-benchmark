import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startMock() {
  const state = { handler: null, requests: [] };
  const server = http.createServer((req, res) => {
    state.requests.push({ method: req.method, url: req.url });
    if (state.handler) state.handler(req, res, state);
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    state,
    url: `http://127.0.0.1:${address.port}`,
    async close() { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

const mock = await startMock();
process.env.UPSTREAM_URL = `${mock.url}/reserve`;
process.env.UPSTREAM_TIMEOUT_MS = '5000';
process.env.CACHE_TTL_MS = '5000';

const dbMod = await import('../src/db.ts');
const contextMod = await import('../src/context.ts');
const errorsMod = await import('../src/errors.ts');
const service = await import('../src/order-service.ts');
const httpClient = await import('../src/http-client.ts');
const events = await import('../src/events.ts');

let seq = 0;
function payload() {
  seq += 1;
  return { customerEmail: `refactor-${seq}@example.com`, amountCents: 1000 + seq, currency: 'USD' };
}

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orders-refactor-'));
  const dbPath = path.join(dir, 'orders.sqlite');
  dbMod.initDb(dbPath);
  try { await fn(dbPath); }
  finally {
    try { dbMod.getDb().close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function callbackResult(invoke) {
  let count = 0;
  let first;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('callback was not called')), 3000);
    const finish = () => {
      clearTimeout(timer);
      setTimeout(() => resolve({ err: first.err, value: first.value, count }), 40);
    };
    try {
      invoke((err, value) => {
        count += 1;
        if (count === 1) { first = { err, value }; finish(); }
      });
    } catch (err) {
      clearTimeout(timer);
      reject(new Error(`callback API threw synchronously: ${err?.message || err}`));
    }
  });
}

after(async () => { await mock.close(); });

test('old callbacks and new Promise APIs mix, fail once and never leak rejections', { timeout: 20000 }, async () => {
 
  const ctx = { requestId: 'refactor-mix', tenantId: 'tenant-mix', userId: 'user-mix' };
  await withDb(async () => {
    mock.state.handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"reserved"}'); };
    const cbCreate = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.createOrder(payload(), cb)));
    assert.equal(cbCreate.err, null);
    assert.equal(cbCreate.count, 1);
    assert.equal(cbCreate.value.tenantId, ctx.tenantId);
    const promised = await contextMod.runWithContext(ctx, () => service.createOrderAsync(payload()));
    assert.equal(promised.userId, ctx.userId);
    const missing = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.getOrder(999999, cb)));
    assert.equal(missing.count, 1);
    assert.equal(missing.err.kind, 'notFound');
    assert.equal(missing.err.code, 'ORDER_NOT_FOUND');
    const invalid = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.createOrder({ customerEmail: 'bad', amountCents: 0, currency: 'US' }, cb)));
    assert.equal(invalid.count, 1);
    assert.equal(invalid.err.kind, 'validation');
    const payCb = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.payOrder(cbCreate.value.id, cb)));
    assert.equal(payCb.err, null);
    const payAgain = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.payOrder(cbCreate.value.id, cb)));
    assert.equal(payAgain.count, 1);
    assert.equal(payAgain.err.kind, 'conflict');
    assert.equal(payAgain.err.code, 'ORDER_ALREADY_PAID');
    await assert.rejects(
      contextMod.runWithContext(ctx, () => service.payOrderAsync(cbCreate.value.id)),
      (err) => err instanceof errorsMod.AppError && err.kind === 'conflict' && err.code === 'ORDER_ALREADY_PAID');
  });
});

test('error classification matrix is consistent for callback and Promise paths', { timeout: 20000 }, async () => {
  await withDb(async (dbPath) => {
    const ctx = { requestId: 'refactor-errors', tenantId: 'tenant-errors', userId: 'user-errors' };
    const validation = await contextMod.runWithContext(ctx, () => service.createOrderAsync({ customerEmail: 'nope', amountCents: -1, currency: 'X' }).catch((e) => e));
    assert.equal(validation.kind, 'validation');
    assert.equal(validation.status, 400);
    const notFound = await contextMod.runWithContext(ctx, () => service.getOrderAsync(424242).catch((e) => e));
    assert.equal(notFound.kind, 'notFound');
    assert.equal(notFound.code, 'ORDER_NOT_FOUND');
    const order = await contextMod.runWithContext(ctx, () => service.createOrderAsync(payload()));
    const pendingFulfill = await contextMod.runWithContext(ctx, () => service.fulfillOrderAsync(order.id).catch((e) => e));
    assert.equal(pendingFulfill.kind, 'conflict');
    assert.equal(pendingFulfill.code, 'ORDER_NOT_PAYABLE');
    await contextMod.runWithContext(ctx, () => service.payOrderAsync(order.id));
    mock.state.handler = (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); };
    const upstream = await contextMod.runWithContext(ctx, () => service.fulfillOrderAsync(order.id).catch((e) => e));
    assert.equal(upstream.kind, 'upstream');
    assert.equal(upstream.code, 'UPSTREAM_ERROR');
    assert.equal(upstream.status, 502);
    const rawDb = dbMod.getDb();
    const status = rawDb.prepare('SELECT status FROM orders WHERE id = ?').get(order.id);
    assert.equal(status.status, 'paid');
    rawDb.close();
    const unexpected = await contextMod.runWithContext(ctx, () => service.getOrderAsync(777777).catch((e) => e));
    assert.equal(unexpected.kind, 'unexpected');
  });
});

test('concurrent contexts stay isolated through timers, listeners, cache and callbacks', { timeout: 20000 }, async () => {
  await withDb(async () => {
    mock.state.handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"reserved"}'); };
    const contexts = [1, 2, 3, 4].map((n) => ({ requestId: `ctx-${n}`, tenantId: `tenant-${n}`, userId: `user-${n}` }));
    const observed = await Promise.all(contexts.map((ctx) =>
      contextMod.runWithContext(ctx, () => new Promise((resolve) => {
        setTimeout(() => resolve(contextMod.getCurrentContext()), 25);
      }))));
    observed.forEach((seen, index) => {
      assert.equal(seen.requestId, contexts[index].requestId);
      assert.equal(seen.tenantId, contexts[index].tenantId);
      assert.equal(seen.userId, contexts[index].userId);
    });
    const owner = contexts[0];
    const other = contexts[1];
    const order = await contextMod.runWithContext(owner, () => service.createOrderAsync(payload()));
    await assert.rejects(contextMod.runWithContext(other, () => service.getOrderAsync(order.id)), (err) => err.kind === 'notFound');
    const seenAfterCallback = await contextMod.runWithContext(owner, () => new Promise((resolve, reject) => {
      service.getOrder(order.id, (err, value) => {
        if (err) return reject(err);
        assert.equal(value.tenantId, owner.tenantId);
        setTimeout(() => resolve(contextMod.getCurrentContext()), 20);
      });
    }));
    assert.equal(seenAfterCallback.requestId, owner.requestId);
    const seenInListener = await contextMod.runWithContext(owner, async () => {
      const eventPromise = new Promise((resolve) => {
        events.orderEvents.once('order.paid', () => {
          setTimeout(() => resolve(contextMod.getCurrentContext()), 20);
        });
      });
      await service.payOrderAsync(order.id);
      return eventPromise;
    });
    assert.equal(seenInListener.tenantId, owner.tenantId);
    assert.equal(seenInListener.userId, owner.userId);
  });
});

test('AbortSignal cancels fulfill and direct HTTP client calls without side effects', { timeout: 20000 }, async () => {
  await withDb(async (dbPath) => {
    const ctx = { requestId: 'refactor-cancel', tenantId: 'tenant-cancel', userId: 'user-cancel' };
    const order = await contextMod.runWithContext(ctx, () => service.createOrderAsync(payload()));
    await contextMod.runWithContext(ctx, () => service.payOrderAsync(order.id));
    let hangRes;
    let closedAt;
    mock.state.handler = (req, res) => {
      if (req.url === '/hang') { res.on('close', () => { if (!res.writableEnded) closedAt = performance.now(); }); hangRes = res; return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"reserved"}');
    };
    const controller = new AbortController();
    const pending = contextMod.runWithContext(ctx, () =>
      service.fulfillOrderAsync(order.id, { signal: controller.signal, upstreamUrl: `${mock.url}/hang` }));
    while (!hangRes) await sleep(5);
    const abortedAt = performance.now();
    controller.abort();
    await assert.rejects(pending);
    assert.ok(performance.now() - abortedAt < 1500);
    while (!closedAt) await sleep(5);
    assert.ok(closedAt - abortedAt < 1500);
    await sleep(150);
    const rawDb = dbMod.getDb();
    assert.equal(rawDb.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status, 'paid');
    assert.equal(rawDb.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE order_id = ? AND action = 'order.fulfilled'").get(order.id).n, 0);
    const pre = new AbortController();
    pre.abort();
    const before = mock.state.requests.length;
    await assert.rejects(contextMod.runWithContext(ctx, () =>
      service.fulfillOrderAsync(order.id, { signal: pre.signal, upstreamUrl: `${mock.url}/reserve` })));
    assert.equal(mock.state.requests.length, before);
    const clientController = new AbortController();
    hangRes = undefined;
    closedAt = undefined;
    const clientPending = httpClient.fetchJsonAsync(`${mock.url}/hang`, { signal: clientController.signal });
    while (!hangRes) await sleep(5);
    clientController.abort();
    await assert.rejects(clientPending);
    while (!closedAt) await sleep(5);
    const fulfilled = await contextMod.runWithContext(ctx, () =>
      callbackResult((cb) => service.fulfillOrder(order.id, cb)));
    assert.equal(fulfilled.err, null);
    assert.equal(fulfilled.value.status, 'fulfilled');
  });
});

test('callback error paths produce no unhandled Promise rejections', { timeout: 20000 }, async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await withDb(async () => {
      const ctx = { requestId: 'refactor-unhandled', tenantId: 'tenant-u', userId: 'user-u' };
      await contextMod.runWithContext(ctx, async () => {
        const results = await Promise.all([
          callbackResult((cb) => service.createOrder({ customerEmail: 'bad', amountCents: 0, currency: 'XX' }, cb)),
          callbackResult((cb) => service.getOrder(888888, cb)),
          callbackResult((cb) => httpClient.fetchJson('not-a-valid-url', cb)),
        ]);
        assert.equal(results[0].err.kind, 'validation');
        assert.equal(results[1].err.kind, 'notFound');
        assert.ok(results[2].err instanceof Error);
        results.forEach((result) => assert.equal(result.count, 1));
      });
      await sleep(150);
      assert.deepEqual(unhandled, []);
    });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
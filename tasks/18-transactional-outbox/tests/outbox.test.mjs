import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  WORKDIR,
  startServer,
  request,
  runNpm,
  sleep,
  getTmpDir,
  removeDir,
  scaleN,
} from '../../../harness/lib/bench.mjs';

function spawnNpmScript(script, env, label = script) {
  const child = spawn('npm', ['run', '--silent', script], {
    cwd: WORKDIR,
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  let stopPromise = null;
  return {
    label,
    child,
    exitPromise,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get exited() { return child.exitCode !== null || child.signalCode !== null; },
    async stop(signal = 'SIGTERM') {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
        const result = await Promise.race([exitPromise, sleep(3000).then(() => null)]);
        if (result === null) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
          await Promise.race([exitPromise, sleep(2000)]);
        }
      })();
      return stopPromise;
    },
  };
}

async function withHarness(fn) {
  const server = await startServer();
  const queueDir = await getTmpDir('bench-queue-');
  const workers = [];
  const env = { DB_PATH: server.dbPath, QUEUE_DIR: queueDir };
  const ctx = {
    server,
    queueDir,
    env,
    workers,
    startWorker(script, extraEnv = {}) {
      const worker = spawnNpmScript(script, { ...env, ...extraEnv }, script);
      workers.push(worker);
      return worker;
    },
    async cleanup() {
      for (const worker of workers) await worker.stop();
      await server.stop();
      await server.cleanupData();
      await removeDir(queueDir);
    },
  };
  try {
    return await fn(ctx);
  } finally {
    await ctx.cleanup();
  }
}

async function waitUntil(workers, fn, options = {}) {
  const { timeoutMs = 10000, intervalMs = 40, message = 'condition not met' } = options;
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    for (const worker of workers) {
      if (worker.exited) {
        const tail = `${worker.label} stdout: ${worker.stdout.slice(-300)} stderr: ${worker.stderr.slice(-500)}`;
        throw new Error(`worker ${worker.label} exited early (code=${worker.child.exitCode}, signal=${worker.child.signalCode}) while waiting for ${message}\n${tail}`);
      }
    }
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const tail = workers.map((w) => `${w.label} stderr: ${w.stderr.slice(-300)}`).join(' | ');
  throw new Error(`timed out waiting for ${message}${lastError ? `: ${lastError.message}` : ''}${tail ? ` (${tail})` : ''}`);
}

function withDb(ctx, fn) {
  const db = new DatabaseSync(ctx.server.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

function queryOne(ctx, sql, params = []) {
  return withDb(ctx, (db) => db.prepare(sql).get(...params));
}

function queryAll(ctx, sql, params = []) {
  return withDb(ctx, (db) => db.prepare(sql).all(...params));
}

function orderRow(ctx, id) {
  return queryOne(ctx, 'SELECT id, status, version, total_cents, created_at, updated_at FROM orders WHERE id = ?', [id]);
}

function outboxRows(ctx) {
  return queryAll(ctx, 'SELECT * FROM outbox ORDER BY id');
}

function createTrigger(ctx, name, definition) {
  withDb(ctx, (db) => db.exec(`CREATE TRIGGER ${name} ${definition}`));
}

function dropTrigger(ctx, name) {
  withDb(ctx, (db) => db.exec(`DROP TRIGGER IF EXISTS ${name}`));
}

async function createOrder(ctx, totalCents = 1000) {
  const res = await request(ctx.server.baseUrl, '/api/orders', { method: 'POST', json: { totalCents } });
  assert.equal(res.status, 201, res.text);
  return res.json.id;
}

function payOrder(ctx, id) {
  return request(ctx.server.baseUrl, `/api/orders/${id}/pay`, { method: 'POST' });
}

function fulfillOrder(ctx, id) {
  return request(ctx.server.baseUrl, `/api/orders/${id}/fulfill`, { method: 'POST' });
}

async function listJsonFiles(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function readMessages(dir) {
  const names = await listJsonFiles(dir);
  const messages = [];
  for (const name of names) {
    try {
      messages.push({ fileName: name, ...JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')) });
    } catch {
      /* ignore files that are mid-rename */
    }
  }
  return messages;
}

function makeMessage({ eventId, eventType, orderId, version, deliveryId, payload, occurredAt }) {
  return {
    eventId: eventId || `evt-${crypto.randomUUID()}`,
    eventType,
    orderId,
    version,
    occurredAt: occurredAt || new Date().toISOString(),
    payload: payload || { orderId, version },
    deliveryId: deliveryId || `dlv-${crypto.randomUUID()}`,
  };
}

async function writeMessage(queueDir, message) {
  await fsp.mkdir(queueDir, { recursive: true });
  const deliveryId = message.deliveryId || `dlv-${crypto.randomUUID()}`;
  const name = `${deliveryId}.json`;
  await fsp.writeFile(path.join(queueDir, name), JSON.stringify({ ...message, deliveryId }));
  return name;
}

test('pay and fulfill are transactional with outbox insertion and idempotent on replay', { timeout: 30000 }, async () => {
  await withHarness(async (ctx) => {
    const id = await createOrder(ctx, 2599);
    createTrigger(ctx, 'block_outbox_insert', "BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'outbox insert blocked'); END;");
    const failedPay = await payOrder(ctx, id);
    assert.ok(failedPay.status >= 500 && failedPay.status < 600, `pay should fail when outbox insert fails, got ${failedPay.status}: ${failedPay.text}`);
    let row = orderRow(ctx, id);
    assert.equal(row.status, 'pending');
    assert.equal(row.version, 0);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM outbox').n, 0);
    dropTrigger(ctx, 'block_outbox_insert');

    const paid = await payOrder(ctx, id);
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.status, 'paid');
    assert.equal(paid.json.version, 1);
    let outbox = outboxRows(ctx);
    assert.equal(outbox.length, 1);
    const paidEvent = outbox[0];
    assert.equal(paidEvent.event_type, 'order.paid');
    assert.equal(paidEvent.order_id, id);
    assert.equal(paidEvent.version, 1);
    assert.equal(paidEvent.status, 'pending');
    assert.equal(paidEvent.attempts, 0);
    assert.equal(typeof paidEvent.event_id, 'string');
    assert.ok(paidEvent.event_id.length > 0);
    assert.equal(typeof paidEvent.payload_json, 'string');
    const parsedPayload = JSON.parse(paidEvent.payload_json);
    assert.equal(parsedPayload.orderId, id);
    for (const column of ['occurred_at', 'available_at', 'created_at', 'updated_at']) {
      assert.equal(typeof paidEvent[column], 'string', `${column} should be a string`);
      assert.ok(paidEvent[column].length > 0, `${column} should not be empty`);
    }

    const replayPay = await payOrder(ctx, id);
    assert.equal(replayPay.status, 200, replayPay.text);
    assert.equal(replayPay.json.status, 'paid');
    assert.equal(replayPay.json.version, 1);
    assert.equal(outboxRows(ctx).length, 1, 'replayed pay must not create another outbox row');

    const pendingId = await createOrder(ctx, 500);
    const earlyFulfill = await fulfillOrder(ctx, pendingId);
    assert.equal(earlyFulfill.status, 409, earlyFulfill.text);
    assert.equal(orderRow(ctx, pendingId).status, 'pending');

    createTrigger(ctx, 'block_fulfill_insert', "BEFORE INSERT ON outbox WHEN NEW.event_type = 'order.fulfilled' BEGIN SELECT RAISE(ABORT, 'fulfill outbox blocked'); END;");
    const failedFulfill = await fulfillOrder(ctx, id);
    assert.ok(failedFulfill.status >= 500 && failedFulfill.status < 600, `fulfill should fail when outbox insert fails, got ${failedFulfill.status}: ${failedFulfill.text}`);
    row = orderRow(ctx, id);
    assert.equal(row.status, 'paid');
    assert.equal(row.version, 1);
    assert.equal(outboxRows(ctx).length, 1);
    dropTrigger(ctx, 'block_fulfill_insert');

    const fulfilled = await fulfillOrder(ctx, id);
    assert.equal(fulfilled.status, 200, fulfilled.text);
    assert.equal(fulfilled.json.status, 'fulfilled');
    assert.equal(fulfilled.json.version, 2);
    outbox = outboxRows(ctx);
    assert.equal(outbox.length, 2);
    const fulfillEvent = outbox.find((r) => r.event_type === 'order.fulfilled');
    assert.ok(fulfillEvent, 'missing order.fulfilled outbox row');
    assert.equal(fulfillEvent.order_id, id);
    assert.equal(fulfillEvent.version, 2);
    assert.equal(fulfillEvent.status, 'pending');
    assert.notEqual(fulfillEvent.event_id, paidEvent.event_id);
    assert.equal(new Set(outbox.map((r) => r.event_id)).size, 2);

    const replayFulfill = await fulfillOrder(ctx, id);
    assert.equal(replayFulfill.status, 200, replayFulfill.text);
    assert.equal(replayFulfill.json.status, 'fulfilled');
    assert.equal(replayFulfill.json.version, 2);
    assert.equal(outboxRows(ctx).length, 2, 'replayed fulfill must not create another outbox row');
  });
});

test('relay publishes messages atomically with the documented fields before marking outbox sent', { timeout: 30000 }, async () => {
  await withHarness(async (ctx) => {
    const id = await createOrder(ctx, 1500);
    const paid = await payOrder(ctx, id);
    assert.equal(paid.status, 200, paid.text);
    const outbox = outboxRows(ctx);
    assert.equal(outbox.length, 1);
    const relay = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '30', OUTBOX_LEASE_MS: '2000' });
    await waitUntil([relay], async () => (await listJsonFiles(ctx.queueDir)).length >= 1, { message: 'relay publishes a queue file' });
    const messages = await readMessages(ctx.queueDir);
    const message = messages.find((m) => m.eventId === outbox[0].event_id);
    assert.ok(message, `no message for ${outbox[0].event_id}: ${JSON.stringify(messages)}`);
    assert.equal(message.eventType, 'order.paid');
    assert.equal(message.orderId, id);
    assert.equal(message.version, 1);
    assert.equal(typeof message.occurredAt, 'string');
    assert.ok(message.occurredAt.length > 0);
    assert.equal(typeof message.deliveryId, 'string');
    assert.ok(message.deliveryId.length > 0);
    assert.deepEqual(message.payload, JSON.parse(outbox[0].payload_json));
    const entries = await fsp.readdir(ctx.queueDir, { withFileTypes: true });
    assert.ok(
      entries.every((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.')),
      `unexpected queue entries: ${entries.map((entry) => entry.name).join(',')}`,
    );
    await waitUntil([relay], async () => outboxRows(ctx)[0].status === 'sent', { message: 'outbox marked sent' });
    await relay.stop();
  });
});

test('relay does not lose events when sent update fails or after a crash in the publish-to-mark window', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const id = await createOrder(ctx, 800);
    assert.equal((await payOrder(ctx, id)).status, 200);
    const outboxRow = outboxRows(ctx)[0];
    createTrigger(ctx, 'block_sent_update', "BEFORE UPDATE OF status ON outbox WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'sent update blocked'); END;");
    const relay = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '30', OUTBOX_LEASE_MS: '300', OUTBOX_RETRY_BASE_MS: '80' });
    await waitUntil([relay], async () => {
      const messages = await readMessages(ctx.queueDir);
      return messages.some((m) => m.eventId === outboxRow.event_id);
    }, { message: 'event published while sent update is blocked' });
    assert.equal(outboxRows(ctx)[0].status, 'pending', 'outbox must not be marked sent when the sent update fails');
    await relay.stop('SIGKILL');
    dropTrigger(ctx, 'block_sent_update');
    const relay2 = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '30', OUTBOX_LEASE_MS: '300', OUTBOX_RETRY_BASE_MS: '80' });
    await waitUntil([relay2], async () => outboxRows(ctx)[0].status === 'sent', { timeoutMs: 12000, message: 'outbox eventually sent after crash recovery' });
    const messages = await readMessages(ctx.queueDir);
    const forEvent = messages.filter((m) => m.eventId === outboxRow.event_id);
    assert.ok(forEvent.length >= 1, 'event must appear in the queue at least once');
    for (const message of forEvent) assert.equal(message.eventType, 'order.paid');
    await relay2.stop();
  });
});

test('multiple relays claim disjoint events on the normal path', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const count = scaleN(4, 12);
    const ids = [];
    for (let i = 0; i < count; i += 1) ids.push(await createOrder(ctx, 1000 + i));
    const relayA = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '20', OUTBOX_LEASE_MS: '3000' });
    const relayB = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '20', OUTBOX_LEASE_MS: '3000' });
    const payResponses = await Promise.all(ids.map((id) => payOrder(ctx, id)));
    for (const res of payResponses) assert.equal(res.status, 200, res.text);
    await waitUntil([relayA, relayB], async () => {
      const rows = outboxRows(ctx);
      return rows.length === count && rows.every((r) => r.status === 'sent');
    }, { timeoutMs: 15000, message: 'all outbox rows sent by the two relays' });
    await waitUntil([relayA, relayB], async () => (await listJsonFiles(ctx.queueDir)).length >= count, { timeoutMs: 5000, message: 'all queue files present' });
    await sleep(300);
    const messages = await readMessages(ctx.queueDir);
    assert.equal(messages.length, count, `expected one delivery per event, got ${messages.length}: ${messages.map((m) => `${m.eventId}:${m.deliveryId}`).join(',')}`);
    assert.equal(new Set(messages.map((m) => m.eventId)).size, count);
    const expected = new Set(outboxRows(ctx).map((r) => r.event_id));
    for (const message of messages) assert.ok(expected.has(message.eventId));
    await relayA.stop();
    await relayB.stop();
  });
});

test('relay retries publish failures with backoff and publishes once the failure clears', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const id = await createOrder(ctx, 999);
    assert.equal((await payOrder(ctx, id)).status, 200);
    const blockedQueue = path.join(ctx.server.dataDir, 'blocked-queue');
    await fsp.writeFile(blockedQueue, 'not a directory');
    const relay = ctx.startWorker('outbox:relay', {
      QUEUE_DIR: blockedQueue,
      OUTBOX_POLL_MS: '20',
      OUTBOX_LEASE_MS: '500',
      OUTBOX_RETRY_BASE_MS: '150',
      OUTBOX_MAX_ATTEMPTS: '5',
    });
    await waitUntil([relay], async () => outboxRows(ctx)[0].attempts >= 1, { timeoutMs: 5000, message: 'first relay publish failure recorded' });
    const firstFailureRow = outboxRows(ctx)[0];
    assert.equal(firstFailureRow.status, 'pending');
    assert.equal(typeof firstFailureRow.last_error, 'string');
    assert.ok(firstFailureRow.last_error.length > 0);
    const observedAttempts = firstFailureRow.attempts;
    await waitUntil([relay], async () => outboxRows(ctx)[0].attempts > observedAttempts, { timeoutMs: 5000, message: 'second relay publish attempt after backoff' });
    assert.equal(outboxRows(ctx)[0].status, 'pending');
    await fsp.rm(blockedQueue, { force: true });
    await waitUntil([relay], async () => outboxRows(ctx)[0].status === 'sent', { timeoutMs: 10000, message: 'outbox sent after queue dir becomes writable' });
    const messages = await readMessages(blockedQueue);
    assert.ok(messages.some((m) => m.eventId === outboxRows(ctx)[0].event_id));
    await relay.stop();
  });
});

test('relay dead-letters repeatedly failing events and requeue-dead resets by id or all', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const id1 = await createOrder(ctx, 111);
    const id2 = await createOrder(ctx, 222);
    assert.equal((await payOrder(ctx, id1)).status, 200);
    assert.equal((await payOrder(ctx, id2)).status, 200);
    const blockedQueue = path.join(ctx.server.dataDir, 'blocked-dead-queue');
    await fsp.writeFile(blockedQueue, 'blocked');
    const relay = ctx.startWorker('outbox:relay', {
      QUEUE_DIR: blockedQueue,
      OUTBOX_POLL_MS: '20',
      OUTBOX_LEASE_MS: '500',
      OUTBOX_RETRY_BASE_MS: '120',
      OUTBOX_MAX_ATTEMPTS: '3',
    });
    await waitUntil([relay], async () => {
      const rows = outboxRows(ctx);
      return rows.length === 2 && rows.every((r) => r.attempts >= 1);
    }, { timeoutMs: 5000, message: 'first relay publish failures recorded' });
    const firstFailureAt = Date.now();
    await waitUntil([relay], async () => {
      const rows = outboxRows(ctx);
      return rows.length === 2 && rows.every((r) => r.status === 'dead');
    }, { timeoutMs: 10000, message: 'outbox rows dead-lettered after max attempts' });
    const retryElapsed = Date.now() - firstFailureAt;
    assert.ok(retryElapsed >= 240, `relay failed too fast to be backing off (${retryElapsed}ms after first failure)`);
    const deadRows = outboxRows(ctx);
    for (const row of deadRows) {
      assert.equal(row.attempts, 3);
      assert.equal(typeof row.last_error, 'string');
      assert.ok(row.last_error.length > 0);
    }
    await relay.stop();
    const target = deadRows[0];
    const requeueOne = await runNpm('outbox:requeue-dead', [String(target.id)], { cwd: WORKDIR, env: ctx.env, timeoutMs: 30000 });
    assert.equal(requeueOne.code, 0, `${requeueOne.stdout}\n${requeueOne.stderr}`);
    let rows = outboxRows(ctx);
    const resetOne = rows.find((r) => r.id === target.id);
    const stillDead = rows.find((r) => r.id === deadRows[1].id);
    assert.equal(resetOne.status, 'pending');
    assert.equal(resetOne.attempts, 0);
    assert.equal(resetOne.last_error, null);
    assert.equal(stillDead.status, 'dead');
    const requeueAll = await runNpm('outbox:requeue-dead', [], { cwd: WORKDIR, env: ctx.env, timeoutMs: 30000 });
    assert.equal(requeueAll.code, 0, `${requeueAll.stdout}\n${requeueAll.stderr}`);
    rows = outboxRows(ctx);
    assert.ok(rows.every((r) => r.status === 'pending' && r.attempts === 0 && r.last_error === null));
    await fsp.rm(blockedQueue, { force: true });
    const relay2 = ctx.startWorker('outbox:relay', {
      QUEUE_DIR: blockedQueue,
      OUTBOX_POLL_MS: '20',
      OUTBOX_LEASE_MS: '500',
      OUTBOX_RETRY_BASE_MS: '120',
      OUTBOX_MAX_ATTEMPTS: '3',
    });
    await waitUntil([relay2], async () => outboxRows(ctx).every((r) => r.status === 'sent'), { timeoutMs: 10000, message: 'requeued outbox rows sent' });
    const messages = await readMessages(blockedQueue);
    assert.equal(new Set(messages.map((m) => m.eventId)).size, 2);
    await relay2.stop();
  });
});

test('consumer applies each event exactly once across duplicate deliveries and multiple consumers', { timeout: 30000 }, async () => {
  await withHarness(async (ctx) => {
    const orderId = await createOrder(ctx, 4321);
    const eventId = `evt-${crypto.randomUUID()}`;
    const message = makeMessage({ eventId, eventType: 'order.paid', orderId, version: 1 });
    const consumerA = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20' });
    const consumerB = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20' });
    for (let i = 0; i < 4; i += 1) {
      await writeMessage(ctx.queueDir, { ...message, deliveryId: `dlv-${i}-${crypto.randomUUID()}` });
    }
    await waitUntil([consumerA, consumerB], async () => (await listJsonFiles(ctx.queueDir)).length === 0, { timeoutMs: 10000, message: 'duplicate messages acked' });
    await waitUntil([consumerA, consumerB], async () => queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n === 1, { timeoutMs: 5000, message: 'notification written once' });
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n, 1);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [eventId]).n, 1);
    const notification = queryOne(ctx, 'SELECT order_id, event_id, message, created_at FROM notifications WHERE event_id = ?', [eventId]);
    assert.equal(notification.order_id, orderId);
    assert.equal(typeof notification.message, 'string');
    assert.ok(notification.message.length > 0);
    assert.equal(typeof notification.created_at, 'string');
    assert.ok(notification.created_at.length > 0);
    const projection = queryOne(ctx, 'SELECT order_id, status, version FROM order_projection WHERE order_id = ?', [orderId]);
    assert.equal(projection.status, 'paid');
    assert.equal(projection.version, 1);

    await writeMessage(ctx.queueDir, { ...message, deliveryId: `dlv-redelivery-${crypto.randomUUID()}` });
    await waitUntil([consumerA, consumerB], async () => (await listJsonFiles(ctx.queueDir)).length === 0, { timeoutMs: 10000, message: 're-delivered message acked' });
    await sleep(150);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n, 1);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [eventId]).n, 1);
    assert.deepEqual(await listJsonFiles(path.join(ctx.queueDir, 'dead')), []);
    await consumerA.stop();
    await consumerB.stop();
  });
});

test('out-of-order older events do not regress the projection but still produce their own notification once', { timeout: 30000 }, async () => {
  await withHarness(async (ctx) => {
    const orderId = await createOrder(ctx, 777);
    const paidEventId = `evt-paid-${crypto.randomUUID()}`;
    const fulfilledEventId = `evt-fulfilled-${crypto.randomUUID()}`;
    const consumer = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20' });
    await writeMessage(ctx.queueDir, makeMessage({ eventId: fulfilledEventId, eventType: 'order.fulfilled', orderId, version: 2 }));
    await waitUntil([consumer], async () => queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [fulfilledEventId]).n === 1, { timeoutMs: 8000, message: 'version 2 processed' });
    let projection = queryOne(ctx, 'SELECT status, version FROM order_projection WHERE order_id = ?', [orderId]);
    assert.equal(projection.status, 'fulfilled');
    assert.equal(projection.version, 2);
    await writeMessage(ctx.queueDir, makeMessage({ eventId: paidEventId, eventType: 'order.paid', orderId, version: 1 }));
    await waitUntil([consumer], async () => (await listJsonFiles(ctx.queueDir)).length === 0 && queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [paidEventId]).n === 1, { timeoutMs: 8000, message: 'version 1 processed' });
    projection = queryOne(ctx, 'SELECT status, version FROM order_projection WHERE order_id = ?', [orderId]);
    assert.equal(projection.status, 'fulfilled');
    assert.equal(projection.version, 2);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [fulfilledEventId]).n, 1);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [paidEventId]).n, 1);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE order_id = ?', [orderId]).n, 2);
    await consumer.stop();
  });
});

test('consumer retries failed messages with backoff and succeeds once the failure clears', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const orderId = await createOrder(ctx, 2000);
    const eventId = `evt-${crypto.randomUUID()}`;
    createTrigger(ctx, 'block_notifications', "BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'notification insert blocked'); END;");
    const consumer = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20', CONSUMER_RETRY_BASE_MS: '150', CONSUMER_MAX_ATTEMPTS: '6' });
    await writeMessage(ctx.queueDir, makeMessage({ eventId, eventType: 'order.paid', orderId, version: 1 }));
    await sleep(400);
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n, 0);
    assert.equal((await listJsonFiles(ctx.queueDir)).length, 1, 'message must stay in the queue while failing');
    assert.deepEqual(await listJsonFiles(path.join(ctx.queueDir, 'dead')), []);
    dropTrigger(ctx, 'block_notifications');
    await waitUntil([consumer], async () => (await listJsonFiles(ctx.queueDir)).length === 0 && queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n === 1, { timeoutMs: 12000, message: 'message processed after failure clears' });
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [eventId]).n, 1);
    const projection = queryOne(ctx, 'SELECT status, version FROM order_projection WHERE order_id = ?', [orderId]);
    assert.equal(projection.status, 'paid');
    assert.equal(projection.version, 1);
    await consumer.stop();
  });
});

test('consumer dead-letters repeated failures with backoff metadata and requeue-dead reprocesses them', { timeout: 40000 }, async () => {
  await withHarness(async (ctx) => {
    const orderId = await createOrder(ctx, 3000);
    const eventId = `evt-${crypto.randomUUID()}`;
    const message = makeMessage({ eventId, eventType: 'order.fulfilled', orderId, version: 2, deliveryId: `dlv-${crypto.randomUUID()}` });
    createTrigger(ctx, 'block_notifications', "BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'notification insert blocked'); END;");
    const consumer = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20', CONSUMER_RETRY_BASE_MS: '150', CONSUMER_MAX_ATTEMPTS: '3' });
    const deadDir = path.join(ctx.queueDir, 'dead');
    const startedAt = Date.now();
    await writeMessage(ctx.queueDir, message);
    await waitUntil([consumer], async () => (await listJsonFiles(deadDir)).length === 1 && (await listJsonFiles(ctx.queueDir)).length === 0, { timeoutMs: 10000, message: 'message moved to dead letter' });
    const deadElapsed = Date.now() - startedAt;
    assert.ok(deadElapsed >= 300, `message dead-lettered too fast to be backing off (${deadElapsed}ms)`);
    assert.deepEqual(await listJsonFiles(ctx.queueDir), [], 'dead-lettered message must leave the active queue');
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n, 0);
    const deadFile = (await listJsonFiles(deadDir))[0];
    const deadMessage = JSON.parse(await fsp.readFile(path.join(deadDir, deadFile), 'utf8'));
    assert.equal(deadMessage.eventId, eventId);
    assert.equal(deadMessage.eventType, 'order.fulfilled');
    assert.equal(deadMessage.orderId, orderId);
    assert.equal(deadMessage.version, 2);
    assert.equal(deadMessage.attempts, 3);
    assert.equal(typeof deadMessage.lastError, 'string');
    assert.ok(deadMessage.lastError.length > 0);
    assert.equal(typeof deadMessage.deadAt, 'string');
    await consumer.stop();
    dropTrigger(ctx, 'block_notifications');
    const requeue = await runNpm('consumer:requeue-dead', [], { cwd: WORKDIR, env: ctx.env, timeoutMs: 30000 });
    assert.equal(requeue.code, 0, `${requeue.stdout}\n${requeue.stderr}`);
    assert.equal((await listJsonFiles(deadDir)).length, 0, 'requeue should empty the dead directory');
    assert.ok((await listJsonFiles(ctx.queueDir)).length >= 1, 'requeue should put the message back in the active queue');
    const consumer2 = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20', CONSUMER_RETRY_BASE_MS: '150', CONSUMER_MAX_ATTEMPTS: '3' });
    await waitUntil([consumer2], async () => (await listJsonFiles(ctx.queueDir)).length === 0 && queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?', [eventId]).n === 1, { timeoutMs: 10000, message: 'requeued dead letter processed' });
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [eventId]).n, 1);
    const projection = queryOne(ctx, 'SELECT status, version FROM order_projection WHERE order_id = ?', [orderId]);
    assert.equal(projection.status, 'fulfilled');
    assert.equal(projection.version, 2);
    await consumer2.stop();
  });
});

test('concurrent payments and fulfillments are all delivered, notified once each, and projected correctly', { timeout: 60000 }, async () => {
  await withHarness(async (ctx) => {
    const count = scaleN(4, 12);
    const orderIds = [];
    for (let i = 0; i < count; i += 1) orderIds.push(await createOrder(ctx, 500 + i));
    const relayA = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '20', OUTBOX_LEASE_MS: '2000' });
    const relayB = ctx.startWorker('outbox:relay', { OUTBOX_POLL_MS: '20', OUTBOX_LEASE_MS: '2000' });
    const consumerA = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20' });
    const consumerB = ctx.startWorker('consumer:notify', { CONSUMER_POLL_MS: '20' });
    const workers = [relayA, relayB, consumerA, consumerB];
    await Promise.all(orderIds.map(async (id) => {
      const paid = await payOrder(ctx, id);
      assert.equal(paid.status, 200, paid.text);
      const fulfilled = await fulfillOrder(ctx, id);
      assert.equal(fulfilled.status, 200, fulfilled.text);
    }));
    const totalEvents = count * 2;
    await waitUntil(workers, async () => {
      const outbox = outboxRows(ctx);
      const notifications = queryOne(ctx, 'SELECT COUNT(*) AS n FROM notifications').n;
      const queueFiles = await listJsonFiles(ctx.queueDir);
      return outbox.length === totalEvents && outbox.every((r) => r.status === 'sent') && notifications === totalEvents && queueFiles.length === 0;
    }, { timeoutMs: 30000, message: 'all events delivered and consumed' });
    const outbox = outboxRows(ctx);
    assert.equal(outbox.length, totalEvents);
    assert.equal(new Set(outbox.map((r) => r.event_id)).size, totalEvents);
    assert.ok(outbox.every((r) => r.status === 'sent'));
    assert.equal(queryOne(ctx, 'SELECT COUNT(*) AS n FROM processed_events').n, totalEvents);
    const notifications = queryAll(ctx, 'SELECT order_id, event_id FROM notifications ORDER BY id');
    assert.equal(notifications.length, totalEvents);
    assert.equal(new Set(notifications.map((n) => n.event_id)).size, totalEvents);
    const perOrder = new Map();
    for (const notification of notifications) perOrder.set(notification.order_id, (perOrder.get(notification.order_id) || 0) + 1);
    for (const id of orderIds) assert.equal(perOrder.get(id), 2);
    const projections = queryAll(ctx, 'SELECT order_id, status, version FROM order_projection ORDER BY order_id');
    assert.equal(projections.length, count);
    for (const projection of projections) {
      assert.equal(projection.status, 'fulfilled');
      assert.equal(projection.version, 2);
    }
    assert.deepEqual(await listJsonFiles(path.join(ctx.queueDir, 'dead')), []);
    for (const worker of workers) assert.ok(!worker.exited, `${worker.label} exited unexpectedly: ${worker.stderr.slice(-300)}`);
    for (const worker of workers) await worker.stop();
  });
});

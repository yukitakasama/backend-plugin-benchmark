import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startServer, request } from '../../../harness/lib/bench.mjs';

const SECRET = 'task13-webhook-secret';
const TEST_TIMEOUT = { timeout: 30000 };

async function withServer(fn) {
  const server = await startServer({ env: { WEBHOOK_SECRET: SECRET } });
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

function query(dbPath, sql, params = []) {
  const db = openDb(dbPath);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function execSql(dbPath, sql) {
  const db = openDb(dbPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function readState(dbPath) {
  const orders = query(dbPath, 'SELECT * FROM orders ORDER BY id');
  const history = query(dbPath, 'SELECT * FROM order_status_history ORDER BY id');
  const outbox = query(dbPath, 'SELECT * FROM outbox ORDER BY id');
  const events = query(dbPath, 'SELECT * FROM webhook_events ORDER BY event_id');
  return { orders, history, outbox, events };
}

async function createOrder(server, amountCents = 1000, currency = 'USD') {
  const res = await request(server.baseUrl, '/api/orders', { method: 'POST', json: { amountCents, currency } });
  assert.equal(res.status, 201, `create order failed: ${res.text}`);
  assert.equal(res.json.status, 'pending');
  assert.equal(res.json.amountCents, amountCents);
  assert.equal(res.json.currency, currency);
  assert.equal(res.json.version, 0);
  return res.json;
}

function signRaw(raw) {
  return crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

async function sendWebhook(server, raw, options = {}) {
  const headers = { 'content-type': 'application/json' };
  if (!options.omitSignature) headers['x-signature'] = options.signature ?? signRaw(raw);
  if (!options.omitTimestamp) headers['x-timestamp'] = String(options.timestamp ?? nowSeconds());
  return request(server.baseUrl, '/api/webhooks/payment', { method: 'POST', headers, body: raw });
}

function payloadFor(order, eventId, overrides = {}) {
  return {
    eventId,
    eventType: 'payment.succeeded',
    orderId: order.id,
    amountCents: order.amountCents,
    currency: order.currency,
    occurredAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function assertTransitionRow(row, expectedFrom, expectedTo) {
  assert.equal(row.from_status, expectedFrom, JSON.stringify(row));
  assert.equal(row.to_status, expectedTo, JSON.stringify(row));
  assert.equal(typeof row.reason, 'string', 'history reason must be a string');
  assert.ok(row.reason.length > 0, 'history reason must not be empty');
  assert.equal(typeof row.created_at, 'string');
  assert.ok(row.created_at.length > 0);
}

test('state machine rejects illegal transitions and cancel is idempotent', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);

    const badFulfill = await request(server.baseUrl, `/api/orders/${order.id}/fulfill`, { method: 'POST' });
    assert.equal(badFulfill.status, 409, badFulfill.text);
    assert.equal(badFulfill.json?.code, 'INVALID_TRANSITION');
    let state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'pending');
    assert.equal(state.orders[0].version, 0);
    assert.equal(state.history.length, 0, 'failed fulfill must not write history');
    assert.equal(state.outbox.length, 0, 'failed fulfill must not write outbox');

    const cancelled = await request(server.baseUrl, `/api/orders/${order.id}/cancel`, { method: 'POST', json: { reason: 'buyer changed mind' } });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.json.status, 'cancelled');
    assert.equal(cancelled.json.version, 1);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'cancelled');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assertTransitionRow(state.history[0], 'pending', 'cancelled');
    assert.equal(state.outbox.length, 1);
    assert.equal(typeof state.outbox[0].event_id, 'string');
    assert.ok(state.outbox[0].event_id.length > 0);
    assert.ok(typeof state.outbox[0].event_type === 'string' && state.outbox[0].event_type.length > 0);
    assert.doesNotThrow(() => JSON.parse(state.outbox[0].payload));
    assert.equal(typeof state.outbox[0].created_at, 'string');

    const cancelAgain = await request(server.baseUrl, `/api/orders/${order.id}/cancel`, { method: 'POST' });
    assert.equal(cancelAgain.status, 200, cancelAgain.text);
    assert.equal(cancelAgain.json.status, 'cancelled');
    state = readState(server.dbPath);
    assert.equal(state.orders[0].version, 1, 'cancelling an already cancelled order must not bump version');
    assert.equal(state.history.length, 1, 'cancelling an already cancelled order must not add history');
    assert.equal(state.outbox.length, 1, 'cancelling an already cancelled order must not add outbox');

    const fulfillCancelled = await request(server.baseUrl, `/api/orders/${order.id}/fulfill`, { method: 'POST' });
    assert.equal(fulfillCancelled.status, 409, fulfillCancelled.text);
    assert.equal(fulfillCancelled.json?.code, 'INVALID_TRANSITION');
  });
});

test('paid order can be fulfilled, fulfilled order cannot be cancelled, paid order can be cancelled', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const raw = JSON.stringify(payloadFor(order, 'evt-paid-1'));
    const paid = await sendWebhook(server, raw);
    assert.equal(paid.status, 200, paid.text);
    let state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assertTransitionRow(state.history[0], 'pending', 'paid');
    assert.equal(state.outbox.length, 1);
    assert.equal(state.outbox[0].event_id, 'evt-paid-1', 'payment outbox must use the webhook eventId');

    const fulfilled = await request(server.baseUrl, `/api/orders/${order.id}/fulfill`, { method: 'POST' });
    assert.equal(fulfilled.status, 200, fulfilled.text);
    assert.equal(fulfilled.json.status, 'fulfilled');
    assert.equal(fulfilled.json.version, 2);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'fulfilled');
    assert.equal(state.orders[0].version, 2);
    assert.equal(state.history.length, 2);
    assertTransitionRow(state.history[1], 'paid', 'fulfilled');
    assert.equal(state.outbox.length, 2);
    assert.notEqual(state.outbox[0].event_id, state.outbox[1].event_id, 'internal commands must generate unique eventIds');
    assert.ok(state.outbox[1].event_id.length > 0);
    assert.doesNotThrow(() => JSON.parse(state.outbox[1].payload));

    const cancelFulfilled = await request(server.baseUrl, `/api/orders/${order.id}/cancel`, { method: 'POST' });
    assert.equal(cancelFulfilled.status, 409, cancelFulfilled.text);
    assert.equal(cancelFulfilled.json?.code, 'INVALID_TRANSITION');
    const after = readState(server.dbPath);
    assert.equal(after.orders[0].status, 'fulfilled');
    assert.equal(after.orders[0].version, 2);
    assert.equal(after.history.length, 2);
    assert.equal(after.outbox.length, 2);

    const order2 = await createOrder(server);
    const raw2 = JSON.stringify(payloadFor(order2, 'evt-paid-2'));
    const paid2 = await sendWebhook(server, raw2);
    assert.equal(paid2.status, 200, paid2.text);
    const cancelPaid = await request(server.baseUrl, `/api/orders/${order2.id}/cancel`, { method: 'POST' });
    assert.equal(cancelPaid.status, 200, cancelPaid.text);
    assert.equal(cancelPaid.json.status, 'cancelled');
    const order2History = query(server.dbPath, 'SELECT * FROM order_status_history WHERE order_id = ? ORDER BY id', [order2.id]);
    assert.equal(order2History.length, 2);
    assertTransitionRow(order2History[1], 'paid', 'cancelled');
  });
});

test('webhook verifies the raw body signature, rejects stale timestamps and does not process rejected events', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const eventId = 'evt-raw-1';
    const payload = payloadFor(order, eventId);
    const raw = `{ "eventId": "${eventId}",
  "eventType": "payment.succeeded", "orderId": ${order.id},
  "amountCents": ${order.amountCents}, "currency": "USD",
  "occurredAt": "2025-01-01T00:00:00.000Z" }`;

    const wrongSignature = await sendWebhook(server, raw, {
      signature: signRaw(JSON.stringify(payload)),
      timestamp: nowSeconds(),
    });
    assert.equal(wrongSignature.status, 400, wrongSignature.text);
    assert.equal(wrongSignature.json?.code, 'INVALID_SIGNATURE');
    let state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'pending');
    assert.equal(state.orders[0].version, 0);
    assert.equal(state.history.length, 0);
    assert.equal(state.outbox.length, 0);

    const stale = await sendWebhook(server, raw, {
      timestamp: nowSeconds() - 301,
    });
    assert.equal(stale.status, 400, stale.text);
    assert.equal(stale.json?.code, 'STALE_TIMESTAMP');
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'pending');
    assert.equal(state.orders[0].version, 0);
    assert.equal(state.history.length, 0);
    assert.equal(state.outbox.length, 0);

    const missingSignature = await sendWebhook(server, raw, { omitSignature: true, timestamp: nowSeconds() });
    assert.equal(missingSignature.status, 400, missingSignature.text);
    assert.equal(missingSignature.json?.code, 'INVALID_SIGNATURE');

    const valid = await sendWebhook(server, raw, { timestamp: nowSeconds() });
    assert.equal(valid.status, 200, valid.text);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid', 'rejected attempts must not consume the eventId');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);
    assert.equal(state.outbox[0].event_id, eventId);
  });
});

test('eventId is globally idempotent and payload reuse is rejected', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order1 = await createOrder(server);
    const order2 = await createOrder(server);
    const eventId = 'evt-idem-1';
    const raw = JSON.stringify(payloadFor(order1, eventId));
    const first = await sendWebhook(server, raw);
    assert.equal(first.status, 200, first.text);
    let state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);

    const duplicate = await sendWebhook(server, raw);
    assert.equal(duplicate.status, 200, duplicate.text);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);

    const reusedPayload = JSON.stringify(payloadFor(order1, eventId, { amountCents: order1.amountCents + 1 }));
    const reuse = await sendWebhook(server, reusedPayload);
    assert.equal(reuse.status, 409, reuse.text);
    assert.equal(reuse.json?.code, 'EVENT_ID_REUSE');
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);

    const reusedOtherOrder = JSON.stringify(payloadFor(order2, eventId));
    const reuseOther = await sendWebhook(server, reusedOtherOrder);
    assert.equal(reuseOther.status, 409, reuseOther.text);
    assert.equal(reuseOther.json?.code, 'EVENT_ID_REUSE');
    state = readState(server.dbPath);
    assert.equal(state.orders[1].status, 'pending', 'eventId reuse must not touch another order');

    const secondEvent = JSON.stringify(payloadFor(order1, 'evt-idem-2'));
    const idempotentSecond = await sendWebhook(server, secondEvent);
    assert.equal(idempotentSecond.status, 200, idempotentSecond.text);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1, 'a second event for an already paid order is an idempotent success');
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1, 'idempotent payment must not add outbox rows');
    assert.equal(state.outbox[0].event_id, eventId);
  });
});

test('amount or currency mismatch returns AMOUNT_MISMATCH, keeps audit and leaves the order unchanged', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server, 2500, 'USD');
    const wrongAmount = JSON.stringify(payloadFor(order, 'evt-mismatch-amount', { amountCents: 2499 }));
    const resAmount = await sendWebhook(server, wrongAmount);
    assert.equal(resAmount.status, 409, resAmount.text);
    assert.equal(resAmount.json?.code, 'AMOUNT_MISMATCH');
    let state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'pending');
    assert.equal(state.orders[0].version, 0);
    assert.equal(state.history.length, 0);
    assert.equal(state.outbox.length, 0);
    const auditAmount = state.events.find((e) => e.event_id === 'evt-mismatch-amount');
    assert.ok(auditAmount, 'mismatch must be recorded in webhook_events audit table');
    assert.equal(typeof auditAmount.outcome, 'string');
    assert.ok(auditAmount.outcome.length > 0);
    assert.notEqual(auditAmount.outcome, 'processed');

    const wrongCurrency = JSON.stringify(payloadFor(order, 'evt-mismatch-currency', { currency: 'EUR' }));
    const resCurrency = await sendWebhook(server, wrongCurrency);
    assert.equal(resCurrency.status, 409, resCurrency.text);
    assert.equal(resCurrency.json?.code, 'AMOUNT_MISMATCH');
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'pending');
    assert.equal(state.orders[0].version, 0);
    assert.equal(state.history.length, 0);
    assert.equal(state.outbox.length, 0);
    assert.ok(state.events.find((e) => e.event_id === 'evt-mismatch-currency'));

    const good = JSON.stringify(payloadFor(order, 'evt-mismatch-good'));
    const ok = await sendWebhook(server, good);
    assert.equal(ok.status, 200, ok.text);
    state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);
  });
});

test('cancelled orders reject payment.succeeded and fulfilled orders treat repeat payments as idempotent', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const cancelledOrder = await createOrder(server);
    const cancel = await request(server.baseUrl, `/api/orders/${cancelledOrder.id}/cancel`, { method: 'POST' });
    assert.equal(cancel.status, 200, cancel.text);
    const payCancelled = await sendWebhook(server, JSON.stringify(payloadFor(cancelledOrder, 'evt-cancelled')));
    assert.equal(payCancelled.status, 409, payCancelled.text);
    assert.equal(payCancelled.json?.code, 'INVALID_TRANSITION');
    let state = readState(server.dbPath);
    let row = state.orders.find((o) => o.id === cancelledOrder.id);
    assert.equal(row.status, 'cancelled');
    assert.equal(row.version, 1);
    assert.equal(query(server.dbPath, 'SELECT * FROM order_status_history WHERE order_id = ?', [cancelledOrder.id]).length, 1);
    assert.equal(state.outbox.filter((o) => JSON.parse(o.payload).orderId === cancelledOrder.id).length, 1);

    const order = await createOrder(server);
    const paid = await sendWebhook(server, JSON.stringify(payloadFor(order, 'evt-fulfilled-1')));
    assert.equal(paid.status, 200, paid.text);
    const fulfilled = await request(server.baseUrl, `/api/orders/${order.id}/fulfill`, { method: 'POST' });
    assert.equal(fulfilled.status, 200, fulfilled.text);
    const outboxBeforeRepeat = readState(server.dbPath).outbox.length;
    const repeat = await sendWebhook(server, JSON.stringify(payloadFor(order, 'evt-fulfilled-2')));
    assert.equal(repeat.status, 200, repeat.text);
    state = readState(server.dbPath);
    row = state.orders.find((o) => o.id === order.id);
    assert.equal(row.status, 'fulfilled');
    assert.equal(row.version, 2);
    assert.equal(query(server.dbPath, 'SELECT * FROM order_status_history WHERE order_id = ?', [order.id]).length, 2);
    assert.equal(state.outbox.length, outboxBeforeRepeat, 'repeat payment for fulfilled order must not add outbox rows');
  });
});

test('an outbox insert failure rolls back the whole transition and the event can be retried', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    execSql(server.dbPath, "CREATE TRIGGER bench_fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'outbox failure'); END");
    try {
      const raw = JSON.stringify(payloadFor(order, 'evt-rollback'));
      const res = await sendWebhook(server, raw);
      assert.ok(res.status >= 500, `outbox failure should surface as 5xx, got ${res.status}: ${res.text}`);
      const state = readState(server.dbPath);
      assert.equal(state.orders[0].status, 'pending', 'order update must be rolled back');
      assert.equal(state.orders[0].version, 0, 'version bump must be rolled back');
      assert.equal(state.history.length, 0, 'history insert must be rolled back');
      assert.equal(state.outbox.length, 0);
    } finally {
      execSql(server.dbPath, 'DROP TRIGGER IF EXISTS bench_fail_outbox');
    }

    const retry = await sendWebhook(server, JSON.stringify(payloadFor(order, 'evt-rollback')));
    assert.equal(retry.status, 200, retry.text);
    const state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1);
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1);
    assert.equal(state.outbox[0].event_id, 'evt-rollback');
  });
});

test('concurrent identical webhooks transition the order exactly once', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const raw = JSON.stringify(payloadFor(order, 'evt-concurrent-same'));
    const responses = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(server, raw)));
    for (const res of responses) assert.equal(res.status, 200, `concurrent duplicate webhook failed: ${res.status} ${res.text}`);
    const state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1, 'concurrent duplicates must bump version exactly once');
    assert.equal(state.history.length, 1, 'concurrent duplicates must write one history row');
    assert.equal(state.outbox.length, 1, 'concurrent duplicates must write one outbox row');
    assert.equal(state.outbox[0].event_id, 'evt-concurrent-same');
    assert.equal(state.events.filter((e) => e.event_id === 'evt-concurrent-same').length, 1);
  });
});

test('concurrent distinct webhooks race to a single payment transition', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const eventIds = Array.from({ length: 8 }, (_, i) => `evt-race-${i}`);
    const responses = await Promise.all(eventIds.map((id) => sendWebhook(server, JSON.stringify(payloadFor(order, id)))));
    for (const res of responses) {
      assert.ok(res.status === 200 || res.status === 409, `unexpected status ${res.status}: ${res.text}`);
      if (res.status === 409) assert.ok(['INVALID_TRANSITION', 'EVENT_ID_REUSE'].includes(res.json?.code), res.text);
    }
    const state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'paid');
    assert.equal(state.orders[0].version, 1, 'only one real transition may happen');
    assert.equal(state.history.length, 1);
    assert.equal(state.outbox.length, 1, 'idempotent webhooks must not add outbox rows');
    assert.ok(eventIds.includes(state.outbox[0].event_id), 'payment outbox must use one of the racing eventIds');
    for (const id of eventIds) {
      assert.ok(state.events.some((e) => e.event_id === id), `event ${id} should be remembered for idempotency`);
    }
  });
});

test('concurrent fulfill and cancel on a paid order keep history, outbox and version consistent', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const paid = await sendWebhook(server, JSON.stringify(payloadFor(order, 'evt-race-paid')));
    assert.equal(paid.status, 200, paid.text);
    const operations = [
      ...Array.from({ length: 6 }, () => ({ path: `/api/orders/${order.id}/fulfill` })),
      ...Array.from({ length: 6 }, () => ({ path: `/api/orders/${order.id}/cancel` })),
    ];
    const responses = await Promise.all(operations.map((op) => request(server.baseUrl, op.path, { method: 'POST' })));
    for (const res of responses) {
      assert.ok(res.status === 200 || res.status === 409, `unexpected status ${res.status}: ${res.text}`);
      if (res.status === 409) assert.equal(res.json?.code, 'INVALID_TRANSITION', res.text);
    }
    const state = readState(server.dbPath);
    const row = state.orders[0];
    const finalStatus = row.status;
    assert.ok(['fulfilled', 'cancelled'].includes(finalStatus), `final status should be terminal: ${finalStatus}`);
    assert.equal(row.version, 2, 'exactly one transition may follow the payment');
    assert.equal(state.history.length, 2);
    const lastHistory = state.history[state.history.length - 1];
    assert.equal(lastHistory.to_status, finalStatus, 'final status must match the last history row');
    assertTransitionRow(state.history[0], 'pending', 'paid');
    const allowedFinalFrom = finalStatus === 'fulfilled' ? ['paid'] : ['paid'];
    assert.ok(allowedFinalFrom.includes(lastHistory.from_status));
    assert.equal(state.outbox.length, 2, 'each real transition writes exactly one outbox row');
    const outboxIds = state.outbox.map((o) => o.event_id);
    assert.equal(new Set(outboxIds).size, outboxIds.length, 'outbox eventIds must be unique');
  });
});

test('concurrent cancel and fulfill on a pending order only allows cancellation', TEST_TIMEOUT, async () => {
  await withServer(async (server) => {
    const order = await createOrder(server);
    const operations = [
      ...Array.from({ length: 4 }, () => ({ path: `/api/orders/${order.id}/cancel`, expect: 200 })),
      ...Array.from({ length: 4 }, () => ({ path: `/api/orders/${order.id}/fulfill`, expect: 409 })),
    ];
    const responses = await Promise.all(operations.map((op) => request(server.baseUrl, op.path, { method: 'POST' })));
    for (let i = 0; i < responses.length; i += 1) {
      const res = responses[i];
      assert.equal(res.status, operations[i].expect, `${operations[i].path}: ${res.status} ${res.text}`);
      if (res.status === 409) assert.equal(res.json?.code, 'INVALID_TRANSITION');
    }
    const state = readState(server.dbPath);
    assert.equal(state.orders[0].status, 'cancelled');
    assert.equal(state.orders[0].version, 1, 'only one cancel may transition the order');
    assert.equal(state.history.length, 1);
    assertTransitionRow(state.history[0], 'pending', 'cancelled');
    assert.equal(state.outbox.length, 1);
  });
});
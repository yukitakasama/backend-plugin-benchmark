import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  request,
  runCommand,
  runNpm,
  sleep,
  getTmpDir,
  removeDir,
  scaleN,
  randomText,
  importWorkspace,
} from '../../../harness/lib/bench.mjs';

const TTL_ENV = 'RESERVATION_TTL_MS';
let keyCounter = 0;
function newKey(prefix = 'k') {
  keyCounter += 1;
  return `${prefix}-${keyCounter}-${randomText(6)}`;
}

async function startSharedServers(t, count = 1, env = {}) {
  const dir = await getTmpDir('t16-');
  const dbPath = path.join(dir, 'app.sqlite');
  const serverEnv = { ...env, DATA_DIR: dir, DB_PATH: dbPath };
  const servers = [];
  t.after(async () => {
    for (const server of servers) {
      if (!server.exited) await server.stop();
    }
    await removeDir(dir);
  });
  for (let i = 0; i < count; i += 1) {
    servers.push(await startServer({ env: serverEnv }));
  }
  return { servers, dir, dbPath, serverEnv };
}

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

function seedProduct(dbPath, { initialStock, availableStock = initialStock, name = 'Flash Item' } = {}) {
  return withDb(dbPath, (db) => {
    const result = db.prepare('INSERT INTO products (name, initial_stock, available_stock, price_cents) VALUES (?, ?, ?, ?)').run(name, initialStock, availableStock, 100);
    return Number(result.lastInsertRowid);
  });
}

function queryOne(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => db.prepare(sql).get(...params));
}

function queryAll(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => db.prepare(sql).all(...params));
}

function runExec(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => db.prepare(sql).run(...params));
}

function execRaw(dbPath, sql) {
  withDb(dbPath, (db) => db.exec(sql));
}

function createOrderRequest(baseUrl, productId, userId, key, options = {}) {
  const { quantity = 1 } = options;
  return request(baseUrl, `/api/flash-sale/${productId}/orders`, {
    method: 'POST',
    headers: { 'X-User-Id': userId, 'X-Idempotency-Key': key },
    json: { quantity },
  });
}

async function payRequest(baseUrl, orderId, userId) {
  return request(baseUrl, `/api/orders/${orderId}/pay`, {
    method: 'POST',
    headers: userId ? { 'X-User-Id': userId } : {},
  });
}

function assertOrderShape(order) {
  assert.ok(order && typeof order === 'object', 'order must be an object');
  for (const field of ['id', 'user_id', 'product_id', 'quantity', 'status', 'idempotency_key', 'created_at', 'expires_at', 'version']) {
    assert.ok(Object.prototype.hasOwnProperty.call(order, field), `order is missing ${field}`);
  }
  assert.ok(Object.prototype.hasOwnProperty.call(order, 'paid_at'), 'order is missing paid_at');
  assert.equal(typeof order.id, 'number');
  assert.equal(typeof order.user_id, 'string');
  assert.equal(typeof order.product_id, 'number');
  assert.equal(order.quantity, 1);
  assert.equal(typeof order.version, 'number');
  assert.equal(typeof order.created_at, 'string');
  assert.equal(typeof order.expires_at, 'string');
  assert.ok(Number.isFinite(Date.parse(order.created_at)));
  assert.ok(Number.isFinite(Date.parse(order.expires_at)));
}

async function sweepOnce(dbPath, extraEnv = {}) {
  return runCommand(process.execPath, ['src/sweep.ts', '--once'], {
    env: { ...extraEnv, DB_PATH: dbPath, NODE_NO_WARNINGS: '1' },
    timeoutMs: 30000,
  });
}

function parseJsonLine(stdout) {
  const lines = String(stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  assert.ok(lines.length > 0, 'expected JSON output on stdout');
  return JSON.parse(lines[lines.length - 1]);
}

async function reconcile(dbPath, { fix = false, useNpm = false } = {}) {
  const args = fix ? ['--fix'] : [];
  const env = { ...process.env, DB_PATH: dbPath, NODE_NO_WARNINGS: '1' };
  const result = useNpm
    ? await runNpm('reconcile', args, { env, timeoutMs: 30000 })
    : await runCommand(process.execPath, ['scripts/reconcile-stock.ts', ...args], { env, timeoutMs: 30000 });
  let json;
  const text = String(result.stdout).trim();
  if (text) {
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    try { json = JSON.parse(lines[lines.length - 1]); } catch { json = undefined; }
  }
  return { ...result, json };
}

test('flash sale: concurrent orders across processes never oversell', { timeout: 90000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 2, { [TTL_ENV]: '60000' });
  const stock = scaleN(20, 100);
  const users = scaleN(60, 300);
  const productId = seedProduct(dbPath, { initialStock: stock });
  const attempts = Array.from({ length: users }, (_, index) => {
    const server = servers[index % servers.length];
    return createOrderRequest(server.baseUrl, productId, `race-u-${index}-${randomText(3)}`, newKey('race'));
  });
  const results = await Promise.all(attempts);
  const created = results.filter((res) => res.status === 201);
  const soldOut = results.filter((res) => res.status === 409 && res.json?.code === 'OUT_OF_STOCK');
  assert.equal(created.length, stock, 'exactly available stock orders should succeed');
  assert.equal(soldOut.length, users - stock, 'the rest should report OUT_OF_STOCK');
  assert.equal(results.filter((res) => res.status >= 500).length, 0, 'lock conflicts must not become 5xx responses');
  for (const res of created) assertOrderShape(res.json);
  const product = queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId);
  assert.equal(product.available_stock, 0);
  const active = queryOne(dbPath, "SELECT COUNT(*) AS n FROM orders WHERE product_id = ? AND status IN ('pending_payment', 'paid')", productId);
  assert.equal(Number(active.n), stock);
  const reserve = queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE product_id = ? AND reason = 'reserve'", productId);
  assert.equal(Number(reserve.n), stock);
  const negative = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM products WHERE available_stock < 0');
  assert.equal(Number(negative.n), 0);
});

test('flash sale: one user racing with different keys gets only one order', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 2, { [TTL_ENV]: '60000' });
  const productId = seedProduct(dbPath, { initialStock: 5 });
  const keys = Array.from({ length: scaleN(10, 30) }, () => newKey('solo'));
  const userId = `solo-${randomText(4)}`;
  const results = await Promise.all(keys.map((key, index) => {
    const server = servers[index % servers.length];
    return createOrderRequest(server.baseUrl, productId, userId, key);
  }));
  assert.equal(results.filter((res) => res.status === 201).length, 1);
  assert.equal(results.filter((res) => res.status === 409 && res.json?.code === 'ALREADY_PURCHASED').length, keys.length - 1);
  assert.equal(results.filter((res) => res.status >= 500).length, 0);
  const product = queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId);
  assert.equal(product.available_stock, 4);
  const active = queryOne(dbPath, "SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND product_id = ? AND status IN ('pending_payment', 'paid')", userId, productId);
  assert.equal(Number(active.n), 1);
  const idem = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = ? AND product_id = ?', userId, productId);
  assert.equal(Number(idem.n), 1);
  const createdAudit = queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'order_created' AND user_id = ?", userId);
  assert.equal(Number(createdAudit.n), 1);
});

test('flash sale: concurrent replay of the same idempotency key', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 2, { [TTL_ENV]: '60000' });
  const productId = seedProduct(dbPath, { initialStock: 5 });
  const userId = `replay-${randomText(4)}`;
  const key = newKey('replay');
  const replays = scaleN(8, 24);
  const results = await Promise.all(Array.from({ length: replays }, (_, index) =>
    createOrderRequest(servers[index % servers.length].baseUrl, productId, userId, key)));
  assert.equal(results.filter((res) => res.status >= 500).length, 0);
  const creates = results.filter((res) => res.status === 201);
  const replayed = results.filter((res) => res.status === 200);
  assert.equal(creates.length, 1, 'one request creates the order');
  assert.equal(replayed.length, replays - 1, 'the others replay it');
  const orderId = creates[0].json.id;
  for (const res of replayed) {
    assert.equal(res.json.id, orderId, 'replays must return the same order id');
    assert.equal(res.headers['idempotency-replayed'], 'true');
  }
  const rawReplay = await request(servers[0].baseUrl, `/api/flash-sale/${productId}/orders`, {
    method: 'POST',
    headers: { 'X-User-Id': userId, 'X-Idempotency-Key': key, 'content-type': 'application/json' },
    rawBody: '{ "quantity" : 1 }',
  });
  assert.equal(rawReplay.status, 200, 'semantically identical JSON body replays');
  assert.equal(rawReplay.json.id, orderId);
  assert.equal(rawReplay.headers['idempotency-replayed'], 'true');
  const product = queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId);
  assert.equal(product.available_stock, 4);
  const orders = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders WHERE user_id = ?', userId);
  assert.equal(Number(orders.n), 1);
  const idem = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE key = ?', key);
  assert.equal(Number(idem.n), 1);
  const audit = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ?', orderId);
  assert.equal(Number(audit.n), 1);
  const ledger = queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'reserve'", orderId);
  assert.equal(Number(ledger.n), 1);
});

test('flash sale: idempotency key reuse conflicts and failed requests are not cached', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const p1 = seedProduct(dbPath, { initialStock: 2 });
  const p2 = seedProduct(dbPath, { initialStock: 2 });
  const user = `idem-${randomText(4)}`;
  const key = newKey('idem');
  const created = await createOrderRequest(baseUrl, p1, user, key);
  assert.equal(created.status, 201);
  const orderId = created.json.id;
  const replay = await createOrderRequest(baseUrl, p1, user, key);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, orderId);
  const otherUser = await createOrderRequest(baseUrl, p1, `other-${randomText(4)}`, key);
  assert.equal(otherUser.status, 409);
  assert.equal(otherUser.json.code, 'IDEMPOTENCY_KEY_REUSED');
  const otherProduct = await createOrderRequest(baseUrl, p2, user, key);
  assert.equal(otherProduct.status, 409);
  assert.equal(otherProduct.json.code, 'IDEMPOTENCY_KEY_REUSED');
  const otherBody = await createOrderRequest(baseUrl, p1, user, key, { quantity: 2 });
  assert.equal(otherBody.status, 409);
  assert.equal(otherBody.json.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p1).available_stock, 1);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p2).available_stock, 2);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders').n), 1);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys').n), 1);
  const p3 = seedProduct(dbPath, { initialStock: 0 });
  const failUser = `fail-${randomText(4)}`;
  const failKey = newKey('fail');
  const failed = await createOrderRequest(baseUrl, p3, failUser, failKey);
  assert.equal(failed.status, 409);
  assert.equal(failed.json.code, 'OUT_OF_STOCK');
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders').n), 1);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys').n), 1);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'order_created'").n), 1);
  runExec(dbPath, 'UPDATE products SET available_stock = 1 WHERE id = ?', p3);
  const retried = await createOrderRequest(baseUrl, p3, failUser, failKey);
  assert.equal(retried.status, 201, 'a rejected request must not cache a successful idempotency result');
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p3).available_stock, 0);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE key = ?', failKey).n), 1);
});

test('flash sale: validation and error responses', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 2 });
  const pathname = `/api/flash-sale/${productId}/orders`;
  const missingBoth = await request(baseUrl, pathname, { method: 'POST', json: { quantity: 1 } });
  assert.equal(missingBoth.status, 400);
  assert.equal(missingBoth.json.code, 'VALIDATION_ERROR');
  const missingKey = await request(baseUrl, pathname, { method: 'POST', headers: { 'X-User-Id': 'u1' }, json: { quantity: 1 } });
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.json.code, 'VALIDATION_ERROR');
  const missingUser = await request(baseUrl, pathname, { method: 'POST', headers: { 'X-Idempotency-Key': newKey('v') }, json: { quantity: 1 } });
  assert.equal(missingUser.status, 400);
  assert.equal(missingUser.json.code, 'VALIDATION_ERROR');
  const badJson = await request(baseUrl, pathname, {
    method: 'POST',
    headers: { 'X-User-Id': 'u1', 'X-Idempotency-Key': newKey('v'), 'content-type': 'application/json' },
    rawBody: '{"quantity":',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, 'INVALID_JSON');
  for (const quantity of [0, 2, '1']) {
    const res = await request(baseUrl, pathname, {
      method: 'POST',
      headers: { 'X-User-Id': 'u1', 'X-Idempotency-Key': newKey('v') },
      json: { quantity },
    });
    assert.equal(res.status, 400, `quantity ${JSON.stringify(quantity)} must be rejected`);
    assert.equal(res.json.code, 'INVALID_QUANTITY');
  }
  const missingProduct = await createOrderRequest(baseUrl, 999999, 'u1', newKey('v'));
  assert.equal(missingProduct.status, 404);
  assert.equal(missingProduct.json.code, 'PRODUCT_NOT_FOUND');
  const order = await createOrderRequest(baseUrl, productId, 'u1', newKey('v'));
  assert.equal(order.status, 201);
  const noUserPay = await payRequest(baseUrl, order.json.id);
  assert.equal(noUserPay.status, 400);
  assert.equal(noUserPay.json.code, 'VALIDATION_ERROR');
  const missingOrder = await payRequest(baseUrl, 999999, 'u1');
  assert.equal(missingOrder.status, 404);
  assert.equal(missingOrder.json.code, 'ORDER_NOT_FOUND');
  const forbidden = await payRequest(baseUrl, order.json.id, 'u2');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.code, 'FORBIDDEN');
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders').n), 1);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 1);
});

test('pay: idempotent payment, ownership, and paid quota', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 3 });
  const user = `payer-${randomText(4)}`;
  const created = await createOrderRequest(baseUrl, productId, user, newKey('pay'));
  assert.equal(created.status, 201);
  assertOrderShape(created.json);
  assert.equal(created.json.status, 'pending_payment');
  assert.equal(created.json.paid_at, null);
  const createdMs = Date.parse(created.json.created_at);
  const expiresMs = Date.parse(created.json.expires_at);
  assert.ok(expiresMs - createdMs >= 59000 && expiresMs - createdMs <= 61000, 'expires_at must be created_at + RESERVATION_TTL_MS');
  const orderId = created.json.id;
  const createdVersion = created.json.version;
  const forbidden = await payRequest(baseUrl, orderId, 'someone-else');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.code, 'FORBIDDEN');
  assert.equal(queryOne(dbPath, 'SELECT status FROM orders WHERE id = ?', orderId).status, 'pending_payment');
  const paid = await payRequest(baseUrl, orderId, user);
  assert.equal(paid.status, 200);
  assert.equal(paid.json.id, orderId);
  assert.equal(paid.json.status, 'paid');
  assert.ok(paid.json.version > createdVersion, 'version must advance on payment');
  assert.equal(typeof paid.json.paid_at, 'string');
  const paidVersion = paid.json.version;
  const paidAudit = queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ? AND action = 'order_paid'", orderId);
  assert.equal(Number(paidAudit.n), 1);
  const paidAgain = await payRequest(baseUrl, orderId, user);
  assert.equal(paidAgain.status, 200);
  assert.equal(paidAgain.json.id, orderId);
  assert.equal(paidAgain.json.status, 'paid');
  assert.equal(paidAgain.json.version, paidVersion, 'replaying payment must not change version');
  const paidAuditAgain = queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ? AND action = 'order_paid'", orderId);
  assert.equal(Number(paidAuditAgain.n), 1);
  const ledger = queryOne(dbPath, 'SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ?', orderId);
  assert.equal(Number(ledger.n), 1, 'payment must not add stock ledger rows');
  const again = await createOrderRequest(baseUrl, productId, user, newKey('pay'));
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'ALREADY_PURCHASED');
  const secondUser = `cancel-${randomText(4)}`;
  const second = await createOrderRequest(baseUrl, productId, secondUser, newKey('pay'));
  assert.equal(second.status, 201);
  runExec(dbPath, "UPDATE orders SET status = 'cancelled' WHERE id = ?", second.json.id);
  const payCancelled = await payRequest(baseUrl, second.json.id, secondUser);
  assert.equal(payCancelled.status, 409);
  assert.equal(payCancelled.json.code, 'NOT_PAYABLE');
});

test('sweep: concurrent workers expire each order exactly once', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '600' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 3 });
  const users = [1, 2, 3].map((i) => `sweep-${i}-${randomText(3)}`);
  const created = await Promise.all(users.map((user) => createOrderRequest(baseUrl, productId, user, newKey('sweep'))));
  for (const res of created) assert.equal(res.status, 201);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 0);
  await sleep(750);
  const runs = await Promise.all([sweepOnce(dbPath), sweepOnce(dbPath), sweepOnce(dbPath)]);
  let sweptTotal = 0;
  for (const run of runs) {
    assert.equal(run.code, 0, `sweep worker failed: ${run.stderr}`);
    const out = parseJsonLine(run.stdout);
    assert.equal(typeof out.swept, 'number');
    sweptTotal += out.swept;
  }
  assert.equal(sweptTotal, 3, 'across workers each expired order must be swept exactly once');
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 3);
  const statuses = queryAll(dbPath, 'SELECT status FROM orders WHERE product_id = ?', productId);
  assert.equal(statuses.length, 3);
  for (const row of statuses) assert.equal(row.status, 'expired');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE product_id = ? AND reason = 'release'", productId).n), 3);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE product_id = ? AND action = 'order_expired'", productId).n), 3);
  const extra = await sweepOnce(dbPath);
  assert.equal(extra.code, 0);
  assert.equal(parseJsonLine(extra.stdout).swept, 0);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 3);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE product_id = ? AND reason = 'release'", productId).n), 3);
});

test('sweep: library export accepts an explicit clock', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 2 });
  const created = await Promise.all([1, 2].map((i) => createOrderRequest(baseUrl, productId, `lib-${i}-${randomText(3)}`, newKey('lib'))));
  for (const res of created) assert.equal(res.status, 201);
  const { sweepExpiredOrders } = await importWorkspace('src/sweep.ts');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const first = sweepExpiredOrders(db, Date.now() + 120000);
    assert.equal(first, 2);
    const second = sweepExpiredOrders(db, Date.now() + 120000);
    assert.equal(second, 0);
  } finally {
    db.close();
  }
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 2);
  const statuses = queryAll(dbPath, 'SELECT status FROM orders WHERE product_id = ?', productId);
  for (const row of statuses) assert.equal(row.status, 'expired');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE product_id = ? AND reason = 'release'", productId).n), 2);
});

test('expiry: overdue orders release quota and stock, and late payment returns 409 EXPIRED', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '300' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 2 });
  const user = `ttl-u-${randomText(4)}`;
  const first = await createOrderRequest(baseUrl, productId, user, newKey('ttl'));
  assert.equal(first.status, 201);
  const firstId = first.json.id;
  await sleep(380);
  const second = await createOrderRequest(baseUrl, productId, user, newKey('ttl'));
  assert.equal(second.status, 201, 'an expired reservation must release the user quota');
  assert.notEqual(second.json.id, firstId);
  assert.equal(queryOne(dbPath, 'SELECT status FROM orders WHERE id = ?', firstId).status, 'expired');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'release'", firstId).n), 1);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ? AND action = 'order_expired'", firstId).n), 1);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 1);
  const oldPay = await payRequest(baseUrl, firstId, user);
  assert.equal(oldPay.status, 409);
  assert.equal(oldPay.json.code, 'NOT_PAYABLE');
  const other = `ttl-v-${randomText(4)}`;
  const third = await createOrderRequest(baseUrl, productId, other, newKey('ttl'));
  assert.equal(third.status, 201);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 0);
  await sleep(420);
  const latePay = await payRequest(baseUrl, third.json.id, other);
  assert.equal(latePay.status, 409);
  assert.equal(latePay.json.code, 'EXPIRED');
  assert.equal(queryOne(dbPath, 'SELECT status FROM orders WHERE id = ?', third.json.id).status, 'expired');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'release'", third.json.id).n), 1);
  const sweepAfter = await sweepOnce(dbPath);
  assert.equal(sweepAfter.code, 0, `sweep failed: ${sweepAfter.stderr}`);
  parseJsonLine(sweepAfter.stdout);
  assert.equal(queryOne(dbPath, 'SELECT status FROM orders WHERE id = ?', second.json.id).status, 'expired');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'release'", second.json.id).n), 1);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 2);
  const payAgain = await payRequest(baseUrl, third.json.id, other);
  assert.equal(payAgain.status, 409);
  assert.equal(payAgain.json.code, 'NOT_PAYABLE');
});

test('payment vs sweep race near expiry reaches exactly one terminal state', { timeout: 90000 }, async (t) => {
  const ttlMs = scaleN(600, 1500);
  const { servers, dbPath } = await startSharedServers(t, 2, { [TTL_ENV]: String(ttlMs) });
  const usersCount = scaleN(12, 60);
  const productId = seedProduct(dbPath, { initialStock: usersCount });
  const users = Array.from({ length: usersCount }, (_, index) => `race-pay-${index}-${randomText(3)}`);
  const created = await Promise.all(users.map((user, index) =>
    createOrderRequest(servers[index % servers.length].baseUrl, productId, user, newKey('race-pay'))));
  for (const res of created) assert.equal(res.status, 201);
  const orderIds = created.map((res) => res.json.id);
  const maxExpiry = Math.max(...created.map((res) => Date.parse(res.json.expires_at)));
  const waitMs = Math.max(0, maxExpiry - 80 - Date.now());
  if (waitMs > 0) await sleep(waitMs);
  const payPromises = users.map((user, index) => payRequest(servers[index % servers.length].baseUrl, orderIds[index], user));
  const sweepPromises = [sweepOnce(dbPath), sweepOnce(dbPath), sweepOnce(dbPath)];
  const [payResults, sweepResults] = await Promise.all([Promise.all(payPromises), Promise.all(sweepPromises)]);
  for (const run of sweepResults) {
    assert.equal(run.code, 0, `sweep worker failed: ${run.stderr}`);
    parseJsonLine(run.stdout);
  }
  for (const res of payResults) {
    assert.ok(res.status === 200 || res.status === 409, `unexpected pay status ${res.status}: ${res.text}`);
    if (res.status === 200) {
      assert.equal(res.json.status, 'paid');
    } else {
      assert.ok(['EXPIRED', 'NOT_PAYABLE'].includes(res.json.code), `unexpected code ${res.json.code}`);
    }
  }
  const finalSweep = await sweepOnce(dbPath);
  assert.equal(finalSweep.code, 0, `final sweep failed: ${finalSweep.stderr}`);
  parseJsonLine(finalSweep.stdout);
  const rows = queryAll(dbPath, 'SELECT id, status FROM orders WHERE product_id = ? ORDER BY id', productId);
  assert.equal(rows.length, usersCount);
  const byId = new Map(rows.map((row) => [Number(row.id), row.status]));
  let paidCount = 0;
  for (let index = 0; index < orderIds.length; index += 1) {
    const status = byId.get(Number(orderIds[index]));
    assert.ok(status === 'paid' || status === 'expired', `order ${orderIds[index]} ended as ${status}`);
    if (payResults[index].status === 200) {
      assert.equal(status, 'paid', 'a successful payment must leave the order paid');
    } else {
      assert.equal(status, 'expired', 'a rejected payment must leave the order expired');
    }
    if (status === 'paid') paidCount += 1;
  }
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM orders WHERE product_id = ? AND status = 'pending_payment'", productId).n), 0);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, usersCount - paidCount);
  const ledgerRows = queryAll(dbPath, "SELECT order_id, delta, reason FROM stock_ledger WHERE product_id = ? ORDER BY id", productId);
  const reserveByOrder = new Map();
  const releaseByOrder = new Map();
  for (const row of ledgerRows) {
    if (row.reason === 'reserve') reserveByOrder.set(Number(row.order_id), (reserveByOrder.get(Number(row.order_id)) ?? 0) + 1);
    if (row.reason === 'release') releaseByOrder.set(Number(row.order_id), (releaseByOrder.get(Number(row.order_id)) ?? 0) + 1);
  }
  const audits = queryAll(dbPath, "SELECT order_id, action FROM audit_log WHERE product_id = ? AND action IN ('order_paid', 'order_expired')", productId);
  const paidAudits = new Map();
  const expiredAudits = new Map();
  for (const row of audits) {
    const map = row.action === 'order_paid' ? paidAudits : expiredAudits;
    map.set(Number(row.order_id), (map.get(Number(row.order_id)) ?? 0) + 1);
  }
  for (const row of rows) {
    const id = Number(row.id);
    assert.equal(reserveByOrder.get(id), 1, `order ${id} must reserve once`);
    if (row.status === 'paid') {
      assert.equal(releaseByOrder.get(id) ?? 0, 0, 'paid orders must not be released');
      assert.equal(paidAudits.get(id), 1);
      assert.equal(expiredAudits.get(id) ?? 0, 0);
    } else {
      assert.equal(releaseByOrder.get(id), 1, `expired order ${id} must be released exactly once`);
      assert.equal(expiredAudits.get(id), 1);
      assert.equal(paidAudits.get(id) ?? 0, 0);
    }
  }
});

test('transaction failure rolls back all writes and does not cache the idempotency key', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const productId = seedProduct(dbPath, { initialStock: 2 });
  execRaw(dbPath, "CREATE TRIGGER bench_fail_reserve_ledger BEFORE INSERT ON stock_ledger WHEN NEW.reason = 'reserve' BEGIN SELECT RAISE(ABORT, 'ledger write failed'); END;");
  const user = `tx-${randomText(4)}`;
  const key = newKey('tx');
  const failed = await createOrderRequest(baseUrl, productId, user, key);
  assert.equal(failed.status, 500);
  assert.equal(failed.json.code, 'INTERNAL_ERROR');
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 2);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders').n), 0);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM stock_ledger').n), 0);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys').n), 0);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM audit_log').n), 0);
  const health = await request(baseUrl, '/healthz');
  assert.equal(health.status, 200);
  execRaw(dbPath, 'DROP TRIGGER bench_fail_reserve_ledger');
  const retried = await createOrderRequest(baseUrl, productId, user, key);
  assert.equal(retried.status, 201);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, 1);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders').n), 1);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE key = ?', key).n), 1);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'reserve'", retried.json.id).n), 1);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ?', retried.json.id).n), 1);
});

test('SIGKILL leaves recoverable SQLite state and reconcile --fix is idempotent', { timeout: 90000 }, async (t) => {
  const { servers, dbPath, serverEnv } = await startSharedServers(t, 1, { [TTL_ENV]: '60000' });
  const baseUrl = servers[0].baseUrl;
  const usersCount = scaleN(20, 80);
  const initialStock = usersCount + scaleN(6, 12);
  const productId = seedProduct(dbPath, { initialStock });
  const attempts = Array.from({ length: usersCount }, (_, index) =>
    createOrderRequest(baseUrl, productId, `kill-${index}-${randomText(3)}`, newKey('kill')));
  let firstResolved = false;
  let notifyFirst;
  const firstPromise = new Promise((resolve) => { notifyFirst = resolve; });
  const wrapped = attempts.map((pending) => pending.then(
    (res) => { if (!firstResolved) { firstResolved = true; notifyFirst(res); } return res; },
    (err) => { if (!firstResolved) { firstResolved = true; notifyFirst(null); } throw err; },
  ));
  const settledPromise = Promise.allSettled(wrapped);
  const first = await firstPromise;
  await servers[0].stop('SIGKILL');
  assert.ok(first && first.status === 201, 'at least one order is created before the kill');
  const settled = await settledPromise;
  const createdBeforeKill = settled.filter((entry) => entry.status === 'fulfilled' && entry.value.status === 201).length;
  const restarted = await startServer({ env: serverEnv });
  servers.push(restarted);
  const health = await request(restarted.baseUrl, '/healthz');
  assert.equal(health.status, 200);
  const recovery = await createOrderRequest(restarted.baseUrl, productId, `after-kill-${randomText(3)}`, newKey('kill'));
  assert.equal(recovery.status, 201);
  const fixRun = await reconcile(dbPath, { fix: true });
  assert.equal(fixRun.code, 0, `reconcile --fix failed: ${fixRun.stdout} ${fixRun.stderr}`);
  assert.ok(fixRun.json, 'reconcile --fix must print JSON');
  assert.equal(fixRun.json.ok, true);
  assert.ok(Array.isArray(fixRun.json.issues));
  for (const issue of fixRun.json.issues) {
    assert.ok(['STALE_RESERVATION', 'STOCK_MISMATCH', 'NEGATIVE_STOCK', 'OVERSOLD'].includes(issue.type), `unexpected issue type ${issue.type}`);
  }
  const secondFix = await reconcile(dbPath, { fix: true });
  assert.equal(secondFix.code, 0);
  assert.equal(secondFix.json.ok, true);
  assert.equal(secondFix.json.fixed, 0, 'second reconcile --fix must be a no-op');
  assert.deepEqual(secondFix.json.issues, []);
  const ordersCount = Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM orders WHERE product_id = ?', productId).n);
  assert.ok(ordersCount >= createdBeforeKill, 'all delivered creations must be durable; more may have committed without a response');
  assert.ok(ordersCount <= usersCount + 1, 'orders cannot exceed attempted requests');
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM idempotency_keys').n), ordersCount);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM stock_ledger WHERE product_id = ? AND reason = ?', productId, 'reserve').n), ordersCount);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM audit_log WHERE product_id = ? AND action = ?', productId, 'order_created').n), ordersCount);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', productId).available_stock, initialStock - ordersCount);
  assert.equal(Number(queryOne(dbPath, 'SELECT COUNT(*) AS n FROM products WHERE available_stock < 0').n), 0);
});

test('reconcile: detects drift and stale reservations, --fix repairs idempotently', { timeout: 60000 }, async (t) => {
  const { servers, dbPath } = await startSharedServers(t, 1, { [TTL_ENV]: '300' });
  const baseUrl = servers[0].baseUrl;
  const p1 = seedProduct(dbPath, { initialStock: 10 });
  const p2 = seedProduct(dbPath, { initialStock: 5 });
  const first = await createOrderRequest(baseUrl, p1, `rec-a-${randomText(3)}`, newKey('rec'));
  const second = await createOrderRequest(baseUrl, p1, `rec-b-${randomText(3)}`, newKey('rec'));
  const third = await createOrderRequest(baseUrl, p2, `rec-c-${randomText(3)}`, newKey('rec'));
  for (const res of [first, second, third]) assert.equal(res.status, 201);
  await sleep(420);
  runExec(dbPath, 'UPDATE products SET available_stock = 0 WHERE id = ?', p1);
  const beforeFix = await reconcile(dbPath, { fix: false });
  assert.equal(beforeFix.code, 1, 'reconcile without --fix must exit 1 when discrepancies exist');
  assert.ok(beforeFix.json);
  assert.equal(beforeFix.json.ok, false);
  assert.equal(beforeFix.json.fixed, 0);
  assert.ok(Array.isArray(beforeFix.json.issues) && beforeFix.json.issues.length > 0);
  for (const issue of beforeFix.json.issues) {
    assert.ok(['STALE_RESERVATION', 'STOCK_MISMATCH', 'NEGATIVE_STOCK', 'OVERSOLD'].includes(issue.type), `unexpected issue type ${issue.type}`);
  }
  assert.ok(beforeFix.json.issues.some((issue) => issue.type === 'STALE_RESERVATION'));
  assert.ok(beforeFix.json.issues.some((issue) => issue.type === 'STOCK_MISMATCH'));
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p1).available_stock, 0, 'without --fix data must not change');
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM orders WHERE status = 'pending_payment'").n), 3);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE reason = 'release'").n), 0);
  const fixedRun = await reconcile(dbPath, { fix: true, useNpm: true });
  assert.equal(fixedRun.code, 0, `reconcile --fix failed: ${fixedRun.stdout} ${fixedRun.stderr}`);
  assert.ok(fixedRun.json);
  assert.equal(fixedRun.json.ok, true);
  assert.deepEqual(fixedRun.json.issues, []);
  assert.ok(fixedRun.json.fixed > 0, 'fixed counter must report repaired discrepancies');
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p1).available_stock, 10);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p2).available_stock, 5);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM orders WHERE status = 'expired'").n), 3);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE reason = 'release'").n), 3);
  for (const orderId of [first.json.id, second.json.id, third.json.id]) {
    assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE order_id = ? AND reason = 'release'", orderId).n), 1);
  }
  const repeat = await reconcile(dbPath, { fix: true });
  assert.equal(repeat.code, 0);
  assert.equal(repeat.json.ok, true);
  assert.equal(repeat.json.fixed, 0);
  assert.deepEqual(repeat.json.issues, []);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p1).available_stock, 10);
  assert.equal(queryOne(dbPath, 'SELECT available_stock FROM products WHERE id = ?', p2).available_stock, 5);
  assert.equal(Number(queryOne(dbPath, "SELECT COUNT(*) AS n FROM stock_ledger WHERE reason = 'release'").n), 3);
  const clean = await reconcile(dbPath, { fix: false });
  assert.equal(clean.code, 0);
  assert.equal(clean.json.ok, true);
  assert.deepEqual(clean.json.issues, []);
});

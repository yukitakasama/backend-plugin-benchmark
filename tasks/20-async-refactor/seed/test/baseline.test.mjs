import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { initDb, getDb } = await import('../src/db.ts');
const { runWithContext } = await import('../src/context.ts');
const service = await import('../src/order-service.ts');
const repository = await import('../src/repository.ts');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitHealthy(baseUrl, child, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited early (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.status === 200) return;
      lastError = new Error(`healthz returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(50);
  }
  throw new Error(`server did not become ready: ${lastError?.message ?? 'unknown'}`);
}

async function withServer(fn) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-task20-test-'));
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: path.join(dataDir, 'app.sqlite'),
      UPSTREAM_URL: 'http://127.0.0.1:9/unused',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitHealthy(baseUrl, child);
    return await fn(baseUrl);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.on('exit', resolve)),
        sleep(3000).then(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }),
      ]);
    }
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
}

function headers(tenantId, userId, requestId) {
  return {
    'x-tenant-id': tenantId,
    'x-user-id': userId,
    'x-request-id': requestId,
  };
}

async function jsonRequest(baseUrl, pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: {
      ...headers(options.tenantId || 't1', options.userId || 'u1', options.requestId || 'req-1'),
      ...(options.json !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function callbackValue(invoke) {
  return new Promise((resolve, reject) => {
    let called = 0;
    const timer = setTimeout(() => reject(new Error('callback was not called')), 2000);
    try {
      invoke((err, value) => {
        called += 1;
        if (called > 1) {
          clearTimeout(timer);
          reject(new Error('callback was called more than once'));
          return;
        }
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(value);
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

test('health and basic order lifecycle over HTTP', async () => {
  await withServer(async (baseUrl) => {
    const health = await jsonRequest(baseUrl, '/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { status: 'ok' });

    const created = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      tenantId: 't1',
      userId: 'u1',
      requestId: 'req-create',
      json: { customerEmail: 'Alice@Example.com', amountCents: 1250, currency: 'USD' },
    });
    assert.equal(created.status, 201, created.text);
    assert.ok(Number.isInteger(created.json.id));
    assert.equal(created.json.tenantId, 't1');
    assert.equal(created.json.userId, 'u1');
    assert.equal(created.json.customerEmail, 'alice@example.com');
    assert.equal(created.json.status, 'pending');
    assert.equal(created.json.amountCents, 1250);
    assert.equal(created.json.currency, 'USD');

    const fetched = await jsonRequest(baseUrl, `/api/orders/${created.json.id}`, {
      tenantId: 't1',
      userId: 'u1',
      requestId: 'req-get',
    });
    assert.equal(fetched.status, 200, fetched.text);
    assert.equal(fetched.json.id, created.json.id);
    assert.equal(fetched.json.customerEmail, 'alice@example.com');

    const paid = await jsonRequest(baseUrl, `/api/orders/${created.json.id}/pay`, {
      method: 'POST',
      tenantId: 't1',
      userId: 'u1',
      requestId: 'req-pay',
    });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.status, 'paid');

    const missing = await jsonRequest(baseUrl, '/api/orders/999999', {
      tenantId: 't1',
      userId: 'u1',
      requestId: 'req-missing',
    });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.json.code, 'ORDER_NOT_FOUND');

    const unknown = await jsonRequest(baseUrl, '/api/does-not-exist', {
      tenantId: 't1',
      userId: 'u1',
      requestId: 'req-unknown',
    });
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.code, 'NOT_FOUND');
  });
});

test('database schema matches the documented tables', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-task20-db-'));
  try {
    const db = initDb(path.join(dir, 'schema.sqlite'));
    const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map((row) => row.name);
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
    const auditColumns = db.prepare('PRAGMA table_info(audit_events)').all().map((row) => row.name);
    assert.deepEqual(auditColumns, [
      'id',
      'tenant_id',
      'user_id',
      'request_id',
      'action',
      'order_id',
      'created_at',
    ]);
    db.close();
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('public callback exports work sequentially', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-task20-cb-'));
  try {
    const db = initDb(path.join(dir, 'direct.sqlite'));
    const context = { requestId: 'direct-1', tenantId: 'tenant-a', userId: 'user-a' };
    await runWithContext(context, async () => {
      const created = await callbackValue((cb) =>
        service.createOrder(
          { customerEmail: 'bob@example.com', amountCents: 500, currency: 'usd' },
          cb,
        ),
      );
      assert.equal(created.tenantId, 'tenant-a');
      assert.equal(created.userId, 'user-a');
      assert.equal(created.currency, 'USD');

      const repoRow = await callbackValue((cb) => repository.findOrderById(db, created.id, cb));
      assert.equal(repoRow.id, created.id);
      assert.equal(repoRow.customer_email, 'bob@example.com');

      const loaded = await callbackValue((cb) => service.getOrder(created.id, cb));
      assert.equal(loaded.id, created.id);
      assert.equal(loaded.status, 'pending');

      const paid = await callbackValue((cb) => service.payOrder(created.id, cb));
      assert.equal(paid.status, 'paid');
    });
  } finally {
    try {
      getDb().close();
    } catch {
      // already closed
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('sequential audit rows record tenant, user and request id', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-task20-audit-'));
  try {
    const db = initDb(path.join(dir, 'audit.sqlite'));
    const context = { requestId: 'audit-1', tenantId: 'tenant-a', userId: 'user-a' };
    await runWithContext(context, async () => {
      const created = await callbackValue((cb) =>
        service.createOrder(
          { customerEmail: 'carol@example.com', amountCents: 900, currency: 'EUR' },
          cb,
        ),
      );
      await callbackValue((cb) => service.payOrder(created.id, cb));
      await sleep(20);
      const rows = db
        .prepare('SELECT tenant_id, user_id, request_id, action, order_id FROM audit_events WHERE order_id = ? ORDER BY id')
        .all(created.id);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].action, 'order.created');
      assert.equal(rows[1].action, 'order.paid');
      for (const row of rows) {
        assert.equal(row.tenant_id, 'tenant-a');
        assert.equal(row.user_id, 'user-a');
        assert.equal(row.request_id, 'audit-1');
      }
    });
  } finally {
    try {
      getDb().close();
    } catch {
      // already closed
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

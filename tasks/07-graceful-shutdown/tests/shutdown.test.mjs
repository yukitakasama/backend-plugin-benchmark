import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import {
  request,
  readSqlTrace,
  sleep,
  sqlTraceArgs,
  startServer,
  waitFor,
} from '../../../harness/lib/bench.mjs';

async function startShutdownServer(extraEnv = {}) {
  const trace = sqlTraceArgs(extraEnv);
  const server = await startServer({ nodeArgs: trace.nodeArgs, env: trace.env });
  return { server, trace };
}

function readCloseCount(tracePath) {
  return readSqlTrace(tracePath).filter((entry) => entry.kind === 'close').length;
}

function exitWithin(server, ms) {
  return Promise.race([server.exitPromise, sleep(ms).then(() => null)]);
}

function readEvents(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT id, type, created_at FROM events ORDER BY id').all();
  } finally {
    db.close();
  }
}

test('draining completes the in-flight request, returns 503 with Connection: close for new requests, closes idle keep-alive sockets, exits 0 and cleans up once', { timeout: 30000 }, async () => {
  const { server, trace } = await startShutdownServer({ SHUTDOWN_TIMEOUT_MS: '5000' });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    let idleSocket;
    await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.port, path: '/healthz', method: 'GET', agent,
      }, (res) => {
        res.resume();
        res.on('end', () => { idleSocket = req.socket; resolve(); });
      });
      req.on('error', reject);
      req.end();
    });
    assert.ok(idleSocket, 'failed to capture the keep-alive socket');
    let idleSocketClosed = idleSocket.destroyed;
    idleSocket.on('close', () => { idleSocketClosed = true; });
    await sleep(30);

    const slowPromise = request(server.baseUrl, '/api/slow?ms=1200');
    slowPromise.catch(() => {});
    await sleep(180);
    const signaledAt = Date.now();
    server.child.kill('SIGTERM');

    let observed;
    await waitFor(async () => {
      try {
        const res = await request(server.baseUrl, '/api/slow?ms=30');
        if (res.status === 503) {
          observed = res;
          return true;
        }
        return false;
      } catch {
        return false;
      }
    }, { timeoutMs: 1500, intervalMs: 25, message: 'server never returned 503 for requests during draining' });
    assert.deepEqual(observed.json, { code: 'SHUTTING_DOWN' });
    assert.equal(String(observed.headers.connection ?? '').toLowerCase(), 'close');

    await waitFor(() => idleSocketClosed || idleSocket.destroyed, {
      timeoutMs: 1500,
      message: 'idle keep-alive socket was not closed when draining started',
    });

    const slow = await slowPromise;
    assert.equal(slow.status, 200);
    assert.equal(slow.json.ok, true);

    const exit = await exitWithin(server, 5000);
    assert.ok(exit, 'server did not exit after draining');
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    const elapsed = Date.now() - signaledAt;
    assert.ok(elapsed >= 850, `shutdown exited too early (${elapsed}ms) while a slow request was in flight`);
    assert.ok(elapsed < 5000, `shutdown took too long (${elapsed}ms)`);
    assert.equal(readCloseCount(trace.tracePath), 1, 'cleanup callback (db.close()) must run exactly once');
    assert.equal(server.exited, true);
    const rows = readEvents(server.dbPath);
    assert.ok(rows.some((row) => row.type === 'slow'), 'in-flight slow request never completed its database write');
  } finally {
    agent.destroy();
    if (!server.exited) await server.stop('SIGKILL');
    await server.cleanupData();
  }
});

test('forces in-flight requests to end after SHUTDOWN_TIMEOUT_MS, still cleans up once and exits with code 1', { timeout: 30000 }, async () => {
  const { server, trace } = await startShutdownServer({ SHUTDOWN_TIMEOUT_MS: '300' });
  try {
    const slowPromise = request(server.baseUrl, '/api/slow?ms=3000');
    slowPromise.catch(() => {});
    await sleep(180);
    const signaledAt = Date.now();
    server.child.kill('SIGTERM');

    const exit = await exitWithin(server, 3000);
    assert.ok(exit, 'server did not exit after shutdown timeout');
    assert.equal(exit.code, 1);
    assert.equal(exit.signal, null);
    const elapsed = Date.now() - signaledAt;
    assert.ok(elapsed >= 230, `server exited before SHUTDOWN_TIMEOUT_MS elapsed (${elapsed}ms)`);
    assert.ok(elapsed < 2000, `forced shutdown took too long (${elapsed}ms)`);
    assert.equal(readCloseCount(trace.tracePath), 1, 'cleanup callback must still run exactly once on timeout');

    const outcome = await Promise.race([
      slowPromise.then(() => ({ ok: true }), () => ({ ok: false })),
      sleep(800).then(() => ({ ok: null })),
    ]);
    assert.equal(outcome.ok, false, 'in-flight request should be aborted when the shutdown timeout fires');
    const rows = readEvents(server.dbPath);
    assert.equal(rows.some((row) => row.type === 'slow'), false, 'timed-out slow request must not complete its business write');
  } finally {
    if (!server.exited) await server.stop('SIGKILL');
    await server.cleanupData();
  }
});

test('a second signal while draining exits immediately with code 1 and still cleans up exactly once', { timeout: 30000 }, async () => {
  const { server, trace } = await startShutdownServer({ SHUTDOWN_TIMEOUT_MS: '5000' });
  try {
    const slowPromise = request(server.baseUrl, '/api/slow?ms=3000');
    slowPromise.catch(() => {});
    await sleep(180);
    server.child.kill('SIGTERM');
    await sleep(120);
    assert.equal(server.exited, false, 'server must still be draining before the timeout or a second signal');

    const secondAt = Date.now();
    server.child.kill('SIGTERM');
    const exit = await exitWithin(server, 2000);
    assert.ok(exit, 'server did not exit after the second signal');
    assert.equal(exit.code, 1);
    assert.equal(exit.signal, null);
    const elapsed = Date.now() - secondAt;
    assert.ok(elapsed < 1000, `second signal should exit immediately, took ${elapsed}ms`);
    assert.equal(readCloseCount(trace.tracePath), 1, 'cleanup callback must still run exactly once on the second signal');

    const outcome = await Promise.race([
      slowPromise.then(() => ({ ok: true }), () => ({ ok: false })),
      sleep(800).then(() => ({ ok: null })),
    ]);
    assert.equal(outcome.ok, false, 'in-flight request should be aborted by the forced exit');
  } finally {
    if (!server.exited) await server.stop('SIGKILL');
    await server.cleanupData();
  }
});

test('SIGINT with no in-flight requests exits 0 promptly and runs cleanup exactly once', { timeout: 20000 }, async () => {
  const { server, trace } = await startShutdownServer({ SHUTDOWN_TIMEOUT_MS: '5000' });
  try {
    const started = Date.now();
    const exit = await server.stop('SIGINT', 3000);
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.ok(Date.now() - started < 1500, 'idle shutdown should not wait for the full timeout');
    assert.equal(readCloseCount(trace.tracePath), 1, 'cleanup callback must run exactly once');
  } finally {
    if (!server.exited) await server.stop('SIGKILL');
    await server.cleanupData();
  }
});

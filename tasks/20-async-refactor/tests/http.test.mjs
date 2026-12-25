import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  scaleN,
  waitFor,
} from '../../../harness/lib/bench.mjs';
import {
  withServer,
  request,
  ctxHeaders,
  serverLogs,
  waitForLogs,
  readRows,
  readOrderRow,
  readAuditRows,
  startMock,
  sleep,
  getTmpDir,
  removeDir,
} from './helpers.mjs';

function ownerRequestMeta(i, phase, orderId, tenantId, userId) {
  return {
    requestId: `get${phase}-owner-${i}`,
    tenantId,
    userId,
    orderId,
    phase,
  };
}

test('HTTP error mapping matrix keeps public codes, statuses and response shapes', { timeout: 40000 }, async () => {
  let mode = 'ok';
  const mock = await startMock((req, res) => {
    if (mode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"upstream failure"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  try {
    await withServer(
      { env: { UPSTREAM_URL: `${mock.url}/reserve`, UPSTREAM_TIMEOUT_MS: '10000' } },
      async (server) => {
        const validation = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-validation'),
          json: { customerEmail: 'not-an-email', amountCents: 0, currency: 'US' },
        });
        assert.equal(validation.status, 400, validation.text);
        assert.equal(validation.json.code, 'VALIDATION_ERROR');
        assert.equal(typeof validation.json.message, 'string');
        assert.ok(Array.isArray(validation.json.details) && validation.json.details.length > 0);
        assert.ok(
          validation.json.details.some(
            (item) => item && item.field === 'customerEmail' && typeof item.reason === 'string',
          ),
        );
        assert.equal(validation.headers['x-request-id'], 'err-validation');

        const notFound = await request(server.baseUrl, '/api/orders/999999999', {
          headers: ctxHeaders('err-tenant', 'err-user', 'err-notfound'),
        });
        assert.equal(notFound.status, 404, notFound.text);
        assert.equal(notFound.json.code, 'ORDER_NOT_FOUND');
        assert.equal(notFound.headers['x-request-id'], 'err-notfound');

        const created = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-create'),
          json: { customerEmail: 'err@example.com', amountCents: 500, currency: 'USD' },
        });
        assert.equal(created.status, 201, created.text);
        const orderId = created.json.id;

        const firstPay = await request(server.baseUrl, `/api/orders/${orderId}/pay`, {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-pay-1'),
        });
        assert.equal(firstPay.status, 200, firstPay.text);
        assert.equal(firstPay.json.status, 'paid');

        const secondPay = await request(server.baseUrl, `/api/orders/${orderId}/pay`, {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-pay-2'),
        });
        assert.equal(secondPay.status, 409, secondPay.text);
        assert.equal(secondPay.json.code, 'ORDER_ALREADY_PAID');
        assert.equal(secondPay.headers['x-request-id'], 'err-pay-2');

        const pending = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-create-2'),
          json: { customerEmail: 'err2@example.com', amountCents: 700, currency: 'USD' },
        });
        assert.equal(pending.status, 201, pending.text);
        const upstreamHitsBefore = mock.requests.length;
        const notPayable = await request(server.baseUrl, `/api/orders/${pending.json.id}/fulfill`, {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-not-payable'),
        });
        assert.equal(notPayable.status, 409, notPayable.text);
        assert.equal(notPayable.json.code, 'ORDER_NOT_PAYABLE');
        assert.equal(mock.requests.length, upstreamHitsBefore, 'non-paid order must not call upstream');

        mode = 'fail';
        const upstream = await request(server.baseUrl, `/api/orders/${orderId}/fulfill`, {
          method: 'POST',
          headers: ctxHeaders('err-tenant', 'err-user', 'err-upstream'),
        });
        assert.equal(upstream.status, 502, upstream.text);
        assert.equal(upstream.json.code, 'UPSTREAM_ERROR');
        assert.deepEqual(Object.keys(upstream.json).sort(), ['code', 'message']);
        assert.equal(upstream.headers['x-request-id'], 'err-upstream');
        assert.equal(readOrderRow(server.dbPath, orderId).status, 'paid');
        assert.equal(
          readAuditRows(server.dbPath, 'order.fulfilled').filter((row) => row.order_id === orderId).length,
          0,
        );

        const boom = await request(server.baseUrl, '/api/_boom', {
          headers: ctxHeaders('err-tenant', 'err-user', 'err-boom'),
        });
        assert.equal(boom.status, 500, boom.text);
        assert.deepEqual(Object.keys(boom.json).sort(), ['code', 'message']);
        assert.equal(boom.json.code, 'INTERNAL_ERROR');
        assert.equal(boom.json.message, 'Internal server error');
        assert.ok(!boom.text.toLowerCase().includes('boom'), 'internal error message must not leak');
        assert.ok(!boom.text.includes('stack'), 'stack must not leak');
        assert.equal(boom.headers['x-request-id'], 'err-boom');

        const unknown = await request(server.baseUrl, '/api/does-not-exist', {
          headers: ctxHeaders('err-tenant', 'err-user', 'err-unknown'),
        });
        assert.equal(unknown.status, 404, unknown.text);
        assert.deepEqual(unknown.json, { code: 'NOT_FOUND', message: 'Not found' });
        assert.equal(unknown.headers['x-request-id'], 'err-unknown');

        const health = await request(server.baseUrl, '/healthz');
        assert.equal(health.status, 200);
      },
    );
  } finally {
    await mock.close();
  }
});

test('client disconnect aborts the downstream request and stops later fulfillment side effects', { timeout: 40000 }, async () => {
  let mode = 'ok';
  let hangRes = null;
  let hangClosedAt = 0;
  const mock = await startMock((req, res) => {
    if (mode === 'hang') {
      hangRes = res;
      res.on('close', () => {
        hangClosedAt = performance.now();
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  try {
    await withServer(
      { env: { UPSTREAM_URL: `${mock.url}/reserve`, UPSTREAM_TIMEOUT_MS: '10000' } },
      async (server) => {
        const created = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-create'),
          json: { customerEmail: 'cancel@example.com', amountCents: 1200, currency: 'USD' },
        });
        assert.equal(created.status, 201, created.text);
        const id = created.json.id;
        const paid = await request(server.baseUrl, `/api/orders/${id}/pay`, {
          method: 'POST',
          headers: ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-pay'),
        });
        assert.equal(paid.status, 200, paid.text);

        const normal = await request(server.baseUrl, `/api/orders/${id}/fulfill`, {
          method: 'POST',
          headers: ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-normal'),
        });
        assert.equal(normal.status, 200, normal.text);
        assert.equal(normal.json.status, 'fulfilled');
        assert.ok(
          readAuditRows(server.dbPath, 'order.fulfilled').some(
            (row) => row.order_id === id && row.tenant_id === 'cancel-tenant',
          ),
        );

        const second = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-create-2'),
          json: { customerEmail: 'cancel2@example.com', amountCents: 1300, currency: 'USD' },
        });
        assert.equal(second.status, 201, second.text);
        const id2 = second.json.id;
        const paid2 = await request(server.baseUrl, `/api/orders/${id2}/pay`, {
          method: 'POST',
          headers: ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-pay-2'),
        });
        assert.equal(paid2.status, 200, paid2.text);

        mode = 'hang';
        const clientReq = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            path: `/api/orders/${id2}/fulfill`,
            method: 'POST',
            headers: {
              ...ctxHeaders('cancel-tenant', 'cancel-user', 'cancel-hang'),
              'content-type': 'application/json',
            },
          },
          (res) => {
            res.resume();
          },
        );
        clientReq.on('error', () => {});
        clientReq.end();

        await waitFor(() => hangRes, { timeoutMs: 3000, message: 'downstream request was not started' });
        const abortedAt = performance.now();
        clientReq.destroy();
        await waitFor(() => hangClosedAt, {
          timeoutMs: 1200,
          message: 'downstream was not cancelled after the HTTP client disconnected',
        });
        assert.ok(
          hangClosedAt - abortedAt <= 900,
          `downstream cancellation took ${
            hangClosedAt - abortedAt
          }ms; expected within ~500ms`,
        );

        await sleep(300);
        assert.equal(readOrderRow(server.dbPath, id2).status, 'paid');
        assert.equal(
          readAuditRows(server.dbPath, 'order.fulfilled').filter((row) => row.order_id === id2).length,
          0,
        );

        const health = await request(server.baseUrl, '/healthz');
        assert.equal(health.status, 200);
      },
    );
  } finally {
    await mock.close();
  }
});

test('concurrent multi-tenant and multi-user requests never leak orders, cache entries, logs or audit rows', { timeout: 50000 }, async () => {
  const count = scaleN(12, 30);
  await withServer(
    { env: { CACHE_TTL_MS: '4000' } },
    async (server) => {
      const owners = [];
      for (let i = 0; i < count; i += 1) {
        owners.push({
          i,
          tenantId: `owner-tenant-${i}`,
          userId: `owner-user-${i}`,
          orderId: 0,
          createReq: `create-owner-${i}`,
        });
      }
      for (const owner of owners) {
        const created = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders(owner.tenantId, owner.userId, owner.createReq),
          json: {
            customerEmail: `owner-${owner.i}@example.com`,
            amountCents: 1000 + owner.i,
            currency: 'USD',
          },
        });
        assert.equal(created.status, 201, created.text);
        assert.equal(created.json.tenantId, owner.tenantId);
        assert.equal(created.json.userId, owner.userId);
        owner.orderId = created.json.id;
      }

      const metaByReqId = new Map();
      for (const owner of owners) {
        metaByReqId.set(owner.createReq, {
          tenantId: owner.tenantId,
          userId: owner.userId,
          orderId: owner.orderId,
          phase: 'create',
        });
      }

      // Phase 1: owner cache misses and cross-tenant/cross-user probes.
      const phase1 = [];
      for (const owner of owners) {
        const ownerMeta = ownerRequestMeta(owner.i, 1, owner.orderId, owner.tenantId, owner.userId);
        metaByReqId.set(ownerMeta.requestId, ownerMeta);
        phase1.push({
          kind: 'owner',
          owner,
          meta: ownerMeta,
          promise: request(server.baseUrl, `/api/orders/${owner.orderId}`, {
            headers: ctxHeaders(owner.tenantId, owner.userId, ownerMeta.requestId),
          }),
        });

        const intruderMeta = {
          requestId: `get1-intruder-${owner.i}`,
          tenantId: `intruder-tenant-${owner.i}`,
          userId: `intruder-user-${owner.i}`,
          orderId: owner.orderId,
          phase: 1,
        };
        metaByReqId.set(intruderMeta.requestId, intruderMeta);
        phase1.push({
          kind: 'intruder',
          owner,
          meta: intruderMeta,
          promise: request(server.baseUrl, `/api/orders/${owner.orderId}`, {
            headers: ctxHeaders(intruderMeta.tenantId, intruderMeta.userId, intruderMeta.requestId),
          }),
        });
      }
      const phase1Responses = await Promise.all(phase1.map((item) => item.promise));
      for (let i = 0; i < phase1.length; i += 1) {
        const item = phase1[i];
        const res = phase1Responses[i];
        assert.equal(res.headers['x-request-id'], item.meta.requestId);
        if (item.kind === 'owner') {
          assert.equal(res.status, 200, `owner read failed: ${res.text}`);
          assert.equal(res.json.id, item.owner.orderId);
          assert.equal(res.json.tenantId, item.owner.tenantId);
          assert.equal(res.json.userId, item.owner.userId);
          assert.equal(res.json.customerEmail, `owner-${item.owner.i}@example.com`);
        } else {
          assert.equal(res.status, 404, `cross-tenant read leaked data: ${res.text}`);
          assert.equal(res.json.code, 'ORDER_NOT_FOUND');
          assert.ok(!res.text.includes(`owner-${item.owner.i}@example.com`), 'intruder response must not include order data');
        }
      }

      // Wait for all cache refresh timer logs (context correctness is asserted below).
      await waitForLogs(server, (logs) => logs.filter((line) => line.msg === 'cache.refresh').length >= count, {
        timeoutMs: 5000,
        message: 'cache.refresh logs were not emitted for all misses',
      });

      // Phase 2: the same owners read again and should hit the per-tenant cache.
      const phase2 = [];
      for (const owner of owners) {
        const meta = ownerRequestMeta(owner.i, 2, owner.orderId, owner.tenantId, owner.userId);
        metaByReqId.set(meta.requestId, meta);
        phase2.push({
          owner,
          meta,
          promise: request(server.baseUrl, `/api/orders/${owner.orderId}`, {
            headers: ctxHeaders(owner.tenantId, owner.userId, meta.requestId),
          }),
        });
      }
      const phase2Responses = await Promise.all(phase2.map((item) => item.promise));
      for (let i = 0; i < phase2.length; i += 1) {
        const res = phase2Responses[i];
        assert.equal(res.status, 200, `cached owner read failed: ${res.text}`);
        assert.equal(res.json.id, phase2[i].owner.orderId);
        assert.equal(res.json.tenantId, phase2[i].owner.tenantId);
        assert.equal(res.json.userId, phase2[i].owner.userId);
        assert.equal(res.headers['x-request-id'], phase2[i].meta.requestId);
      }

      await waitForLogs(server, (logs) => logs.filter((line) => line.msg === 'cache.lookup').length >= count * 3, {
        timeoutMs: 5000,
        message: 'cache.lookup logs were not emitted',
      });
      await waitFor(
        () => readAuditRows(server.dbPath, 'order.viewed').length >= count * 2,
        { timeoutMs: 5000, message: 'order.viewed audit rows were not written' },
      );
      await sleep(150);

      const logs = serverLogs(server);
      for (const line of logs) {
        if (typeof line.requestId === 'string' && metaByReqId.has(line.requestId)) {
          const meta = metaByReqId.get(line.requestId);
          assert.equal(
            line.tenantId,
            meta.tenantId,
            `log ${line.msg} for ${line.requestId} leaked tenant ${line.tenantId}`,
          );
          assert.equal(
            line.userId,
            meta.userId,
            `log ${line.msg} for ${line.requestId} leaked user ${line.userId}`,
          );
        }
      }

      for (const item of phase1.filter((entry) => entry.kind === 'owner')) {
        const reqId = item.meta.requestId;
        const own = logs.filter((line) => line.requestId === reqId);
        assert.ok(
          own.some((line) => line.msg === 'http.request' && line.status === 200),
          `missing 200 http.request log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'service.order.get' && line.orderId === item.owner.orderId),
          `missing service.order.get log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'cache.lookup' && line.hit === false),
          `missing cache miss log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'cache.refresh' && line.orderId === item.owner.orderId),
          `missing cache.refresh timer log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'db.query' && line.operation === 'select'),
          `missing db.query log for ${reqId}`,
        );
      }
      for (const item of phase2) {
        const reqId = item.meta.requestId;
        const own = logs.filter((line) => line.requestId === reqId);
        assert.ok(
          own.some((line) => line.msg === 'http.request' && line.status === 200),
          `missing 200 http.request log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'cache.lookup' && line.hit === true),
          `missing cache hit log for ${reqId}`,
        );
        assert.ok(
          own.some((line) => line.msg === 'service.order.get' && line.orderId === item.owner.orderId),
          `missing service.order.get log for ${reqId}`,
        );
      }
      for (const item of phase1.filter((entry) => entry.kind === 'intruder')) {
        const reqId = item.meta.requestId;
        const own = logs.filter((line) => line.requestId === reqId);
        assert.ok(
          own.some((line) => line.msg === 'http.request' && line.status === 404),
          `missing 404 http.request log for ${reqId}`,
        );
      }

      const viewed = readAuditRows(server.dbPath, 'order.viewed');
      assert.equal(viewed.length, count * 2, 'only successful owner reads should write order.viewed audit rows');
      for (const row of viewed) {
        const meta = metaByReqId.get(row.request_id);
        assert.ok(meta, `audit row has unknown request_id: ${row.request_id}`);
        assert.equal(row.tenant_id, meta.tenantId, 'audit tenant mismatch');
        assert.equal(row.user_id, meta.userId, 'audit user mismatch');
        assert.equal(row.order_id, meta.orderId, 'audit order mismatch');
      }
    },
  );
});

test('GET /api/context returns each concurrent request its own context', { timeout: 40000 }, async () => {
  const count = scaleN(20, 60);
  await withServer({}, async (server) => {
    const requests = Array.from({ length: count }, (_, i) => ({
      requestId: `ctx-req-${i}`,
      tenantId: `ctx-tenant-${i}`,
      userId: `ctx-user-${i}`,
    }));
    const responses = await Promise.all(
      requests.map((meta) =>
        request(server.baseUrl, '/api/context', {
          headers: ctxHeaders(meta.tenantId, meta.userId, meta.requestId),
        }),
      ),
    );
    for (let i = 0; i < count; i += 1) {
      const meta = requests[i];
      const res = responses[i];
      assert.equal(res.status, 200, res.text);
      assert.equal(res.headers['x-request-id'], meta.requestId);
      assert.deepEqual(res.json, {
        requestId: meta.requestId,
        tenantId: meta.tenantId,
        userId: meta.userId,
        route: '/api/context',
      });
    }
    const logs = await waitForLogs(
      server,
      (lines) => lines.filter((line) => line.msg === 'context.echo').length >= count,
      { timeoutMs: 5000, message: 'context.echo logs were not emitted for all requests' },
    );
    for (const meta of requests) {
      const echo = logs.filter((line) => line.msg === 'context.echo' && line.requestId === meta.requestId);
      assert.ok(echo.length >= 1, `missing context.echo log for ${meta.requestId}`);
      assert.equal(echo[0].tenantId, meta.tenantId);
      assert.equal(echo[0].userId, meta.userId);
      const access = logs.filter(
        (line) => line.msg === 'http.request' && line.requestId === meta.requestId && line.route === '/api/context',
      );
      assert.ok(access.length >= 1, `missing http.request log for ${meta.requestId}`);
      assert.equal(access[0].tenantId, meta.tenantId);
      assert.equal(access[0].userId, meta.userId);
    }
  });
});

test('event listener timers and post-pay timer callbacks inherit the request context', { timeout: 30000 }, async () => {
  await withServer({}, async (server) => {
    const ctx = { tenantId: 'timer-tenant', userId: 'timer-user', requestId: 'timer-pay-1' };
    const created = await request(server.baseUrl, '/api/orders', {
      method: 'POST',
      headers: ctxHeaders(ctx.tenantId, ctx.userId, 'timer-create-1'),
      json: { customerEmail: 'timer@example.com', amountCents: 300, currency: 'USD' },
    });
    assert.equal(created.status, 201, created.text);
    const orderId = created.json.id;
    const paid = await request(server.baseUrl, `/api/orders/${orderId}/pay`, {
      method: 'POST',
      headers: ctxHeaders(ctx.tenantId, ctx.userId, ctx.requestId),
    });
    assert.equal(paid.status, 200, paid.text);
    assert.equal(paid.json.status, 'paid');

    const logs = await waitForLogs(
      server,
      (lines) =>
        lines.some(
          (line) =>
            line.msg === 'event.listener' &&
            line.type === 'order.paid' &&
            line.orderId === orderId &&
            line.requestId === ctx.requestId,
        ) &&
        lines.some(
          (line) =>
            line.msg === 'timer.callback' &&
            line.action === 'order.paid' &&
            line.orderId === orderId &&
            line.requestId === ctx.requestId,
        ),
      { timeoutMs: 6000, message: 'event.listener/timer.callback logs with request context were not emitted' },
    );
    for (const msg of ['event.listener', 'timer.callback']) {
      const matching = logs.filter(
        (line) =>
          line.msg === msg &&
          line.orderId === orderId &&
          ((msg === 'event.listener' && line.type === 'order.paid') ||
            (msg === 'timer.callback' && line.action === 'order.paid')),
      );
      assert.ok(matching.length >= 1, `missing ${msg} log`);
      const line = matching[0];
      assert.equal(line.requestId, ctx.requestId, `${msg} lost requestId`);
      assert.equal(line.tenantId, ctx.tenantId, `${msg} lost tenantId`);
      assert.equal(line.userId, ctx.userId, `${msg} lost userId`);
    }

    const paidAudit = readAuditRows(server.dbPath, 'order.paid').filter((row) => row.order_id === orderId);
    assert.equal(paidAudit.length, 1);
    assert.equal(paidAudit[0].tenant_id, ctx.tenantId);
    assert.equal(paidAudit[0].user_id, ctx.userId);
    assert.equal(paidAudit[0].request_id, ctx.requestId);
  });
});

test('server error paths and callback failures do not trigger unhandled rejections', { timeout: 30000 }, async () => {
  const mock = await startMock((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const dir = await getTmpDir('bench20-unhandled-server-');
  try {
    const guardUrl = new URL('./helpers/unhandled-guard.mjs', import.meta.url).href;
    const guardLog = path.join(dir, 'unhandled.log');
    await withServer(
      {
        nodeArgs: ['--import', guardUrl],
        env: {
          UPSTREAM_URL: `${mock.url}/reserve`,
          UPSTREAM_TIMEOUT_MS: '1000',
          BENCH_UNHANDLED_LOG: guardLog,
        },
      },
      async (server) => {
        const invalid = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-invalid'),
          json: { customerEmail: 'bad', amountCents: 0, currency: 'US' },
        });
        assert.equal(invalid.status, 400, invalid.text);

        const missing = await request(server.baseUrl, '/api/orders/999999999', {
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-missing'),
        });
        assert.equal(missing.status, 404, missing.text);

        const created = await request(server.baseUrl, '/api/orders', {
          method: 'POST',
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-create'),
          json: { customerEmail: 'unhandled@example.com', amountCents: 400, currency: 'USD' },
        });
        assert.equal(created.status, 201, created.text);
        const orderId = created.json.id;

        const paid = await request(server.baseUrl, `/api/orders/${orderId}/pay`, {
          method: 'POST',
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-pay'),
        });
        assert.equal(paid.status, 200, paid.text);

        const conflict = await request(server.baseUrl, `/api/orders/${orderId}/pay`, {
          method: 'POST',
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-pay-2'),
        });
        assert.equal(conflict.status, 409, conflict.text);

        const upstream = await request(server.baseUrl, `/api/orders/${orderId}/fulfill`, {
          method: 'POST',
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-upstream'),
        });
        assert.equal(upstream.status, 502, upstream.text);

        const boom = await request(server.baseUrl, '/api/_boom', {
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-boom'),
        });
        assert.equal(boom.status, 500, boom.text);

        const unknown = await request(server.baseUrl, '/api/nope', {
          headers: ctxHeaders('unhandled-tenant', 'unhandled-user', 'uh-unknown'),
        });
        assert.equal(unknown.status, 404, unknown.text);

        await sleep(300);
        assert.equal(server.exited, false, `server exited unexpectedly: ${server.stderr}`);
        const health = await request(server.baseUrl, '/healthz');
        assert.equal(health.status, 200);
      },
    );
    const guardText = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').trim() : '';
    assert.equal(guardText, '', `unhandled errors were reported:\n${guardText}`);
  } finally {
    await mock.close();
    await removeDir(dir);
  }
});

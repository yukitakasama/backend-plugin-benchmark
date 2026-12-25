import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  startServer,
  request,
  waitFor,
  scaleN,
  sleep,
  getFreePort,
} from '../../../harness/lib/bench.mjs';

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

function randomTraceId() {
  return crypto.randomBytes(16).toString('hex');
}

function randomSpanId() {
  return crypto.randomBytes(8).toString('hex');
}

function parseLogs(server) {
  const text = `${server.stdout}\n${server.stderr}`;
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.msg === 'string') lines.push(parsed);
    } catch {
      /* ignore non-JSON */
    }
  }
  return lines;
}

async function waitLog(server, predicate, message) {
  return await waitFor(() => parseLogs(server).find(predicate), {
    timeoutMs: 8000,
    intervalMs: 25,
    message: message || 'expected log line not found',
  });
}

function parseMetrics(text) {
  const samples = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\S+)(?:\s+\d+)?$/.exec(line);
    if (!match) continue;
    const labels = {};
    if (match[2]) {
      const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
      let lm;
      while ((lm = re.exec(match[2])) !== null) {
        labels[lm[1]] = lm[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    const value = Number(match[3]);
    if (Number.isFinite(value)) samples.push({ name: match[1], labels, value });
  }
  return samples;
}

function matches(labels, expected) {
  return Object.entries(expected).every(([key, value]) => labels[key] === String(value));
}

function sumSamples(samples, name, expected = {}) {
  return samples
    .filter((s) => s.name === name && matches(s.labels, expected))
    .reduce((acc, s) => acc + s.value, 0);
}

function assertHistogram(samples, base, expected, labelName) {
  const buckets = samples.filter(
    (s) => s.name === `${base}_bucket` && matches(s.labels, expected),
  );
  assert.ok(buckets.length >= 2, `missing ${base}_bucket for ${JSON.stringify(expected)}`);
  const inf = buckets.find((s) => s.labels.le === '+Inf');
  assert.ok(inf, `missing +Inf bucket for ${base}`);
  const sorted = buckets
    .filter((s) => s.labels.le !== '+Inf')
    .sort((a, b) => Number(a.labels.le) - Number(b.labels.le));
  let previous = 0;
  for (const bucket of sorted) {
    assert.ok(Number.isFinite(Number(bucket.labels.le)), 'bucket le must be numeric');
    assert.ok(bucket.value >= previous, `bucket counts must be cumulative for ${base}`);
    previous = bucket.value;
  }
  assert.ok(inf.value >= previous, '+Inf bucket must be >= last bucket');
  const sum = samples.find((s) => s.name === `${base}_sum` && matches(s.labels, expected));
  const count = samples.find((s) => s.name === `${base}_count` && matches(s.labels, expected));
  assert.ok(sum, `missing ${base}_sum`);
  assert.ok(count, `missing ${base}_count`);
  assert.ok(sum.value >= 0, `invalid sum for ${base}`);
  assert.equal(inf.value, count.value, `+Inf bucket must equal _count for ${base}`);
  return { count: count.value, sum: sum.value, labelName };
}

test('inbound traceparent: valid, missing and invalid headers produce X-Trace-Id and trace context in logs', async () => {
  const server = await startServer();
  try {
    const traceId = 'a1'.repeat(16);
    const parentSpanId = 'b2'.repeat(8);
    const res = await request(server.baseUrl, '/api/orders', {
      headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers['x-trace-id'], traceId);
    const access = await waitLog(
      server,
      (line) => line.msg === 'http.request' && line.traceId === traceId,
      'access log with inbound traceId not found',
    );
    assert.match(access.spanId, HEX16);
    assert.ok(access.ts, 'log ts must be present');
    assert.ok(access.level, 'log level must be present');
    assert.equal(access.route, '/api/orders');
    assert.equal(access.method, 'GET');
    assert.equal(Number(access.status), 200);

    const missing = await request(server.baseUrl, '/api/orders');
    assert.equal(missing.status, 200, missing.text);
    const generated = missing.headers['x-trace-id'];
    assert.match(generated, HEX32);
    assert.notEqual(generated, '0'.repeat(32));
    const missingLog = await waitLog(
      server,
      (line) => line.msg === 'http.request' && line.traceId === generated,
      'access log with generated traceId not found',
    );
    assert.match(missingLog.spanId, HEX16);

    const invalid = await request(server.baseUrl, '/api/orders', {
      headers: { traceparent: '00-not-a-valid-traceparent' },
    });
    assert.equal(invalid.status, 200, invalid.text);
    const invalidTrace = invalid.headers['x-trace-id'];
    assert.match(invalidTrace, HEX32);
    await waitLog(
      server,
      (line) => line.msg === 'http.request' && line.traceId === invalidTrace,
      'access log for invalid traceparent request not found',
    );

    const invalidHex = await request(server.baseUrl, '/api/orders', {
      headers: { traceparent: `00-${'z'.repeat(32)}-${parentSpanId}-01` },
    });
    assert.equal(invalidHex.status, 200, invalidHex.text);
    assert.match(invalidHex.headers['x-trace-id'], HEX32);
    assert.notEqual(invalidHex.headers['x-trace-id'], 'z'.repeat(32));
  } finally {
    await server.stop();
    await server.cleanupData();
  }
});

test('outbound requests carry traceparent with same traceId and a new spanId; metrics and logs stay low-cardinality', async () => {
  const captured = [];
  const upstream = http.createServer((req, res) => {
    captured.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ rate: 1 }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}/quote?token=UPSTREAM-SECRET-999`;
  const server = await startServer({ env: { UPSTREAM_URL: upstreamUrl } });
  try {
    const traceId = 'c3'.repeat(16);
    const parentSpanId = 'd4'.repeat(8);
    const res = await request(server.baseUrl, '/api/upstream', {
      headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers['x-trace-id'], traceId);
    await waitFor(() => captured.length >= 1, { timeoutMs: 5000, message: 'upstream mock received no request' });
    const outbound = captured[0].headers.traceparent;
    assert.match(outbound, /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/, `invalid outbound traceparent: ${outbound}`);
    const [version, outTrace, outSpan, flags] = outbound.split('-');
    assert.equal(version, '00');
    assert.equal(outTrace, traceId);
    assert.match(outSpan, HEX16);
    assert.notEqual(outSpan, parentSpanId);
    assert.match(flags, /^[0-9a-f]{2}$/);

    const clientLog = await waitLog(
      server,
      (line) => line.msg === 'http.client' && line.traceId === traceId,
      'http.client log missing traceId',
    );
    assert.match(clientLog.spanId, HEX16);

    const metrics = await request(server.baseUrl, '/metrics', {
      headers: { traceparent: `00-${'e5'.repeat(16)}-${'f6'.repeat(8)}-00` },
    });
    assert.equal(metrics.status, 200, metrics.text);
    assert.match(metrics.headers['content-type'] || '', /text\/plain/);
    assert.equal(metrics.headers['x-trace-id'], 'e5'.repeat(16));
    assert.ok(!metrics.text.includes('UPSTREAM-SECRET-999'), 'metrics must not leak upstream query secret');
    assert.ok(!metrics.text.includes('/quote'), 'metrics must not include raw URL path');
    const samples = parseMetrics(metrics.text);
    const host = `127.0.0.1:${upstreamPort}`;
    const clientCount = sumSamples(samples, 'http_client_requests_total', {
      method: 'GET',
      host,
      status: '200',
    });
    assert.ok(clientCount >= 1, 'http_client_requests_total not recorded');
    assertHistogram(samples, 'http_client_request_duration_seconds', { method: 'GET', host, status: '200' });
    assert.ok(!`${server.stdout}\n${server.stderr}`.includes('UPSTREAM-SECRET-999'), 'logs must not contain upstream query secret');
  } finally {
    await server.stop();
    await server.cleanupData();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('metrics exposition has correct counters, cumulative histogram buckets, template routes and no high-cardinality or secret values', async () => {
  const server = await startServer();
  try {
    const createdA = await request(server.baseUrl, '/api/orders', {
      method: 'POST',
      json: { amountCents: 1000, currency: 'USD' },
    });
    const createdB = await request(server.baseUrl, '/api/orders', {
      method: 'POST',
      json: { amountCents: 2500, currency: 'EUR' },
    });
    assert.equal(createdA.status, 201, createdA.text);
    assert.equal(createdB.status, 201, createdB.text);
    const orderId = createdA.json.id;

    const traceId = '9a'.repeat(16);
    for (let i = 0; i < 3; i += 1) {
      const res = await request(server.baseUrl, `/api/orders/${orderId}`);
      assert.equal(res.status, 200, res.text);
    }
    const withQuery = await request(
      server.baseUrl,
      `/api/orders/${orderId}?token=querysecret&userId=user-xyz`,
      { headers: { traceparent: `00-${traceId}-${'8b'.repeat(8)}-01` } },
    );
    assert.equal(withQuery.status, 200, withQuery.text);
    const missing = await request(server.baseUrl, '/api/unknown/xyz?query=SECRETPATH');
    assert.equal(missing.status, 404, missing.text);

    const metrics = await request(server.baseUrl, '/metrics');
    assert.equal(metrics.status, 200, metrics.text);
    assert.match(metrics.headers['content-type'] || '', /text\/plain/);
    assert.ok(metrics.text.trim().length > 0, 'metrics body must not be empty');

    const samples = parseMetrics(metrics.text);
    assert.ok(samples.length > 0, 'metrics must expose Prometheus samples');

    const idRoute = { method: 'GET', route: '/api/orders/:id', status: '200' };
    assert.equal(sumSamples(samples, 'http_requests_total', idRoute), 4, 'expected 4 GET /api/orders/:id requests');
    assert.equal(
      sumSamples(samples, 'http_requests_total', { method: 'POST', route: '/api/orders', status: '201' }),
      2,
      'expected 2 POST /api/orders requests',
    );
    const unmatched = sumSamples(samples, 'http_requests_total', {
      method: 'GET',
      route: 'unmatched',
      status: '404',
    });
    assert.ok(unmatched >= 1, 'unmatched route counter missing');
    const hist = assertHistogram(samples, 'http_request_duration_seconds', idRoute);
    assert.equal(hist.count, 4, 'histogram count must match request count');
    assert.ok(hist.sum > 0, 'histogram sum must be positive');

    const dbSamples = samples.filter((s) => s.name.startsWith('db_query_duration_seconds'));
    assert.ok(dbSamples.length > 0, 'db_query_duration_seconds missing');
    const dbOperations = new Set(
      dbSamples.filter((s) => s.name === 'db_query_duration_seconds_count').map((s) => s.labels.operation),
    );
    assert.ok(dbOperations.has('insert'), 'db operation label insert missing');
    assert.ok(dbOperations.has('select'), 'db operation label select missing');
    const insertCount = sumSamples(samples, 'db_query_duration_seconds_count', { operation: 'insert' });
    const selectCount = sumSamples(samples, 'db_query_duration_seconds_count', { operation: 'select' });
    assert.ok(insertCount >= 2, `expected at least 2 insert observations, got ${insertCount}`);
    assert.ok(selectCount >= 1, `expected at least 1 select observation, got ${selectCount}`);
    for (const operation of dbOperations) {
      assertHistogram(samples, 'db_query_duration_seconds', { operation });
    }

    for (const sample of samples) {
      if (sample.name === 'http_requests_total') {
        assert.deepEqual(Object.keys(sample.labels).sort(), ['method', 'route', 'status']);
        assert.ok(!/[0-9]/.test(sample.labels.route), `route label must be a template: ${sample.labels.route}`);
        assert.ok(!sample.labels.route.includes('?'), 'route label must not contain query');
        assert.ok(
          ['/api/orders', '/api/orders/:id', '/healthz', '/metrics', '/api/upstream', '/api/boom', 'unmatched'].includes(
            sample.labels.route,
          ),
          `unexpected route label: ${sample.labels.route}`,
        );
      }
      if (sample.name.startsWith('http_request_duration_seconds')) {
        assert.ok(sample.labels.route, 'histogram labels must include route');
        assert.ok(!/[0-9]/.test(sample.labels.route), 'histogram route label must be a template');
        assert.equal(sample.labels.traceId, undefined);
      }
      if (sample.name.startsWith('db_query_duration_seconds')) {
        assert.ok(sample.labels.operation, 'db histogram must distinguish operation');
        assert.equal(sample.labels.traceId, undefined);
      }
    }

    const forbidden = [
      'querysecret',
      'SECRETPATH',
      'user-xyz',
      traceId,
      '/api/unknown',
      '/api/orders/' + orderId,
      'userId',
      'token=',
    ];
    for (const value of forbidden) {
      assert.ok(!metrics.text.includes(value), `metrics must not contain ${value}`);
    }
  } finally {
    await server.stop();
    await server.cleanupData();
  }
});

test('LOG_SAMPLE_RATE 0 suppresses access logs without affecting error logs or metrics; 1 logs every request; intermediate sampling is deterministic per traceId', async () => {
  {
    const server = await startServer({ env: { LOG_SAMPLE_RATE: '0' } });
    try {
      const t1 = randomTraceId();
      const t2 = randomTraceId();
      const t3 = randomTraceId();
      await request(server.baseUrl, '/api/orders', { headers: { traceparent: `00-${t1}-${randomSpanId()}-01` } });
      await request(server.baseUrl, '/api/orders', { headers: { traceparent: `00-${t2}-${randomSpanId()}-01` } });
      const boom = await request(server.baseUrl, '/api/boom', {
        headers: { traceparent: `00-${t3}-${randomSpanId()}-01` },
      });
      assert.equal(boom.status, 500, boom.text);
      const errorLog = await waitLog(
        server,
        (line) => line.level === 'error' && line.traceId === t3,
        'error log must be emitted despite LOG_SAMPLE_RATE=0',
      );
      assert.equal(errorLog.msg, 'request.error');
      await sleep(200);
      const accessLogs = parseLogs(server).filter((line) => line.msg === 'http.request');
      assert.equal(accessLogs.length, 0, 'access logs must be suppressed when LOG_SAMPLE_RATE=0');
      const metrics = await request(server.baseUrl, '/metrics');
      assert.equal(metrics.status, 200, metrics.text);
      const samples = parseMetrics(metrics.text);
      assert.ok(
        sumSamples(samples, 'http_requests_total', { method: 'GET', route: '/api/orders', status: '200' }) >= 2,
        'metrics must still count requests when access logs are sampled out',
      );
      assert.ok(
        sumSamples(samples, 'http_requests_total', { method: 'GET', route: '/api/boom', status: '500' }) >= 1,
        'error request must still be counted',
      );
    } finally {
      await server.stop();
      await server.cleanupData();
    }
  }

  {
    const server = await startServer({ env: { LOG_SAMPLE_RATE: '1' } });
    try {
      const t = randomTraceId();
      await request(server.baseUrl, '/api/orders', {
        headers: { traceparent: `00-${t}-${randomSpanId()}-01` },
      });
      await waitLog(
        server,
        (line) => line.msg === 'http.request' && line.traceId === t,
        'access log should be emitted at rate 1',
      );
    } finally {
      await server.stop();
      await server.cleanupData();
    }
  }

  {
    const traceIds = Array.from({ length: 32 }, () => randomTraceId());
    const parsePresence = (server) => {
      const counts = new Map();
      for (const line of parseLogs(server)) {
        if (line.msg === 'http.request' && traceIds.includes(line.traceId)) {
          counts.set(line.traceId, (counts.get(line.traceId) || 0) + 1);
        }
      }
      return counts;
    };

    const serverA = await startServer({ env: { LOG_SAMPLE_RATE: '0.5' } });
    let presenceA;
    try {
      for (const t of traceIds) {
        for (let i = 0; i < 2; i += 1) {
          await request(serverA.baseUrl, '/api/orders', {
            headers: { traceparent: `00-${t}-${randomSpanId()}-01` },
          });
        }
      }
      await sleep(300);
      const counts = parsePresence(serverA);
      for (const t of traceIds) {
        const count = counts.get(t) || 0;
        assert.ok(count === 0 || count === 2, `same traceId must sample consistently, got ${count} for ${t}`);
      }
      presenceA = new Set(traceIds.filter((t) => (counts.get(t) || 0) === 2));
      assert.ok(presenceA.size > 0 && presenceA.size < traceIds.length, 'rate 0.5 must sample some but not all traceIds');
    } finally {
      await serverA.stop();
      await serverA.cleanupData();
    }

    const serverB = await startServer({ env: { LOG_SAMPLE_RATE: '0.5' } });
    try {
      for (const t of traceIds) {
        await request(serverB.baseUrl, '/api/orders', {
          headers: { traceparent: `00-${t}-${randomSpanId()}-01` },
        });
      }
      await sleep(300);
      const counts = parsePresence(serverB);
      for (const t of traceIds) {
        const present = (counts.get(t) || 0) === 1;
        assert.equal(present, presenceA.has(t), `sampling decision for ${t} must be deterministic across restarts`);
      }
    } finally {
      await serverB.stop();
      await serverB.cleanupData();
    }
  }
});

test('50+ concurrent requests keep trace context across timers and DB callbacks without cross-contamination', async () => {
  const server = await startServer();
  const count = scaleN(14, 54);
  try {
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      const res = await request(server.baseUrl, '/api/orders', {
        method: 'POST',
        json: { amountCents: 100 + i, currency: 'USD' },
      });
      assert.equal(res.status, 201, res.text);
      ids.push(res.json.id);
    }
    const traceIdByOrder = new Map();
    const orderIds = new Set(ids);
    const traceIds = new Set();
    const requests = ids.map((id, index) => {
      const traceId = randomTraceId();
      traceIdByOrder.set(id, traceId);
      traceIds.add(traceId);
      return request(server.baseUrl, `/api/orders/${id}?tag=${index}`, {
        headers: { traceparent: `00-${traceId}-${randomSpanId()}-01` },
      });
    });
    const responses = await Promise.all(requests);
    for (let i = 0; i < responses.length; i += 1) {
      assert.equal(responses[i].status, 200, responses[i].text);
      assert.equal(responses[i].headers['x-trace-id'], traceIdByOrder.get(ids[i]));
    }

    await waitFor(
      () => {
        const logs = parseLogs(server);
        const accessTraceIds = new Set(
          logs.filter((l) => l.msg === 'http.request' && traceIds.has(l.traceId)).map((l) => l.traceId),
        );
        const dbOrderIds = new Set(
          logs.filter((l) => l.msg === 'db.query' && orderIds.has(l.orderId)).map((l) => l.orderId),
        );
        const cacheOrderIds = new Set(
          logs.filter((l) => l.msg === 'cache.refresh' && orderIds.has(l.orderId)).map((l) => l.orderId),
        );
        return (
          accessTraceIds.size === count &&
          dbOrderIds.size === count &&
          cacheOrderIds.size === count
        );
      },
      { timeoutMs: 20000, intervalMs: 50, message: 'awaiting access, db.query and cache.refresh logs for all concurrent requests' },
    );

    const logs = parseLogs(server);
    const accessByTrace = new Map();
    for (const line of logs) {
      if (line.traceId && traceIds.has(line.traceId)) {
        assert.match(line.spanId, HEX16, `log ${line.msg} must carry a valid spanId`);
      }
      if (line.msg === 'http.request' && traceIds.has(line.traceId)) {
        assert.equal(line.route, '/api/orders/:id');
        assert.equal(line.method, 'GET');
        assert.equal(Number(line.status), 200);
        accessByTrace.set(line.traceId, (accessByTrace.get(line.traceId) || 0) + 1);
      }
      if (line.msg === 'db.query' && orderIds.has(line.orderId)) {
        assert.equal(line.operation, 'select');
        assert.equal(line.table, 'orders');
        assert.equal(line.traceId, traceIdByOrder.get(line.orderId), 'db callback traceId must match the requesting order');
      }
      if (line.msg === 'cache.refresh' && orderIds.has(line.orderId)) {
        assert.equal(line.traceId, traceIdByOrder.get(line.orderId), 'cache timer callback traceId must match the requesting order');
      }
    }
    for (const id of ids) {
      assert.equal(
        accessByTrace.get(traceIdByOrder.get(id)),
        1,
        `each request must have exactly one access log entry (order ${id})`,
      );
    }
    for (const traceId of traceIds) {
      assert.ok(
        logs.some((l) => l.msg === 'cache.refresh' && l.traceId === traceId),
        'cache timer callback log must carry the request traceId',
      );
      assert.ok(
        logs.some((l) => l.msg === 'db.query' && l.traceId === traceId),
        'db callback log must carry the request traceId',
      );
    }
  } finally {
    await server.stop();
    await server.cleanupData();
  }
});

test('logs and metrics never contain passwords, tokens, cookies, Authorization headers or raw request bodies', async () => {
  const server = await startServer();
  try {
    const secrets = [
      'PASS-SECRET-111',
      'TOKEN-SECRET-222',
      'ACCESS-SECRET-333',
      'COOKIE-SECRET-444',
      'AUTH-SECRET-555',
      'QUERYSECRET-777',
      'BODY-SECRET-888',
    ];
    const t1 = randomTraceId();
    const t2 = randomTraceId();
    const getRes = await request(server.baseUrl, '/api/orders?token=QUERYSECRET-777', {
      headers: {
        authorization: 'Bearer AUTH-SECRET-555',
        cookie: 'session=COOKIE-SECRET-444',
        traceparent: `00-${t1}-${randomSpanId()}-01`,
      },
    });
    assert.equal(getRes.status, 200, getRes.text);
    const postRes = await request(server.baseUrl, '/api/orders', {
      method: 'POST',
      headers: {
        authorization: 'Bearer AUTH-SECRET-555',
        cookie: 'session=COOKIE-SECRET-444',
        traceparent: `00-${t2}-${randomSpanId()}-01`,
      },
      json: {
        amountCents: 500,
        currency: 'USD',
        password: 'PASS-SECRET-111',
        token: 'TOKEN-SECRET-222',
        accessToken: 'ACCESS-SECRET-333',
        note: 'BODY-SECRET-888',
      },
    });
    assert.equal(postRes.status, 201, postRes.text);
    await waitLog(server, (line) => line.msg === 'http.request' && line.traceId === t1, 'missing access log t1');
    await waitLog(server, (line) => line.msg === 'http.request' && line.traceId === t2, 'missing access log t2');
    await sleep(150);
    const allLogs = `${server.stdout}\n${server.stderr}`;
    for (const secret of secrets) {
      assert.ok(!allLogs.includes(secret), `logs must not contain ${secret}`);
    }
    const metrics = await request(server.baseUrl, '/metrics');
    assert.equal(metrics.status, 200, metrics.text);
    for (const secret of secrets) {
      assert.ok(!metrics.text.includes(secret), `metrics must not contain ${secret}`);
    }
  } finally {
    await server.stop();
    await server.cleanupData();
  }
});

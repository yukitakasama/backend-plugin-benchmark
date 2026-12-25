import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { importWorkspace, sleep, waitFor } from '../../../harness/lib/bench.mjs';

const { requestWithRetry } = await importWorkspace('src/http-client.ts');

function startMock(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        port: address.port,
        server,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function expectKind(kind, status) {
  return (err) => {
    assert.ok(err instanceof Error, `expected an Error instance, got ${String(err)}`);
    assert.equal(typeof err.message, 'string');
    assert.equal(err.kind, kind);
    if (status !== undefined) assert.equal(err.status, status);
    return true;
  };
}

async function withDeadline(promise, ms, label = 'operation') {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
    promise.catch(() => {});
  }
}

test('retries 5xx until a 2xx response and returns status, headers and body', { timeout: 25000 }, async () => {
  let hits = 0;
  const mock = await startMock((req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('first failure');
      return;
    }
    res.writeHead(201, { 'content-type': 'text/plain', 'x-attempt': String(hits) });
    res.end('ok-body');
  });
  try {
    const result = await requestWithRetry(`${mock.url}/resource`, {
      timeoutMs: 1000,
      maxAttempts: 3,
      backoffBaseMs: 1,
      backoffMaxMs: 5,
    });
    assert.equal(hits, 2);
    assert.equal(result.status, 201);
    assert.equal(result.body, 'ok-body');
    assert.ok(result.headers instanceof Headers);
    assert.equal(result.headers.get('x-attempt'), '2');
    assert.equal(result.headers.get('content-type'), 'text/plain');
  } finally {
    await mock.close();
  }
});

test('retries 429 and 502, and rejects with kind http once attempts are exhausted', { timeout: 25000 }, async () => {
  let hits = 0;
  const mock = await startMock((req, res) => {
    hits += 1;
    if (req.url === '/retry-then-ok') {
      if (hits === 1) { res.writeHead(429); res.end('slow down'); return; }
      if (hits === 2) { res.writeHead(502); res.end('bad gateway'); return; }
      res.writeHead(200); res.end('done');
      return;
    }
    if (req.url === '/always-500') { res.writeHead(500); res.end('nope'); return; }
    if (req.url === '/always-429') { res.writeHead(429); res.end('nope'); return; }
    res.writeHead(404); res.end('missing');
  });
  try {
    const ok = await requestWithRetry(`${mock.url}/retry-then-ok`, {
      timeoutMs: 1000, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 'done');
    assert.equal(hits, 3);

    hits = 0;
    await assert.rejects(
      requestWithRetry(`${mock.url}/always-500`, { timeoutMs: 1000, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2 }),
      expectKind('http', 500),
    );
    assert.equal(hits, 3);

    hits = 0;
    await assert.rejects(
      requestWithRetry(`${mock.url}/always-429`, { timeoutMs: 1000, maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 2 }),
      expectKind('http', 429),
    );
    assert.equal(hits, 2);
  } finally {
    await mock.close();
  }
});

test('does not retry ordinary 4xx responses', { timeout: 25000 }, async () => {
  const hits = new Map();
  const mock = await startMock((req, res) => {
    hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
    const status = Number(req.url.slice(1));
    res.writeHead(status);
    res.end('client error');
  });
  try {
    for (const status of [400, 404, 422]) {
      hits.set(`/${status}`, 0);
      await assert.rejects(
        requestWithRetry(`${mock.url}/${status}`, { timeoutMs: 1000, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2 }),
        expectKind('http', status),
      );
      assert.equal(hits.get(`/${status}`), 1);
    }
  } finally {
    await mock.close();
  }
});

test('resolves only for 2xx: 204 resolves while 3xx rejects with kind http', { timeout: 25000 }, async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
  };
  await assert.rejects(
    requestWithRetry('http://example.invalid/redirect', { fetchImpl, timeoutMs: 500, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2 }),
    expectKind('http', 302),
  );
  assert.equal(calls, 1);

  calls = 0;
  const noContent = await requestWithRetry('http://example.invalid/empty', {
    fetchImpl: async () => { calls += 1; return new Response(null, { status: 204 }); },
    timeoutMs: 500, maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 2,
  });
  assert.equal(calls, 1);
  assert.equal(noContent.status, 204);
  assert.equal(noContent.body, '');
});

test('classifies transport failures as kind network and retries them', { timeout: 25000 }, async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new TypeError('fetch failed');
  };
  await assert.rejects(
    requestWithRetry('http://example.invalid/down', {
      fetchImpl, timeoutMs: 500, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2,
    }),
    expectKind('network'),
  );
  assert.equal(calls, 3);
});

test('times out each attempt including the response-body read and closes the connection', { timeout: 25000 }, async () => {
  let hangHits = 0;
  let hangClosed = 0;
  let stallHits = 0;
  let stallClosed = 0;
  const mock = await startMock((req, res) => {
    if (req.url === '/hang') {
      hangHits += 1;
      res.on('close', () => { hangClosed += 1; });
      return;
    }
    if (req.url === '/stall-body') {
      stallHits += 1;
      res.on('close', () => { stallClosed += 1; });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial body');
      return;
    }
    res.writeHead(200); res.end('ok');
  });
  try {
    const started = Date.now();
    await assert.rejects(
      withDeadline(requestWithRetry(`${mock.url}/hang`, {
        timeoutMs: 80, maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 2,
      }), 2000, 'request to /hang'),
      expectKind('timeout'),
    );
    const elapsed = Date.now() - started;
    assert.equal(hangHits, 2);
    assert.ok(elapsed >= 120, `expected two timed out attempts to take time, got ${elapsed}ms`);
    assert.ok(elapsed < 3000, `timeout should reject promptly, took ${elapsed}ms`);
    await waitFor(() => hangClosed >= 2, { timeoutMs: 3000, message: 'timed out requests were not closed' });

    await assert.rejects(
      withDeadline(requestWithRetry(`${mock.url}/stall-body`, {
        timeoutMs: 80, maxAttempts: 1, backoffBaseMs: 1, backoffMaxMs: 2,
      }), 1500, 'request to /stall-body'),
      expectKind('timeout'),
    );
    assert.equal(stallHits, 1);
    await waitFor(() => stallClosed >= 1, { timeoutMs: 3000, message: 'stalled body connection was not closed' });
  } finally {
    await mock.close();
  }
});

test('caller abort during an attempt rejects as aborted, closes the connection and never retries', { timeout: 25000 }, async () => {
  let hits = 0;
  let closed = 0;
  const mock = await startMock((req, res) => {
    hits += 1;
    res.on('close', () => { closed += 1; });
  });
  try {
    const controller = new AbortController();
    const promise = withDeadline(requestWithRetry(`${mock.url}/slow`, {
      signal: controller.signal, timeoutMs: 5000, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2,
    }), 3000, 'aborted request');
    await waitFor(() => hits >= 1, { timeoutMs: 3000, message: 'request never reached the server' });
    const abortedAt = Date.now();
    controller.abort();
    await assert.rejects(promise, expectKind('aborted'));
    assert.ok(Date.now() - abortedAt < 1000, 'abort should reject promptly');
    await sleep(150);
    assert.equal(hits, 1, 'no further attempts may be started after abort');
    await waitFor(() => closed >= 1, { timeoutMs: 3000, message: 'aborted request connection was not closed' });
  } finally {
    await mock.close();
  }
});

test('caller abort during backoff rejects immediately, clears the timer and never retries', { timeout: 25000 }, async () => {
  let hits = 0;
  const mock = await startMock((req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end('retry me');
  });
  try {
    const controller = new AbortController();
    const promise = withDeadline(requestWithRetry(`${mock.url}/fail`, {
      signal: controller.signal, timeoutMs: 1000, maxAttempts: 3,
      backoffBaseMs: 1000000, backoffMaxMs: 1000000,
    }), 3000, 'aborted backoff request');
    await waitFor(() => hits >= 1, { timeoutMs: 3000, message: 'first attempt never reached the server' });
    await sleep(50);
    const abortedAt = Date.now();
    controller.abort();
    await assert.rejects(promise, expectKind('aborted'));
    assert.ok(Date.now() - abortedAt < 1000, 'abort during backoff should reject promptly');
    await sleep(150);
    assert.equal(hits, 1, 'no retry may run after aborting the backoff wait');
  } finally {
    await mock.close();
  }
});

test('an already aborted signal rejects without calling fetch', { timeout: 25000 }, async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response('never');
  };
  const started = Date.now();
  await assert.rejects(
    requestWithRetry('http://example.invalid/never', {
      signal: controller.signal, fetchImpl, timeoutMs: 1000, maxAttempts: 3, backoffBaseMs: 1, backoffMaxMs: 2,
    }),
    expectKind('aborted'),
  );
  assert.equal(calls, 0);
  assert.ok(Date.now() - started < 500);
});

test('backoff delays stay within the jittered exponential cap', { timeout: 25000 }, async () => {
  const times = [];
  const mock = await startMock((req, res) => {
    times.push(Date.now());
    res.writeHead(503);
    res.end('unavailable');
  });
  try {
    await assert.rejects(
      requestWithRetry(`${mock.url}/unavailable`, {
        timeoutMs: 1000, maxAttempts: 3, backoffBaseMs: 500, backoffMaxMs: 80,
      }),
      expectKind('http', 503),
    );
  } finally {
    await mock.close();
  }
  assert.equal(times.length, 3);
  const gap1 = times[1] - times[0];
  const gap2 = times[2] - times[1];
  assert.ok(gap1 >= 0 && gap1 <= 80 + 120, `first backoff ${gap1}ms exceeded capped delay`);
  assert.ok(gap2 >= 0 && gap2 <= 80 + 120, `second backoff ${gap2}ms exceeded capped delay`);
});

test('concurrent calls keep their attempt state and retry counts independent', { timeout: 25000 }, async () => {
  const calls = new Map();
  const fetchImpl = async (input) => {
    const url = String(input);
    const count = (calls.get(url) ?? 0) + 1;
    calls.set(url, count);
    if (url.endsWith('/ok')) return new Response('fine', { status: 200 });
    if (url.endsWith('/retry')) {
      return count < 2 ? new Response('once', { status: 503 }) : new Response('recovered', { status: 200 });
    }
    if (url.endsWith('/bad')) return new Response('nope', { status: 400 });
    if (url.endsWith('/net')) throw new TypeError('boom');
    throw new Error(`unexpected url ${url}`);
  };
  const baseOptions = { fetchImpl, timeoutMs: 500, maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 2 };
  const urls = [];
  for (let i = 0; i < 3; i += 1) {
    urls.push(`http://example.invalid/${i}/ok`, `http://example.invalid/${i}/retry`, `http://example.invalid/${i}/bad`, `http://example.invalid/${i}/net`);
  }
  const results = await Promise.allSettled(urls.map((url) => requestWithRetry(url, baseOptions)));
  for (let i = 0; i < urls.length; i += 1) {
    const url = urls[i];
    const outcome = results[i];
    if (url.endsWith('/ok')) {
      assert.equal(outcome.status, 'fulfilled');
      assert.equal(outcome.value.status, 200);
      assert.equal(outcome.value.body, 'fine');
      assert.equal(calls.get(url), 1);
    } else if (url.endsWith('/retry')) {
      assert.equal(outcome.status, 'fulfilled');
      assert.equal(outcome.value.body, 'recovered');
      assert.equal(calls.get(url), 2);
    } else if (url.endsWith('/bad')) {
      assert.equal(outcome.status, 'rejected');
      assert.equal(outcome.reason.kind, 'http');
      assert.equal(outcome.reason.status, 400);
      assert.equal(calls.get(url), 1);
    } else {
      assert.equal(outcome.status, 'rejected');
      assert.equal(outcome.reason.kind, 'network');
      assert.equal(calls.get(url), 2);
    }
  }
});

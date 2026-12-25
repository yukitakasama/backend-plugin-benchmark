import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  startServer,
  request,
  waitFor,
  sleep,
  getTmpDir,
  removeDir,
  fsp,
} from '../../../harness/lib/bench.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function parseLogLines(server) {
  const raw = server.stdout;
  if (!raw.trim()) return [];
  const complete = raw.endsWith('\n') ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
  const lines = complete.split('\n').filter((line) => line.trim().length > 0);
  return lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`stdout line is not a single-line JSON log: ${line.slice(0, 200)}`);
    }
  });
}

async function waitForLogs(server, requestId, timeoutMs = 10000) {
  return waitFor(
    () => {
      const matched = parseLogLines(server).filter((line) => line && typeof line === 'object' && line.requestId === requestId);
      return matched.length > 0 ? matched : null;
    },
    { timeoutMs, message: `logs for requestId ${requestId}` },
  );
}

function assertCommonLogFields(line, expected) {
  assert.ok(line && typeof line === 'object', 'log line must be an object');
  assert.equal(line.requestId, expected.requestId, 'requestId');
  assert.equal(line.method, expected.method, 'method');
  assert.equal(line.path, expected.path, 'path');
  assert.equal(line.status, expected.status, 'status');
  assert.equal(typeof line.durationMs, 'number', 'durationMs must be a number');
  assert.ok(Number.isFinite(line.durationMs) && line.durationMs >= 0, 'durationMs must be >= 0');
  assert.equal(typeof line.timestamp, 'string', 'timestamp must be a string');
  assert.ok(!Number.isNaN(Date.parse(line.timestamp)), `timestamp must be ISO 8601: ${line.timestamp}`);
}

function findKey(obj, name) {
  assert.ok(obj && typeof obj === 'object', 'expected object while looking for key ' + name);
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === name.toLowerCase()) return { key, value: obj[key] };
  }
  return undefined;
}

function assertRedacted(obj, names, label) {
  for (const name of names) {
    const found = findKey(obj, name);
    assert.ok(found, `${label}: sensitive key ${name} must be kept with a masked value`);
    assert.equal(found.value, '***', `${label}: ${name} must be replaced with ***`);
  }
}

function assertNoLeaks(server, secrets) {
  const output = `${server.stdout}\n${server.stderr}`;
  for (const secret of secrets) {
    assert.ok(!output.includes(secret), `sensitive value leaked to logs: ${secret}`);
  }
}

function assertNoRawHeadersInLog(logLine, label) {
  const forbidden = new Set(['authorization', 'cookie']);
  const rootKeys = Object.keys(logLine).map((key) => key.toLowerCase());
  for (const key of rootKeys) assert.ok(!forbidden.has(key), `${label}: ${key} header/field must not be logged at top level`);
  if (logLine.headers && typeof logLine.headers === 'object') {
    for (const key of Object.keys(logLine.headers)) {
      assert.ok(!forbidden.has(key.toLowerCase()), `${label}: ${key} header must not appear in logs`);
    }
  }
}

const ALL_SENSITIVE = ['password', 'token', 'accessToken', 'refreshToken', 'authorization', 'cookie', 'secret', 'apiKey'];

const FAILURE_PRELOAD = `
import fs from 'node:fs';
const flag = process.env.BENCH_LOG_FAIL_FLAG;
const shouldFail = () => {
  try {
    return Boolean(flag && fs.existsSync(flag));
  } catch {
    return false;
  }
};
const failure = () => new Error('bench injected log write failure');
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = function (chunk, encoding, cb) {
  if (shouldFail()) {
    const callback = typeof encoding === 'function' ? encoding : (typeof cb === 'function' ? cb : null);
    if (callback) {
      queueMicrotask(() => callback(failure()));
      return false;
    }
    throw failure();
  }
  return realWrite(chunk, encoding, cb);
};
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (shouldFail()) throw failure();
    return original(...args);
  };
}
const realWriteSync = fs.writeSync;
fs.writeSync = function (fd, ...rest) {
  if (fd === 1 && shouldFail()) throw failure();
  return realWriteSync.call(fs, fd, ...rest);
};
`;

test('generates or reuses a valid X-Request-Id and logs consistent single-line JSON fields', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const first = await request(server.baseUrl, '/api/search?q=hello&filter=active');
    assert.equal(first.status, 200, first.text);
    const generated = first.headers['x-request-id'];
    assert.equal(typeof generated, 'string', 'response must include X-Request-Id');
    assert.ok(UUID_RE.test(generated), `missing header must yield a UUID, got ${generated}`);
    const firstLines = await waitForLogs(server, generated);
    for (const line of firstLines) {
      assertCommonLogFields(line, { requestId: generated, method: 'GET', path: '/api/search', status: 200 });
      assert.ok(line.query && typeof line.query === 'object', 'query must be logged');
      assert.equal(line.query.q, 'hello');
      assert.equal(line.query.filter, 'active');
    }

    const second = await request(server.baseUrl, '/healthz');
    assert.equal(second.status, 200, second.text);
    const generated2 = second.headers['x-request-id'];
    assert.ok(UUID_RE.test(generated2), `expected generated UUID, got ${generated2}`);
    assert.notEqual(generated2, generated, 'each request without a header must get a new UUID');
    const healthLines = await waitForLogs(server, generated2);
    for (const line of healthLines) {
      assertCommonLogFields(line, { requestId: generated2, method: 'GET', path: '/healthz', status: 200 });
    }

    const customId = 'req.Custom_id-123';
    const custom = await request(server.baseUrl, '/api/search?q=custom', { headers: { 'x-request-id': customId } });
    assert.equal(custom.status, 200, custom.text);
    assert.equal(custom.headers['x-request-id'], customId, 'valid X-Request-Id must be reused');
    const customLines = await waitForLogs(server, customId);
    for (const line of customLines) {
      assertCommonLogFields(line, { requestId: customId, method: 'GET', path: '/api/search', status: 200 });
    }

    const maxLengthId = 'a'.repeat(128);
    const maxLength = await request(server.baseUrl, '/healthz', { headers: { 'x-request-id': maxLengthId } });
    assert.equal(maxLength.headers['x-request-id'], maxLengthId, '128-char valid id must be reused');

    const invalidIds = ['has space', 'x'.repeat(129), 'bad/slash'];
    for (const invalidId of invalidIds) {
      const res = await request(server.baseUrl, '/healthz', { headers: { 'x-request-id': invalidId } });
      assert.equal(res.status, 200, res.text);
      const id = res.headers['x-request-id'];
      assert.equal(typeof id, 'string');
      assert.ok(UUID_RE.test(id), `invalid X-Request-Id must be replaced with a UUID, got ${id}`);
      assert.notEqual(id, invalidId);
      await waitForLogs(server, id);
    }

    parseLogLines(server);
  });
});

test('redacts sensitive query/body keys recursively and never logs sensitive headers or raw body', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const requestId = 'req-redact-1';
    const body = {
      username: 'alice-visible',
      password: 'BODY_PASS_1',
      profile: {
        displayName: 'Alice Visible',
        apiKey: 'BODY_APIKEY_1',
        nested: { Token: 'BODY_NESTED_TOKEN_1', safe: 'keep-nested' },
      },
      items: [
        { label: 'item-visible-1', secret: 'BODY_ARRAY_SECRET_1', note: 'keep-array-1' },
        { refreshToken: 'BODY_REFRESH_1', authorization: 'BODY_ARRAY_AUTH_1', label: 'item-visible-2' },
      ],
      COOKIE: 'BODY_COOKIE_1',
      meta: { okFlag: true, AccessToken: 'BODY_ACCESS_TOKEN_1', visibleMeta: 'meta-visible' },
    };
    const rawBody = JSON.stringify(body);
    const query =
      'q=visible-query&filter=match-all&Password=Q_PASS_1&token=Q_TOKEN_2&accessToken=Q_ACCESS_3' +
      '&refreshToken=Q_REFRESH_4&authorization=Q_AUTH_5&cookie=Q_COOKIE_6&secret=Q_SECRET_7&apiKey=Q_APIKEY_8';
    const headerAuth = 'Bearer HEADER_AUTH_SECRET';
    const headerCookie = 'session=HEADER_COOKIE_SECRET';

    const res = await request(server.baseUrl, `/api/echo?${query}`, {
      method: 'POST',
      headers: {
        'x-request-id': requestId,
        authorization: headerAuth,
        cookie: headerCookie,
        'content-type': 'application/json',
      },
      rawBody,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers['x-request-id'], requestId);

    const lines = await waitForLogs(server, requestId);
    assert.ok(lines.length >= 1);
    for (const line of lines) {
      assertCommonLogFields(line, { requestId, method: 'POST', path: '/api/echo', status: 200 });
      assertNoRawHeadersInLog(line, 'redaction request');
    }
    const queryLine = lines.find((line) => line.query && typeof line.query === 'object');
    assert.ok(queryLine, 'log must include the redacted query object');
    assert.equal(queryLine.query.q, 'visible-query');
    assert.equal(queryLine.query.filter, 'match-all');
    assertRedacted(queryLine.query, ALL_SENSITIVE, 'query');

    const bodyLine = lines.find((line) => line.body && typeof line.body === 'object');
    assert.ok(bodyLine, 'log must include the redacted JSON body');
    const loggedBody = bodyLine.body;
    assert.equal(loggedBody.username, 'alice-visible');
    assert.equal(loggedBody.profile.displayName, 'Alice Visible');
    assert.equal(loggedBody.profile.nested.safe, 'keep-nested');
    assert.equal(loggedBody.items[0].label, 'item-visible-1');
    assert.equal(loggedBody.items[0].note, 'keep-array-1');
    assert.equal(loggedBody.items[1].label, 'item-visible-2');
    assert.equal(loggedBody.meta.okFlag, true);
    assert.equal(loggedBody.meta.visibleMeta, 'meta-visible');
    assertRedacted(loggedBody, ['password', 'cookie'], 'body');
    assertRedacted(loggedBody.profile, ['apiKey'], 'body.profile');
    assertRedacted(loggedBody.profile.nested, ['token'], 'body.profile.nested');
    assertRedacted(loggedBody.items[0], ['secret'], 'body.items[0]');
    assertRedacted(loggedBody.items[1], ['refreshToken', 'authorization'], 'body.items[1]');
    assertRedacted(loggedBody.meta, ['accessToken'], 'body.meta');

    const secrets = [
      'BODY_PASS_1',
      'BODY_APIKEY_1',
      'BODY_NESTED_TOKEN_1',
      'BODY_ARRAY_SECRET_1',
      'BODY_REFRESH_1',
      'BODY_ARRAY_AUTH_1',
      'BODY_COOKIE_1',
      'BODY_ACCESS_TOKEN_1',
      'Q_PASS_1',
      'Q_TOKEN_2',
      'Q_ACCESS_3',
      'Q_REFRESH_4',
      'Q_AUTH_5',
      'Q_COOKIE_6',
      'Q_SECRET_7',
      'Q_APIKEY_8',
      headerAuth,
      headerCookie,
      'HEADER_AUTH_SECRET',
      'HEADER_COOKIE_SECRET',
    ];
    assertNoLeaks(server, secrets);
    assert.ok(!server.stdout.includes(rawBody), 'raw request body must not be logged');
  });
});

test('concurrent requests keep requestId, path and logs isolated', { timeout: 60000 }, async () => {
  await withServer(async (server) => {
    const runId = Date.now().toString(36);
    const count = 100;
    const specs = [];
    for (let i = 0; i < count; i += 1) {
      const ms = 5 + (i % 8) * 10;
      const label = `probe_${i}`;
      specs.push({
        id: `conc-${runId}-${i}`,
        path: `/api/delay/${ms}/${label}`,
        ms,
        label,
      });
    }

    const responses = await Promise.all(
      specs.map((spec) => request(server.baseUrl, spec.path, { headers: { 'x-request-id': spec.id } })),
    );
    responses.forEach((res, index) => {
      const spec = specs[index];
      assert.equal(res.status, 200, `${spec.path}: ${res.text}`);
      assert.equal(res.headers['x-request-id'], spec.id);
      assert.equal(res.json?.label, spec.label);
    });

    await waitFor(
      () => {
        const lines = parseLogLines(server);
        const present = new Set(lines.map((line) => line && line.requestId));
        return specs.every((spec) => present.has(spec.id));
      },
      { timeoutMs: 20000, message: 'logs for all 100 concurrent requests' },
    );

    const lines = parseLogLines(server);
    const byPath = new Map(specs.map((spec) => [spec.path, spec]));
    const byId = new Map(specs.map((spec) => [spec.id, spec]));
    for (const spec of specs) {
      const forRequest = lines.filter((line) => line && line.requestId === spec.id);
      assert.ok(forRequest.length >= 1, `missing log line for ${spec.id}`);
      for (const line of forRequest) {
        assertCommonLogFields(line, { requestId: spec.id, method: 'GET', path: spec.path, status: 200 });
      }
    }
    for (const line of lines) {
      if (!line || typeof line.path !== 'string' || !line.path.startsWith('/api/delay/')) continue;
      const spec = byId.get(line.requestId);
      assert.ok(spec, `concurrent log has unknown requestId ${line.requestId} for path ${line.path}`);
      assert.equal(line.path, spec.path, `requestId ${line.requestId} was logged with another request's path`);
      const pathSpec = byPath.get(line.path);
      assert.ok(pathSpec);
      assert.equal(line.requestId, pathSpec.id, `path ${line.path} was logged under wrong requestId ${line.requestId}`);
    }
  });
});

test('error requests log redacted context with the same requestId and no secret values', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const requestId = 'req-error-1';
    const body = {
      password: 'ERR_BODY_PASSWORD',
      nested: { apiKey: 'ERR_NESTED_KEY', note: 'error-visible-note' },
      visibleField: 'err-visible-field',
    };
    const headerAuth = 'Bearer ERR_HEADER_AUTH';
    const headerCookie = 'sid=ERR_HEADER_COOKIE';
    const res = await request(server.baseUrl, '/api/_boom?token=ERR_QUERY_TOKEN&visible=err-visible-query', {
      method: 'POST',
      headers: {
        'x-request-id': requestId,
        authorization: headerAuth,
        cookie: headerCookie,
      },
      json: body,
    });
    assert.equal(res.status, 500, res.text);
    assert.equal(res.json?.code, 'INTERNAL_ERROR', res.text);
    assert.equal(res.headers['x-request-id'], requestId);

    const lines = await waitForLogs(server, requestId);
    assert.ok(lines.length >= 1, 'error request must produce log lines');
    for (const line of lines) {
      assertCommonLogFields(line, { requestId, method: 'POST', path: '/api/_boom', status: 500 });
      assert.equal(line.status, 500);
      assertNoRawHeadersInLog(line, 'error request');
    }
    const withQuery = lines.find((line) => line.query && typeof line.query === 'object');
    assert.ok(withQuery, 'error log must include redacted query');
    assertRedacted(withQuery.query, ['token'], 'error query');
    assert.equal(withQuery.query.visible, 'err-visible-query');

    const withBody = lines.find((line) => line.body && typeof line.body === 'object');
    assert.ok(withBody, 'error log must include redacted JSON body');
    assertRedacted(withBody.body, ['password'], 'error body');
    assertRedacted(withBody.body.nested, ['apiKey'], 'error body.nested');
    assert.equal(withBody.body.nested.note, 'error-visible-note');
    assert.equal(withBody.body.visibleField, 'err-visible-field');

    assertNoLeaks(server, [
      'ERR_BODY_PASSWORD',
      'ERR_NESTED_KEY',
      'ERR_QUERY_TOKEN',
      'ERR_HEADER_AUTH',
      'ERR_HEADER_COOKIE',
    ]);
    assert.ok(!server.stdout.includes(JSON.stringify(body)), 'raw request body must not be logged on error');

    const healthy = await request(server.baseUrl, '/healthz');
    assert.equal(healthy.status, 200, healthy.text);
  });
});

test('log write failures do not fail requests or crash the server', { timeout: 30000 }, async () => {
  const tmpDir = await getTmpDir('bench-logfail-');
  const preloadPath = path.join(tmpDir, 'inject-log-failure.mjs');
  const flagPath = path.join(tmpDir, 'fail.flag');
  await fsp.writeFile(preloadPath, FAILURE_PRELOAD, 'utf8');
  let server;
  try {
    server = await startServer({
      nodeArgs: ['--import', pathToFileURL(preloadPath).href],
      env: { BENCH_LOG_FAIL_FLAG: flagPath },
    });
    const ready = await request(server.baseUrl, '/healthz');
    assert.equal(ready.status, 200, ready.text);

    await fsp.writeFile(flagPath, 'fail', 'utf8');

    const first = await request(server.baseUrl, '/api/search?q=still-works&token=FAIL_SECRET_QUERY');
    assert.equal(first.status, 200, `request failed when log sink threw: ${first.text}`);

    await sleep(100);
    assert.equal(server.exited, false, `server exited after log write failure: ${server.stderr}`);

    const second = await request(server.baseUrl, '/api/echo?token=FAIL_SECRET_QUERY_2', {
      method: 'POST',
      json: { password: 'FAIL_BODY_PASSWORD', visible: 'fail-visible' },
    });
    assert.equal(second.status, 200, `second request failed when log sink threw: ${second.text}`);

    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200, health.text);
    assert.equal(server.exited, false);
    assertNoLeaks(server, ['FAIL_SECRET_QUERY', 'FAIL_SECRET_QUERY_2', 'FAIL_BODY_PASSWORD']);
  } finally {
    if (server) {
      await server.stop();
      await server.cleanupData();
    }
    await removeDir(tmpDir);
  }
});
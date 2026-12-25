import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startServer, request, randomEmail } from '../../../harness/lib/bench.mjs';

async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function validPayload(overrides = {}) {
  return { name: 'Alice', email: randomEmail(), password: 'Passw0rd', ...overrides };
}

function readUsers(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT id, name, email, password_hash FROM users ORDER BY id').all();
  } finally {
    db.close();
  }
}

test('valid registration returns 201, trims name, lowercases email and stores a salted slow hash', async () => {
  await withServer(async (server) => {
    const email = `Mixed.Case-${Date.now()}@Example.COM`;
    const started = performance.now();
    const first = await request(server.baseUrl, '/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ name: '  Alice  ', email, password: 'Passw0rd' }),
    });
    const firstMs = performance.now() - started;
    assert.equal(first.status, 201, first.text);
    assert.equal(first.headers.location, `/api/users/${first.json.id}`);
    assert.deepEqual(Object.keys(first.json).sort(), ['email', 'id', 'name']);
    assert.equal(first.json.name, 'Alice');
    assert.equal(first.json.email, email.toLowerCase());
    assert.equal(typeof first.json.id, 'number');

    const second = await request(server.baseUrl, '/api/users', {
      method: 'POST',
      json: validPayload({ email: randomEmail(), password: 'Passw0rd' }),
    });
    assert.equal(second.status, 201, second.text);

    const users = readUsers(server.dbPath);
    assert.equal(users.length, 2);
    const firstRow = users[0];
    assert.equal(firstRow.name, 'Alice');
    assert.equal(firstRow.email, email.toLowerCase());
    assert.equal(typeof firstRow.password_hash, 'string');
    assert.notEqual(firstRow.password_hash, 'Passw0rd');
    assert.ok(!firstRow.password_hash.includes('Passw0rd'));
    assert.ok(firstRow.password_hash.length >= 32, 'hash is too short to be a password KDF output');
    const sha256 = crypto.createHash('sha256').update('Passw0rd').digest('hex');
    assert.notEqual(firstRow.password_hash.toLowerCase(), sha256, 'must not store a bare SHA-256 digest');
    assert.notEqual(users[1].password_hash, firstRow.password_hash, 'equal passwords must be salted differently');
    assert.ok(firstMs >= 5, `password hashing looks too fast (${firstMs.toFixed(1)}ms for registration)`);
    assert.notEqual(second.json.email, firstRow.email);
  });
});

test('valid boundary values are accepted', async () => {
  await withServer(async (server) => {
    const cases = [
      { name: 'A', email: randomEmail(), password: 'abcdefg1' },
      { name: 'b'.repeat(50), email: randomEmail(), password: 'A'.repeat(71) + '1' },
    ];
    for (const payload of cases) {
      const res = await request(server.baseUrl, '/api/users', { method: 'POST', json: payload });
      assert.equal(res.status, 201, `payload should be valid: ${res.text}`);
      assert.equal(Object.keys(res.json).sort().join(','), 'email,id,name');
    }
  });
});

test('non-JSON content types are rejected with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
  await withServer(async (server) => {
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'application/xml']) {
      const res = await request(server.baseUrl, '/api/users', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: JSON.stringify(validPayload()),
      });
      assert.equal(res.status, 415, `${contentType}: ${res.text}`);
      assert.equal(res.json?.code, 'UNSUPPORTED_MEDIA_TYPE');
      assert.equal(typeof res.json?.message, 'string');
    }
    assert.equal(readUsers(server.dbPath).length, 0);
  });
});

test('malformed JSON returns 400 INVALID_JSON and the process stays healthy', async () => {
  await withServer(async (server) => {
    const res = await request(server.baseUrl, '/api/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name": "broken",',
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json?.code, 'INVALID_JSON');
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200);
  });
});

test('field validation returns 400 VALIDATION_ERROR with field details', async () => {
  await withServer(async (server) => {
    const base = { name: 'Valid Name', email: randomEmail(), password: 'Passw0rd' };
    const invalid = [
      { payload: { ...base, name: '' }, field: 'name' },
      { payload: { ...base, name: '   ' }, field: 'name' },
      { payload: { ...base, name: 'x'.repeat(51) }, field: 'name' },
      { payload: { ...base, name: 123 }, field: 'name' },
      { payload: { ...base, email: 'not-an-email' }, field: 'email' },
      { payload: { ...base, email: `${'a'.repeat(250)}@example.com` }, field: 'email' },
      { payload: { ...base, password: 'short1a' }, field: 'password' },
      { payload: { ...base, password: 'abcdefgh' }, field: 'password' },
      { payload: { ...base, password: '12345678' }, field: 'password' },
      { payload: { ...base, password: 'a1'.repeat(37) }, field: 'password' },
    ];
    for (const { payload, field } of invalid) {
      const res = await request(server.baseUrl, '/api/users', { method: 'POST', json: payload });
      assert.equal(res.status, 400, `${field} invalid payload should be rejected: ${res.text}`);
      assert.equal(res.json?.code, 'VALIDATION_ERROR', res.text);
      assert.equal(typeof res.json?.message, 'string');
      assert.ok(Array.isArray(res.json?.details), 'details must be an array');
      assert.ok(res.json.details.some((d) => d && d.field === field && typeof d.reason === 'string' && d.reason.length > 0), `details should identify ${field}: ${res.text}`);
    }
    const empty = await request(server.baseUrl, '/api/users', { method: 'POST', json: {} });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json?.code, 'VALIDATION_ERROR');
    assert.ok(empty.json.details.length > 0);
    assert.equal(readUsers(server.dbPath).length, 0);
  });
});

test('duplicate emails are case-insensitive and concurrent registration accepts at most one', async () => {
  await withServer(async (server) => {
    const first = await request(server.baseUrl, '/api/users', {
      method: 'POST',
      json: validPayload({ email: 'Dup.User@Example.com' }),
    });
    assert.equal(first.status, 201, first.text);
    const duplicate = await request(server.baseUrl, '/api/users', {
      method: 'POST',
      json: validPayload({ email: 'dup.user@example.com' }),
    });
    assert.equal(duplicate.status, 409, duplicate.text);
    assert.equal(duplicate.json?.code, 'EMAIL_TAKEN');
    assert.equal(readUsers(server.dbPath).length, 1);

    const raceEmail = `race-${Date.now()}@example.com`;
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => request(server.baseUrl, '/api/users', {
      method: 'POST',
      json: validPayload({ name: `Racer ${i}`, email: i % 2 === 0 ? raceEmail : raceEmail.toUpperCase() }),
    })));
    const created = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    assert.equal(created.length, 1, `exactly one concurrent request should win: ${responses.map((r) => r.status).join(',')}`);
    assert.equal(conflicts.length, 9, `all others should be 409: ${responses.map((r) => r.status).join(',')}`);
    for (const r of conflicts) assert.equal(r.json?.code, 'EMAIL_TAKEN');
    const count = readUsers(server.dbPath).filter((u) => u.email === raceEmail).length;
    assert.equal(count, 1);
  });
});

test('uncaught exceptions return the unified 500 payload without leaking internals', async () => {
  await withServer(async (server) => {
    const res = await request(server.baseUrl, '/api/_boom');
    assert.equal(res.status, 500, res.text);
    assert.deepEqual(Object.keys(res.json).sort(), ['code', 'message']);
    assert.equal(res.json.code, 'INTERNAL_ERROR');
    assert.equal(res.json.message, 'Internal server error');
    assert.ok(!res.text.includes('boom'));
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200);
    const afterBoom = await request(server.baseUrl, '/api/users', { method: 'POST', json: validPayload() });
    assert.equal(afterBoom.status, 201, afterBoom.text);
  });
});
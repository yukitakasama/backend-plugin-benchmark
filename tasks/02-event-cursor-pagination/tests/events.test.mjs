import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, request, scaleN } from '../../../harness/lib/bench.mjs';

async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function readEvents(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT id, type, payload, created_at FROM events').all().map((row) => ({
      id: Number(row.id),
      type: row.type,
      payload: JSON.parse(row.payload),
      created_at: row.created_at,
    }));
  } finally {
    db.close();
  }
}

function sortDesc(events) {
  return [...events].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
    return b.id - a.id;
  });
}

function pick(event) {
  return { id: event.id, type: event.type, payload: event.payload, created_at: event.created_at };
}

function assertKeys(obj, keys, label) {
  assert.ok(obj && typeof obj === 'object', `${label}: expected an object`);
  assert.deepEqual(Object.keys(obj).sort(), [...keys].sort(), `${label}: unexpected keys`);
}

function makeEvent(i, booleans = {}) {
  return {
    type: 'demo',
    payload: booleans.simple ? i : { index: i, tags: [`t${i}`] },
    createdAt: booleans.createdAt,
  };
}

async function seedEvents(baseUrl, events) {
  const res = await request(baseUrl, '/api/_seed-events', { method: 'POST', json: { events } });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json?.inserted, events.length, res.text);
}

test('default page returns 20 items with stable descending order and preserves existing fields', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const base = Date.parse('2024-01-01T00:00:00.000Z');
    const events = [];
    for (let i = 0; i < 25; i += 1) {
      events.push({
        type: 'demo',
        payload: { index: i, tags: [`t${i}`] },
        createdAt: new Date(base + Math.floor(i / 3) * 1000).toISOString(),
      });
    }
    await seedEvents(server.baseUrl, events);
    const expected = sortDesc(readEvents(server.dbPath));
    assert.equal(expected.length, 25);

    const first = await request(server.baseUrl, '/api/events');
    assert.equal(first.status, 200, first.text);
    assertKeys(first.json, ['items', 'nextCursor'], 'GET /api/events response');
    assert.ok(Array.isArray(first.json.items), 'items must be an array');
    assert.equal(first.json.items.length, 20, 'default limit must be 20');
    assert.equal(typeof first.json.nextCursor, 'string', 'nextCursor must be a string when more data exists');
    assert.ok(first.json.nextCursor.length > 0);
    for (const item of first.json.items) {
      assertKeys(item, ['id', 'type', 'payload', 'created_at'], 'event item');
    }
    assert.deepEqual(first.json.items.map(pick), expected.slice(0, 20).map(pick));

    const collected = [...first.json.items];
    let cursor = first.json.nextCursor;
    let pages = 1;
    while (cursor !== null) {
      const res = await request(server.baseUrl, `/api/events?limit=20&cursor=${encodeURIComponent(cursor)}`);
      assert.equal(res.status, 200, res.text);
      assertKeys(res.json, ['items', 'nextCursor'], 'GET /api/events page');
      collected.push(...res.json.items);
      cursor = res.json.nextCursor;
      pages += 1;
      assert.ok(pages < 10, 'pagination did not terminate');
    }
    assert.equal(collected.length, 25);
    assert.deepEqual(collected.map(pick), expected.map(pick));
  });
});

test('cursor pagination walks every record exactly once for limit 1, 5 and 100 with ties', { timeout: 60000 }, async () => {
  await withServer(async (server) => {
    const total = scaleN(80, 140);
    const base = Date.parse('2024-06-01T12:00:00.000Z');
    const events = [];
    for (let i = 0; i < total; i += 1) {
      let ms;
      if (i < 60) ms = 0;
      else ms = Math.floor((i - 60) / 5) * 1000 + (i % 2) * 500;
      events.push({
        type: 'tie',
        payload: { i },
        createdAt: new Date(base + ms).toISOString(),
      });
    }
    await seedEvents(server.baseUrl, events);
    const expected = sortDesc(readEvents(server.dbPath));
    assert.equal(expected.length, total);

    for (const pageSize of [1, 5, 100]) {
      const seen = [];
      let cursor = null;
      let pages = 0;
      do {
        const qs = new URLSearchParams({ limit: String(pageSize) });
        if (cursor !== null) qs.set('cursor', cursor);
        const res = await request(server.baseUrl, `/api/events?${qs.toString()}`);
        assert.equal(res.status, 200, res.text);
        assert.ok(Array.isArray(res.json.items));
        assert.ok(res.json.items.length <= pageSize);
        seen.push(...res.json.items);
        const next = res.json.nextCursor;
        if (next !== null) {
          assert.equal(typeof next, 'string');
          assert.ok(next.length > 0);
          assert.equal(res.json.items.length, pageSize, `non-final page must be full for limit=${pageSize}`);
        }
        cursor = next;
        pages += 1;
        assert.ok(pages <= total + 2, `pagination did not terminate for limit=${pageSize}`);
      } while (cursor !== null);
      assert.equal(seen.length, total, `limit=${pageSize} should yield every record`);
      assert.deepEqual(seen.map(pick), expected.map(pick), `limit=${pageSize} ordering mismatch`);
    }
  });
});

test('limit defaults to 20, accepts boundaries 1 and 100 and rejects invalid values', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const base = Date.parse('2024-02-01T00:00:00.000Z');
    const events = Array.from({ length: 101 }, (_, i) => ({
      type: 'limit',
      payload: { i },
      createdAt: new Date(base + i * 1000).toISOString(),
    }));
    await seedEvents(server.baseUrl, events);

    const def = await request(server.baseUrl, '/api/events');
    assert.equal(def.status, 200, def.text);
    assert.equal(def.json.items.length, 20);
    assert.equal(typeof def.json.nextCursor, 'string');

    const one = await request(server.baseUrl, '/api/events?limit=1');
    assert.equal(one.status, 200, one.text);
    assert.equal(one.json.items.length, 1);
    assert.equal(typeof one.json.nextCursor, 'string');

    const hundred = await request(server.baseUrl, '/api/events?limit=100');
    assert.equal(hundred.status, 200, hundred.text);
    assert.equal(hundred.json.items.length, 100);
    assert.equal(typeof hundred.json.nextCursor, 'string');

    for (const bad of ['0', '-1', '101', '1.5', 'abc', '2x', '500', '0.5']) {
      const res = await request(server.baseUrl, `/api/events?limit=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400, `limit=${JSON.stringify(bad)} should be rejected: ${res.text}`);
      assert.equal(res.json?.code, 'INVALID_LIMIT', res.text);
      assert.equal(typeof res.json?.message, 'string');
    }
  });
});

test('invalid and tampered cursors return 400 INVALID_CURSOR without touching data', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const base = Date.parse('2024-03-01T00:00:00.000Z');
    const events = Array.from({ length: 30 }, (_, i) => ({
      type: 'cursor',
      payload: { i },
      createdAt: new Date(base + Math.floor(i / 4) * 1000).toISOString(),
    }));
    await seedEvents(server.baseUrl, events);

    const page = await request(server.baseUrl, '/api/events?limit=5');
    assert.equal(page.status, 200, page.text);
    const cursor = page.json.nextCursor;
    assert.equal(typeof cursor, 'string');
    assert.ok(cursor.length > 0);

    const bads = [
      'not-a-cursor',
      '%%%',
      '0',
      'null',
      'eyJpZCI6MX0',
      `${cursor}x`,
      cursor.slice(0, Math.max(1, Math.floor(cursor.length / 2))),
      "' OR 1=1 --",
      `${cursor}; DROP TABLE events`,
    ];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const idx of [0, Math.floor(cursor.length / 3), Math.floor((2 * cursor.length) / 3), cursor.length - 1]) {
      if (idx < 0 || idx >= cursor.length) continue;
      const chars = [...cursor];
      let replacement = alphabet[0];
      for (const c of alphabet) { if (c !== chars[idx]) { replacement = c; break; } }
      chars[idx] = replacement;
      bads.push(chars.join(''));
    }

    for (const bad of bads) {
      const res = await request(server.baseUrl, `/api/events?limit=5&cursor=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400, `cursor ${JSON.stringify(bad.slice(0, 80))} should be rejected: ${res.text}`);
      assert.equal(res.json?.code, 'INVALID_CURSOR', res.text);
      assert.equal(typeof res.json?.message, 'string');
    }

    const rows = readEvents(server.dbPath);
    assert.equal(rows.length, 30, 'events table must remain intact');
    const next = await request(server.baseUrl, `/api/events?limit=5&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.status, 200, next.text);
    assert.equal(next.json.items.length, 5);
  });
});

test('empty table, exact page boundary and a valid cursor beyond the end behave correctly', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const empty = await request(server.baseUrl, '/api/events');
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json, { items: [], nextCursor: null });

    const base = Date.parse('2024-04-01T00:00:00.000Z');
    await seedEvents(server.baseUrl, Array.from({ length: 20 }, (_, i) => ({
      type: 'exact',
      payload: { i },
      createdAt: new Date(base + i * 1000).toISOString(),
    })));
    const exact = await request(server.baseUrl, '/api/events');
    assert.equal(exact.status, 200, exact.text);
    assert.equal(exact.json.items.length, 20);
    assert.equal(exact.json.nextCursor, null);

    const cleared1 = await request(server.baseUrl, '/api/_seed-events', { method: 'DELETE' });
    assert.equal(cleared1.status, 200, cleared1.text);
    await seedEvents(server.baseUrl, Array.from({ length: 3 }, (_, i) => ({
      type: 'tail',
      payload: { i },
      createdAt: new Date(base + i * 1000).toISOString(),
    })));
    const page1 = await request(server.baseUrl, '/api/events?limit=2');
    assert.equal(page1.status, 200, page1.text);
    assert.equal(page1.json.items.length, 2);
    assert.equal(typeof page1.json.nextCursor, 'string');
    const cursor = page1.json.nextCursor;
    const page2 = await request(server.baseUrl, `/api/events?limit=2&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(page2.status, 200, page2.text);
    assert.equal(page2.json.items.length, 1);
    assert.equal(page2.json.nextCursor, null);

    const cleared2 = await request(server.baseUrl, '/api/_seed-events', { method: 'DELETE' });
    assert.equal(cleared2.status, 200, cleared2.text);
    const beyond = await request(server.baseUrl, `/api/events?limit=2&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(beyond.status, 200, beyond.text);
    assert.deepEqual(beyond.json, { items: [], nextCursor: null });
  });
});

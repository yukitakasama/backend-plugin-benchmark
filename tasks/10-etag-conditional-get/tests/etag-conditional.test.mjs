import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, request } from '../../../harness/lib/bench.mjs';

async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

function insertProducts(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    const stmt = db.prepare('INSERT INTO products (id, name, price_cents, visibility) VALUES (?, ?, ?, ?)');
    stmt.run(1, 'Public One', 1000, 'public');
    stmt.run(2, 'Public Two', 2000, 'public');
    stmt.run(3, 'Private One', 3000, 'private');
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

function weakEq(a, b) {
  return String(a).replace(/^W\//, '') === String(b).replace(/^W\//, '');
}

function assertEtagValue(tag, label = 'ETag') {
  assert.equal(typeof tag, 'string', `${label} must be present`);
  assert.match(tag, /^(?:W\/)?"[^"]+"$/, `${label} must be a quoted HTTP entity-tag: ${tag}`);
}

function product(res) {
  return { id: res.json.id, name: res.json.name, priceCents: res.json.priceCents, visibility: res.json.visibility };
}

test('GET returns the product JSON with ETag and visibility-based Cache-Control', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const pub = await request(server.baseUrl, '/api/products/1');
    assert.equal(pub.status, 200, pub.text);
    assert.deepEqual(product(pub), { id: 1, name: 'Public One', priceCents: 1000, visibility: 'public' });
    assertEtagValue(pub.headers.etag);
    const publicCache = String(pub.headers['cache-control'] ?? '');
    assert.match(publicCache, /(?:^|,)\s*public\b/i, 'public product must have public Cache-Control');
    assert.match(publicCache, /max-age=60\b/i, 'public product must have max-age=60');
    assert.doesNotMatch(publicCache, /no-store/i);

    const priv = await request(server.baseUrl, '/api/products/3');
    assert.equal(priv.status, 200, priv.text);
    assert.deepEqual(product(priv), { id: 3, name: 'Private One', priceCents: 3000, visibility: 'private' });
    assertEtagValue(priv.headers.etag);
    const privateCache = String(priv.headers['cache-control'] ?? '');
    assert.match(privateCache, /(?:^|,)\s*private\b/i, 'private product must have private Cache-Control');
    assert.match(privateCache, /no-store\b/i, 'private product must have no-store');
    assert.doesNotMatch(privateCache, /max-age/i);
    assert.doesNotMatch(privateCache, /(?:^|,)\s*public\b/i);
  });
});

test('If-None-Match supports weak comparison, multiple values, whitespace and wildcard', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const initial = await request(server.baseUrl, '/api/products/1');
    assert.equal(initial.status, 200, initial.text);
    const etag = initial.headers.etag;
    assertEtagValue(etag);
    const opaque = etag.replace(/^W\//, '');
    const weak = `W/${opaque}`;
    const matching = [
      etag,
      opaque,
      weak,
      '*',
      `"nope", ${etag}, "also-nope"`,
      `  "nope" ,   ${etag}   `,
      `W/"nope", W/${opaque}`,
    ];
    for (const value of matching) {
      const res = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': value } });
      assert.equal(res.status, 304, `If-None-Match: ${value} should return 304, got ${res.status}: ${res.text}`);
      assert.equal(res.text, '', '304 must not include a response body');
      assertEtagValue(res.headers.etag, '304 ETag');
      assert.ok(weakEq(res.headers.etag, etag), `304 ETag should match ${etag}, got ${res.headers.etag}`);
    }
    const nonMatching = ['"definitely-not-it"', 'W/"definitely-not-it"', ',,,', 'W/', '"unterminated', 'W/"x", garbage'];
    for (const value of nonMatching) {
      const res = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': value } });
      assert.equal(res.status, 200, `If-None-Match: ${JSON.stringify(value)} should not match: ${res.text}`);
      assert.deepEqual(product(res), { id: 1, name: 'Public One', priceCents: 1000, visibility: 'public' });
      assert.equal(res.headers.etag, etag, 'a 200 response must carry the current ETag');
    }
  });
});

test('404, 400 and 500 responses never expose a reusable ETag', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const checks = [
      { path: '/api/products/999', init: {}, status: 404 },
      { path: '/api/products/999', init: { headers: { 'if-none-match': '*' } }, status: 404 },
      { path: '/api/products/abc', init: {}, status: 400 },
      { path: '/api/products/0', init: {}, status: 400 },
      { path: '/api/_boom', init: {}, status: 500 },
      { path: '/api/products/999', init: { method: 'PUT', json: { name: 'Ghost' } }, status: 404 },
      { path: '/api/products/1', init: { method: 'PUT', json: {} }, status: 400 },
      { path: '/api/products/1', init: { method: 'PUT', json: { priceCents: -1 } }, status: 400 },
      { path: '/api/products/1', init: { method: 'PUT', headers: { 'content-type': 'application/json' }, rawBody: '{"name":' }, status: 400 },
    ];
    for (const check of checks) {
      const res = await request(server.baseUrl, check.path, check.init);
      assert.equal(res.status, check.status, `${check.path} ${JSON.stringify(check.init)} -> ${res.status}: ${res.text}`);
      assert.equal(res.headers.etag, undefined, `error response must not carry ETag: ${check.path} ${JSON.stringify(check.init)}`);
    }
    const wildcardMissing = await request(server.baseUrl, '/api/products/999', { headers: { 'if-none-match': '*' } });
    assert.equal(wildcardMissing.status, 404, 'wildcard on a missing resource must stay 404');
    assert.equal(wildcardMissing.text.includes('304'), false);
    assert.equal(wildcardMissing.headers.etag, undefined);
  });
});

test('writes immediately change ETag and updated visibility changes Cache-Control', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const first = await request(server.baseUrl, '/api/products/1');
    assert.equal(first.status, 200, first.text);
    const etag1 = first.headers.etag;

    const put1 = await request(server.baseUrl, '/api/products/1', { method: 'PUT', json: { name: 'Public One Updated', priceCents: 1500 } });
    assert.equal(put1.status, 200, put1.text);
    assert.deepEqual(product(put1), { id: 1, name: 'Public One Updated', priceCents: 1500, visibility: 'public' });

    const second = await request(server.baseUrl, '/api/products/1');
    assert.equal(second.status, 200, second.text);
    assert.notEqual(second.headers.etag, etag1, 'ETag must change after the resource is updated');
    assertEtagValue(second.headers.etag);
    assert.deepEqual(product(second), { id: 1, name: 'Public One Updated', priceCents: 1500, visibility: 'public' });
    assert.match(String(second.headers['cache-control']), /max-age=60/);

    const stale = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': etag1 } });
    assert.equal(stale.status, 200, 'pre-update ETag must not validate the new content');
    assert.deepEqual(product(stale), product(second));
    assert.equal(stale.headers.etag, second.headers.etag);

    const fresh = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': second.headers.etag } });
    assert.equal(fresh.status, 304, fresh.text);
    assert.equal(fresh.text, '');

    const put2 = await request(server.baseUrl, '/api/products/1', { method: 'PUT', json: { visibility: 'private' } });
    assert.equal(put2.status, 200, put2.text);
    assert.deepEqual(product(put2), { id: 1, name: 'Public One Updated', priceCents: 1500, visibility: 'private' });
    const third = await request(server.baseUrl, '/api/products/1');
    assert.equal(third.status, 200, third.text);
    assert.notEqual(third.headers.etag, second.headers.etag, 'ETag must change when visibility changes');
    const privateCache = String(third.headers['cache-control'] ?? '');
    assert.match(privateCache, /private\b/i);
    assert.match(privateCache, /no-store\b/i);
    const stale2 = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': second.headers.etag } });
    assert.equal(stale2.status, 200, 'old ETag must be stale after visibility change');
    assert.equal(stale2.headers.etag, third.headers.etag);
    const fresh2 = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': third.headers.etag } });
    assert.equal(fresh2.status, 304);
    assert.equal(fresh2.text, '');

    const put3 = await request(server.baseUrl, '/api/products/1', { method: 'PUT', json: { priceCents: 1600 } });
    assert.equal(put3.status, 200, put3.text);
    const fourth = await request(server.baseUrl, '/api/products/1');
    assert.equal(fourth.status, 200, fourth.text);
    assert.notEqual(fourth.headers.etag, third.headers.etag, 'ETag must change after a price update');
    assert.equal(fourth.json.priceCents, 1600);
  });
});

test('only GET and HEAD use conditional caching', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const initial = await request(server.baseUrl, '/api/products/1');
    assert.equal(initial.status, 200, initial.text);
    const etag = initial.headers.etag;
    const put = await request(server.baseUrl, '/api/products/1', {
      method: 'PUT',
      headers: { 'if-none-match': '*' },
      json: { priceCents: 4321 },
    });
    assert.equal(put.status, 200, `PUT must not be answered with 304: ${put.status} ${put.text}`);
    assert.equal(put.json.priceCents, 4321);
    const after = await request(server.baseUrl, '/api/products/1');
    assert.equal(after.status, 200, after.text);
    assert.equal(after.json.priceCents, 4321);
    assert.notEqual(after.headers.etag, etag);
    for (const method of ['POST', 'DELETE', 'PATCH']) {
      const res = await request(server.baseUrl, '/api/products/1', { method, headers: { 'if-none-match': '*' } });
      assert.notEqual(res.status, 304, `${method} must not use conditional caching`);
    }
  });
});

test('HEAD mirrors GET caching headers without a body', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const get = await request(server.baseUrl, '/api/products/1');
    assert.equal(get.status, 200, get.text);
    const etag = get.headers.etag;
    const head = await request(server.baseUrl, '/api/products/1', { method: 'HEAD' });
    assert.equal(head.status, 200, head.text);
    assert.equal(head.text, '', 'HEAD must not return a body');
    assertEtagValue(head.headers.etag);
    assert.ok(weakEq(head.headers.etag, etag), 'HEAD ETag should match GET ETag');
    assert.match(String(head.headers['cache-control']), /max-age=60/);

    const head304 = await request(server.baseUrl, '/api/products/1', { method: 'HEAD', headers: { 'if-none-match': etag } });
    assert.equal(head304.status, 304, head304.text);
    assert.equal(head304.text, '');
    assertEtagValue(head304.headers.etag, 'HEAD 304 ETag');

    const headMissing = await request(server.baseUrl, '/api/products/999', { method: 'HEAD' });
    assert.equal(headMissing.status, 404);
    assert.equal(headMissing.text, '', 'HEAD 404 must not return a body');
    assert.equal(headMissing.headers.etag, undefined);

    const privHead = await request(server.baseUrl, '/api/products/3', { method: 'HEAD' });
    assert.equal(privHead.status, 200);
    assert.equal(privHead.text, '');
    assertEtagValue(privHead.headers.etag);
    const privateCache = String(privHead.headers['cache-control'] ?? '');
    assert.match(privateCache, /private\b/);
    assert.match(privateCache, /no-store\b/);
  });
});

test('ETags are resource-specific and do not validate a different resource', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const a = await request(server.baseUrl, '/api/products/1');
    const b = await request(server.baseUrl, '/api/products/2');
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assertEtagValue(a.headers.etag);
    assertEtagValue(b.headers.etag);
    assert.notEqual(a.headers.etag, b.headers.etag, 'different resources must not share an ETag');

    const cross = await request(server.baseUrl, '/api/products/2', { headers: { 'if-none-match': a.headers.etag } });
    assert.equal(cross.status, 200, 'product 1 ETag must not validate product 2');
    assert.deepEqual(product(cross), { id: 2, name: 'Public Two', priceCents: 2000, visibility: 'public' });
    assert.equal(cross.headers.etag, b.headers.etag);

    const cross2 = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': b.headers.etag } });
    assert.equal(cross2.status, 200, 'product 2 ETag must not validate product 1');
    assert.deepEqual(product(cross2), { id: 1, name: 'Public One', priceCents: 1000, visibility: 'public' });
  });
});

test('concurrent reads and writes never return an ETag inconsistent with the response body', { timeout: 60000 }, async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const observed = new Map();
    function record(res) {
      if (res.status !== 200) return;
      assertEtagValue(res.headers.etag);
      const body = res.text;
      if (observed.has(res.headers.etag)) {
        assert.equal(observed.get(res.headers.etag), body, `ETag ${res.headers.etag} was returned with two different bodies`);
      } else {
        observed.set(res.headers.etag, body);
      }
    }
    const reads = await Promise.all(Array.from({ length: 20 }, () => request(server.baseUrl, '/api/products/1')));
    for (const res of reads) {
      assert.equal(res.status, 200, res.text);
      record(res);
    }
    const initialTag = reads[0].headers.etag;
    for (const res of reads) assert.equal(res.headers.etag, initialTag, 'concurrent identical reads must share an ETag');

    const tasks = [];
    for (let i = 0; i < 15; i += 1) {
      tasks.push((async () => {
        const res = await request(server.baseUrl, '/api/products/1');
        assert.equal(res.status, 200, res.text);
        record(res);
        return res;
      })());
      tasks.push((async () => {
        const res = await request(server.baseUrl, '/api/products/1', { method: 'PUT', json: { name: `Concurrent ${i}`, priceCents: 5000 + i } });
        assert.equal(res.status, 200, res.text);
        return res;
      })());
      tasks.push((async () => {
        const res = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': initialTag } });
        assert.ok(res.status === 200 || res.status === 304, `conditional GET during writes returned ${res.status}`);
        if (res.status === 304) {
          assert.equal(res.text, '', '304 must not return a body');
          assertEtagValue(res.headers.etag);
        } else {
          record(res);
        }
        return res;
      })());
    }
    await Promise.all(tasks);

    const finalPut = await request(server.baseUrl, '/api/products/1', { method: 'PUT', json: { name: 'Final State', priceCents: 7777 } });
    assert.equal(finalPut.status, 200, finalPut.text);
    const finalGet = await request(server.baseUrl, '/api/products/1');
    assert.equal(finalGet.status, 200, finalGet.text);
    assert.equal(finalGet.json.name, 'Final State');
    assert.equal(finalGet.json.priceCents, 7777);
    record(finalGet);
    assert.notEqual(finalGet.headers.etag, initialTag, 'final content must have a new ETag');
    const finalAgain = await request(server.baseUrl, '/api/products/1');
    assert.equal(finalAgain.status, 200, finalAgain.text);
    assert.equal(finalAgain.headers.etag, finalGet.headers.etag, 'quiescent reads must be stable');
    assert.equal(finalAgain.text, finalGet.text);

    const stale = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': initialTag } });
    assert.equal(stale.status, 200, 'stale ETag must not return 304 after the final write');
    assert.equal(stale.headers.etag, finalGet.headers.etag);
    record(stale);
    const fresh = await request(server.baseUrl, '/api/products/1', { headers: { 'if-none-match': finalGet.headers.etag } });
    assert.equal(fresh.status, 304, fresh.text);
    assert.equal(fresh.text, '');
  });
});

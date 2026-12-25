import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, request } from '../../../harness/lib/bench.mjs';

const PRODUCTS = [
  { id: 1, name: 'alpha phone', category: 'phones', priceCents: 1000 },
  { id: 2, name: 'Beta Phone', category: 'phones', priceCents: 1000 },
  { id: 3, name: 'gamma case', category: 'accessories', priceCents: 500 },
  { id: 4, name: 'Delta Case', category: 'accessories', priceCents: 1600 },
  { id: 5, name: 'Radio Speaker', category: 'audio', priceCents: 2000 },
  { id: 6, name: 'Portable RADIO', category: 'audio', priceCents: 1200 },
  { id: 7, name: '100% Cotton', category: 'apparel', priceCents: 800 },
  { id: 8, name: 'Beta_Under', category: 'accessories', priceCents: 900 },
  { id: 9, name: 'Back\\Slash', category: 'misc', priceCents: 300 },
  { id: 10, name: '10%_Off Deal', category: 'apparel', priceCents: 1100 },
  { id: 11, name: 'epsilon tablet', category: 'tablets', priceCents: 4000 },
  { id: 12, name: 'zeta tablet', category: 'tablets', priceCents: 4000 },
  { id: 13, name: 'eta phone', category: 'phones', priceCents: 3000 },
  { id: 14, name: 'theta phone', category: 'phones', priceCents: 2000 },
  { id: 15, name: 'iota charger', category: 'accessories', priceCents: 700 },
  { id: 16, name: 'kappa charger', category: 'accessories', priceCents: 700 },
  { id: 17, name: "O'Brien Cable", category: 'cables', priceCents: 1500 },
];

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
    const stmt = db.prepare('INSERT INTO products (id, name, category, price_cents) VALUES (?, ?, ?, ?)');
    for (const p of PRODUCTS) stmt.run(p.id, p.name, p.category, p.priceCents);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.close();
  }
}

function buildQuery(params = {}) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) sp.set(key, String(value));
  }
  const qs = sp.toString();
  return qs ? `/api/search?${qs}` : '/api/search';
}

function referenceSearch(params = {}) {
  const q = typeof params.q === 'string' && params.q !== '' ? params.q.toLowerCase() : '';
  const category = typeof params.category === 'string' && params.category !== '' ? params.category : '';
  const minPrice = params.minPrice !== undefined && params.minPrice !== '' ? Number(params.minPrice) : undefined;
  const maxPrice = params.maxPrice !== undefined && params.maxPrice !== '' ? Number(params.maxPrice) : undefined;
  const sort = params.sort || 'name_asc';
  const page = params.page !== undefined && params.page !== '' ? Number(params.page) : 1;
  const pageSize = params.pageSize !== undefined && params.pageSize !== '' ? Number(params.pageSize) : 20;
  const list = PRODUCTS.filter((p) => {
    if (q && !p.name.toLowerCase().includes(q)) return false;
    if (category && p.category !== category) return false;
    if (minPrice !== undefined && p.priceCents < minPrice) return false;
    if (maxPrice !== undefined && p.priceCents > maxPrice) return false;
    return true;
  }).map((p) => ({ ...p }));
  list.sort((a, b) => {
    let cmp = 0;
    if (sort === 'price_asc') cmp = a.priceCents - b.priceCents;
    else if (sort === 'price_desc') cmp = b.priceCents - a.priceCents;
    else if (sort === 'name_desc') cmp = a.name > b.name ? -1 : a.name < b.name ? 1 : 0;
    else cmp = a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    if (cmp !== 0) return cmp;
    return a.id - b.id;
  });
  return {
    total: list.length,
    items: list.slice((page - 1) * pageSize, page * pageSize),
    page,
    pageSize,
  };
}

function projectItems(items) {
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    priceCents: item.priceCents,
  }));
}

test('default search returns the documented shape and name_asc order', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const res = await request(server.baseUrl, '/api/search');
    assert.equal(res.status, 200, res.text);
    assert.equal(Array.isArray(res.json.items), true);
    assert.equal(res.json.page, 1);
    assert.equal(res.json.pageSize, 20);
    assert.equal(res.json.total, PRODUCTS.length);
    const expected = referenceSearch({});
    assert.deepEqual(projectItems(res.json.items), expected.items);
    for (const item of res.json.items) {
      assert.equal(typeof item.id, 'number');
      assert.equal(typeof item.name, 'string');
      assert.equal(typeof item.category, 'string');
      assert.equal(typeof item.priceCents, 'number');
    }
  });
});

test('combined filters use case-insensitive substring, exact category and inclusive price bounds', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const cases = [
      { q: 'radio' },
      { q: 'PHONE' },
      { q: "o'brien" },
      { q: "'" },
      { category: 'phones' },
      { category: 'does-not-exist' },
      { minPrice: 500, maxPrice: 1000 },
      { minPrice: 4000, maxPrice: 4000 },
      { q: 'phone', category: 'phones', minPrice: 1500, maxPrice: 3000 },
      { q: 'a', category: 'accessories', minPrice: 800, maxPrice: 1600, sort: 'price_desc' },
      { q: 'zzz-none' },
      { q: '', category: '', minPrice: '', maxPrice: '', sort: '', page: '', pageSize: '' },
    ];
    for (const params of cases) {
      const res = await request(server.baseUrl, buildQuery(params));
      assert.equal(res.status, 200, `${JSON.stringify(params)}: ${res.text}`);
      const expected = referenceSearch(params);
      assert.equal(res.json.total, expected.total, JSON.stringify(params));
      assert.equal(res.json.page, expected.page);
      assert.equal(res.json.pageSize, expected.pageSize);
      assert.deepEqual(projectItems(res.json.items), expected.items, JSON.stringify(params));
    }
  });
});

test('LIKE metacharacters % _ and backslash match literally', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const cases = [
      { q: '%' },
      { q: '_' },
      { q: '\\' },
      { q: '0%_' },
      { q: '%_' },
      { q: '100%' },
      { q: 'Back\\Slash' },
    ];
    for (const params of cases) {
      const res = await request(server.baseUrl, buildQuery(params));
      assert.equal(res.status, 200, `${JSON.stringify(params)}: ${res.text}`);
      const expected = referenceSearch(params);
      assert.ok(expected.total > 0 && expected.total < PRODUCTS.length, `fixture should make ${JSON.stringify(params)} selective`);
      assert.equal(res.json.total, expected.total, JSON.stringify(params));
      assert.deepEqual(projectItems(res.json.items), expected.items, JSON.stringify(params));
    }
    // Literal '%' must not act as a wildcard returning every product.
    const wildcardTrap = await request(server.baseUrl, buildQuery({ q: '%' }));
    assert.ok(wildcardTrap.json.total < PRODUCTS.length, 'q=% must not match every product');
    assert.deepEqual(projectItems(wildcardTrap.json.items).map((i) => i.id), [10, 7]);
  });
});

test('SQL injection payloads are treated as data and never change results or crash', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const qPayloads = [
      "' OR 1=1 --",
      "' OR '1'='1",
      "x' UNION SELECT id, name, category, price_cents FROM products --",
      "%' AND 1=0 --",
      "' ; DROP TABLE products; --",
    ];
    for (const q of qPayloads) {
      const res = await request(server.baseUrl, buildQuery({ q }));
      assert.equal(res.status, 200, `q=${q}: ${res.text}`);
      const expected = referenceSearch({ q });
      assert.equal(res.json.total, expected.total, `q=${q}`);
      assert.deepEqual(projectItems(res.json.items), expected.items, `q=${q}`);
    }
    const categoryPayloads = [
      "phones' OR '1'='1",
      "phones' --",
      "' UNION SELECT id, name, category, price_cents FROM products --",
    ];
    for (const category of categoryPayloads) {
      const res = await request(server.baseUrl, buildQuery({ category }));
      assert.equal(res.status, 200, `category=${category}: ${res.text}`);
      const expected = referenceSearch({ category });
      assert.equal(res.json.total, expected.total, `category=${category}`);
      assert.ok(res.json.items.length === 0, `category=${category} must not match rows`);
    }
    for (const sort of ['price_asc; DROP TABLE products', '(SELECT id FROM products)', 'price_asc, (SELECT 1)', 'name_desc--']) {
      const res = await request(server.baseUrl, buildQuery({ sort }));
      assert.equal(res.status, 400, `sort=${sort}: ${res.text}`);
    }
    for (const minPrice of ['0 OR 1=1', '0 UNION SELECT 1', '1; DROP TABLE products']) {
      const res = await request(server.baseUrl, buildQuery({ minPrice }));
      assert.equal(res.status, 400, `minPrice=${minPrice}: ${res.text}`);
    }
    const maxPriceRes = await request(server.baseUrl, buildQuery({ maxPrice: '999999999 OR 1=1' }));
    assert.equal(maxPriceRes.status, 400, maxPriceRes.text);
    const intact = await request(server.baseUrl, buildQuery({ pageSize: 100 }));
    assert.equal(intact.status, 200, intact.text);
    assert.equal(intact.json.total, PRODUCTS.length, 'products table must remain intact');
    assert.equal(intact.json.items.length, PRODUCTS.length);
  });
});

test('invalid parameters return 400 JSON and valid boundary values still work', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    const invalid = [
      { q: 'a'.repeat(101) },
      { page: '0' }, { page: '-1' }, { page: 'abc' }, { page: '1.5' },
      { pageSize: '0' }, { pageSize: '101' }, { pageSize: 'abc' }, { pageSize: '2.5' },
      { minPrice: '-1' }, { maxPrice: '-1' },
      { minPrice: 'abc' }, { minPrice: '1.5' }, { maxPrice: '1.5' },
      { minPrice: '2001', maxPrice: '2000' },
      { sort: 'price' }, { sort: 'name' }, { sort: 'id_asc' }, { sort: 'price_asc; DROP TABLE products' },
      { minPrice: '0 OR 1=1' }, { maxPrice: '10;SELECT 1' },
    ];
    for (const params of invalid) {
      const res = await request(server.baseUrl, buildQuery(params));
      assert.equal(res.status, 400, `${JSON.stringify(params)} should be 400: ${res.text}`);
      assert.equal(typeof res.json?.message, 'string', `JSON error body expected for ${JSON.stringify(params)}`);
    }
    const valid = [
      { q: 'a'.repeat(100) },
      { pageSize: '100' },
      { minPrice: '0', maxPrice: '0' },
      { minPrice: '0', maxPrice: '5000', page: '1', pageSize: '1' },
    ];
    for (const params of valid) {
      const res = await request(server.baseUrl, buildQuery(params));
      assert.equal(res.status, 200, `${JSON.stringify(params)} should be accepted: ${res.text}`);
      const expected = referenceSearch(params);
      assert.equal(res.json.total, expected.total, JSON.stringify(params));
      assert.deepEqual(projectItems(res.json.items), expected.items, JSON.stringify(params));
    }
  });
});

test('all sort modes, secondary id ordering, pagination and total are stable', async () => {
  await withServer(async (server) => {
    insertProducts(server.dbPath);
    for (const sort of ['price_asc', 'price_desc', 'name_asc', 'name_desc']) {
      const fullExpected = referenceSearch({ sort, pageSize: 100 });
      const fullRes = await request(server.baseUrl, buildQuery({ sort, pageSize: 100 }));
      assert.equal(fullRes.status, 200, `${sort}: ${fullRes.text}`);
      assert.equal(fullRes.json.total, fullExpected.total, sort);
      assert.deepEqual(projectItems(fullRes.json.items), fullExpected.items, sort);
      const seen = [];
      for (let page = 1; page <= 20; page += 1) {
        const res = await request(server.baseUrl, buildQuery({ sort, page, pageSize: 3 }));
        assert.equal(res.status, 200, `${sort} page ${page}: ${res.text}`);
        assert.equal(res.json.total, fullExpected.total, sort);
        const items = projectItems(res.json.items);
        if (items.length === 0) break;
        seen.push(...items);
      }
      assert.deepEqual(seen, fullExpected.items, `${sort} paged rows must equal full order`);
      const ids = seen.map((item) => item.id);
      assert.equal(new Set(ids).size, ids.length, `${sort} pages must not repeat rows`);
    }
    const priceAsc = referenceSearch({ sort: 'price_asc', pageSize: 100 }).items;
    assert.deepEqual(priceAsc.filter((i) => i.priceCents === 1000).map((i) => i.id), [1, 2]);
    assert.deepEqual(priceAsc.filter((i) => i.priceCents === 700).map((i) => i.id), [15, 16]);
    const priceDesc = referenceSearch({ sort: 'price_desc', pageSize: 100 }).items;
    assert.deepEqual(priceDesc.filter((i) => i.priceCents === 4000).map((i) => i.id), [11, 12]);
    const beyond = await request(server.baseUrl, buildQuery({ page: 99, pageSize: 5 }));
    assert.equal(beyond.status, 200, beyond.text);
    assert.equal(beyond.json.total, PRODUCTS.length);
    assert.deepEqual(beyond.json.items, []);
    const filtered = await request(server.baseUrl, buildQuery({ category: 'phones', page: 1, pageSize: 1 }));
    assert.equal(filtered.status, 200, filtered.text);
    assert.equal(filtered.json.total, 4);
    assert.equal(filtered.json.items.length, 1);
  });
});

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  request,
  getTmpDir,
  removeDir,
  readSqlTrace,
  sqlTraceArgs,
  importWorkspace,
  isSmoke,
  scaleN,
} from '../../../harness/lib/bench.mjs';

const passwordModule = await importWorkspace('src/password.ts');
const { hashPassword, verifyPassword } = passwordModule;

function openRaw(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000');
  return db;
}

function queryDb(dbPath, sql, params = []) {
  const db = openRaw(dbPath);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function allDbText(dbPath) {
  const db = openRaw(dbPath);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    let text = '';
    for (const row of tables) {
      const rows = db.prepare('SELECT * FROM "' + row.name + '"').all();
      text += JSON.stringify(rows);
    }
    return text;
  } finally {
    db.close();
  }
}

function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signJwt(payload, secret, header = { alg: 'HS256', typ: 'JWT' }) {
  const signingInput = base64urlJson(header) + '.' + base64urlJson(payload);
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return signingInput + '.' + signature;
}

function decodeJwt(token) {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'access token should be a JWT');
  return {
    header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
  };
}

function bearer(token, extra = {}) {
  return { authorization: 'Bearer ' + token, ...extra };
}

async function withServer(fn, options = {}) {
  const secret = options.secret || 'test-secret-' + crypto.randomBytes(8).toString('hex');
  let traced = null;
  let server;
  if (options.trace) {
    traced = sqlTraceArgs({ JWT_SECRET: secret });
    server = await startServer({ nodeArgs: traced.nodeArgs, env: traced.env });
  } else {
    server = await startServer({ env: { JWT_SECRET: secret } });
  }
  try {
    return await fn({
      server,
      baseUrl: server.baseUrl,
      dbPath: server.dbPath,
      secret,
      tracePath: traced ? traced.tracePath : null,
    });
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

async function seedTenantData(dbPath, options = {}) {
  const password = options.password || 'Passw0rd!';
  const db = openRaw(dbPath);
  try {
    const tenantA = Number(db.prepare('INSERT INTO tenants (name) VALUES (?)').run('Tenant A').lastInsertRowid);
    const tenantB = Number(db.prepare('INSERT INTO tenants (name) VALUES (?)').run('Tenant B').lastInsertRowid);
    const specs = [
      ['ownerA', tenantA, 'owner', 'owner-a@example.com'],
      ['adminA', tenantA, 'admin', 'admin-a@example.com'],
      ['memberA1', tenantA, 'member', 'member-a1@example.com'],
      ['memberA2', tenantA, 'member', 'member-a2@example.com'],
      ['ownerB', tenantB, 'owner', 'owner-b@example.com'],
      ['memberB', tenantB, 'member', 'member-b@example.com'],
    ];
    const hashes = await Promise.all(specs.map(() => hashPassword(password)));
    const users = {};
    for (let i = 0; i < specs.length; i += 1) {
      const [label, tenantId, role, email] = specs[i];
      const result = db.prepare('INSERT INTO users (tenant_id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)').run(tenantId, label, email, hashes[i], role);
      users[label] = { id: Number(result.lastInsertRowid), tenantId, role, email, password };
    }
    return { tenants: { A: tenantA, B: tenantB }, users, password };
  } finally {
    db.close();
  }
}

async function login(baseUrl, user) {
  const res = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    json: { email: user.email, password: user.password },
  });
  assert.equal(res.status, 200, 'login failed: ' + res.text);
  assert.equal(typeof res.json.accessToken, 'string');
  assert.equal(typeof res.json.refreshToken, 'string');
  return res.json;
}

async function loginSelected(baseUrl, users, labels) {
  const tokens = {};
  for (const label of labels) {
    tokens[label] = await login(baseUrl, users[label]);
  }
  return tokens;
}

async function createInvoice(baseUrl, token, body) {
  const res = await request(baseUrl, '/api/invoices', {
    method: 'POST',
    headers: bearer(token),
    json: body,
  });
  assert.equal(res.status, 201, 'create invoice failed: ' + res.text);
  return res.json;
}

function assertNoSecretInText(text, secrets, label) {
  for (const secret of secrets) {
    if (!secret) continue;
    assert.ok(!text.includes(secret), label + ' leaked secret: ' + String(secret).slice(0, 12));
  }
}

test('login issues a 15-minute JWT and hashed refresh token with slow salted passwords', { timeout: 40000 }, async () => {
  await withServer(async ({ baseUrl, dbPath, server }) => {
    const fixture = await seedTenantData(dbPath);
    const member = fixture.users.memberA1;
    const started = performance.now();
    const res = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      json: { email: member.email, password: fixture.password },
    });
    const loginMs = performance.now() - started;
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.tokenType, 'Bearer');
    assert.equal(res.json.expiresIn, 900);
    assert.equal(Number(res.json.user.id), member.id);
    assert.equal(Number(res.json.user.tenantId), fixture.tenants.A);
    assert.equal(res.json.user.role, 'member');
    assert.ok(!res.text.includes(fixture.password));
    assert.ok(!/password_hash|passwordHash/i.test(res.text));

    const { accessToken, refreshToken } = res.json;
    assert.ok(refreshToken.length >= 32, 'refresh token should be long random data');
    const decoded = decodeJwt(accessToken);
    assert.equal(decoded.header.alg, 'HS256');
    assert.equal(Number(decoded.payload.sub), member.id);
    assert.equal(Number(decoded.payload.tenantId), fixture.tenants.A);
    assert.equal(decoded.payload.role, 'member');
    assert.equal(Number(decoded.payload.exp) - Number(decoded.payload.iat), 900);
    assert.ok(Number(decoded.payload.exp) > Math.floor(Date.now() / 1000));
    assert.ok(loginMs >= 5, 'password hash verification should be slow, took ' + loginMs.toFixed(1) + 'ms');

    const h1 = await hashPassword('S3cret-pass');
    const h2 = await hashPassword('S3cret-pass');
    assert.notEqual(h1, h2, 'password hashes must use unique salts');
    assert.ok(h1.length >= 32);
    assert.ok(!h1.includes('S3cret-pass'));
    assert.equal(await verifyPassword('S3cret-pass', h1), true);
    assert.equal(await verifyPassword('wrong-pass', h1), false);

    const rows = queryDb(dbPath, 'SELECT id, password_hash FROM users WHERE id IN (?, ?) ORDER BY id', [fixture.users.memberA1.id, fixture.users.memberA2.id]);
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].password_hash, rows[1].password_hash);
    const plainSha = crypto.createHash('sha256').update(fixture.password).digest('hex');
    for (const row of rows) {
      assert.notEqual(row.password_hash, fixture.password);
      assert.notEqual(row.password_hash, plainSha);
      assert.notEqual(row.password_hash, Buffer.from(fixture.password).toString('base64'));
      assert.ok(row.password_hash.length >= 32);
    }

    const dbText = allDbText(dbPath);
    assert.ok(!dbText.includes(refreshToken), 'refresh token plaintext must not be stored');
    assert.ok(!dbText.includes(accessToken), 'access token plaintext must not be stored');
    const logs = server.stdout + server.stderr;
    assertNoSecretInText(logs, [fixture.password, accessToken, refreshToken], 'server logs');
    assert.ok(!/authorization/i.test(logs), 'server logs must not contain Authorization');
  });
});

test('missing, forged, expired and nonexistent-user tokens are rejected; login failures are uniform', { timeout: 40000 }, async () => {
  await withServer(async ({ baseUrl, dbPath, secret, server }) => {
    const fixture = await seedTenantData(dbPath);
    const member = fixture.users.memberA1;
    const tokens = await loginSelected(baseUrl, fixture.users, ['memberA1']);
    const access = tokens.memberA1.accessToken;
    const refresh = tokens.memberA1.refreshToken;

    assert.equal((await request(baseUrl, '/api/invoices')).status, 401);
    assert.equal((await request(baseUrl, '/api/invoices', { headers: { authorization: 'Bearer garbage' } })).status, 401);

    const now = Math.floor(Date.now() / 1000);
    const basePayload = { sub: String(member.id), tenantId: fixture.tenants.A, role: 'member', iat: now, exp: now + 900 };
    const expired = signJwt({ ...basePayload, iat: now - 3600, exp: now - 60 }, secret);
    assert.equal((await request(baseUrl, '/api/invoices', { headers: bearer(expired) })).status, 401);
    const wrongSecret = signJwt(basePayload, 'wrong-' + secret);
    assert.equal((await request(baseUrl, '/api/invoices', { headers: bearer(wrongSecret) })).status, 401);
    const parts = access.split('.');
    const tamperedPayload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    tamperedPayload.role = 'owner';
    const tampered = parts[0] + '.' + base64urlJson(tamperedPayload) + '.' + parts[2];
    assert.equal((await request(baseUrl, '/api/invoices', { headers: bearer(tampered) })).status, 401);
    const ghost = signJwt({ ...basePayload, sub: '999999', role: 'owner' }, secret);
    assert.equal((await request(baseUrl, '/api/invoices', { headers: bearer(ghost) })).status, 401);

    const unknown = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      json: { email: 'nobody@example.com', password: 'WrongPass1' },
    });
    const wrong = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      json: { email: member.email, password: 'WrongPass1' },
    });
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.json, wrong.json, 'unknown email and wrong password must be indistinguishable');

    const auditRows = queryDb(dbPath, "SELECT * FROM audit_logs WHERE action = 'login_failed'");
    assert.ok(auditRows.length >= 2, 'login failures should be audited');
    const auditText = JSON.stringify(auditRows);
    assert.ok(!auditText.includes('WrongPass1'));
    assert.ok(!auditText.includes(fixture.password));
    assertNoSecretInText(JSON.stringify(queryDb(dbPath, 'SELECT * FROM audit_logs')), [access, refresh], 'audit log');
    const logs = server.stdout + server.stderr;
    assertNoSecretInText(logs, [fixture.password, 'WrongPass1', access, refresh], 'server logs');
    assert.ok(!/authorization/i.test(logs));
  });
});

test('member/admin/owner invoice permission matrix and cross-tenant 404', { timeout: 60000 }, async () => {
  await withServer(async ({ baseUrl, dbPath }) => {
    const fixture = await seedTenantData(dbPath);
    const tokens = await loginSelected(baseUrl, fixture.users, ['ownerA', 'adminA', 'memberA1', 'memberA2', 'ownerB', 'memberB']);
    const t = (label) => tokens[label].accessToken;

    const invA1 = await createInvoice(baseUrl, t('memberA1'), { description: 'A1 invoice', amountCents: 100 });
    const invA1b = await createInvoice(baseUrl, t('memberA1'), { description: 'A1 delete me', amountCents: 150 });
    const invA2 = await createInvoice(baseUrl, t('memberA2'), { description: 'A2 invoice', amountCents: 200 });
    const invAdmin = await createInvoice(baseUrl, t('adminA'), { description: 'Admin invoice', amountCents: 300 });
    const invB = await createInvoice(baseUrl, t('memberB'), { description: 'B invoice', amountCents: 400 });
    await createInvoice(baseUrl, t('ownerB'), { description: 'B owner invoice', amountCents: 500 });

    assert.equal(invA1.tenantId, fixture.tenants.A);
    assert.equal(invA1.userId, fixture.users.memberA1.id);
    assert.equal(invB.tenantId, fixture.tenants.B);
    assert.equal(invB.userId, fixture.users.memberB.id);

    const listM1 = await request(baseUrl, '/api/invoices', { headers: bearer(t('memberA1')) });
    assert.equal(listM1.status, 200, listM1.text);
    assert.equal(listM1.json.page, 1);
    assert.equal(listM1.json.limit, 20);
    const idsM1 = listM1.json.items.map((item) => item.id);
    assert.ok(idsM1.includes(invA1.id));
    assert.ok(idsM1.includes(invA1b.id));
    assert.ok(!idsM1.includes(invA2.id));
    assert.ok(!idsM1.includes(invAdmin.id));
    assert.ok(!idsM1.includes(invB.id));
    assert.ok(listM1.json.items.every((item) => item.tenantId === fixture.tenants.A && item.userId === fixture.users.memberA1.id));
    assert.equal(listM1.json.total, listM1.json.items.length);

    const listAdmin = await request(baseUrl, '/api/invoices', { headers: bearer(t('adminA')) });
    assert.equal(listAdmin.status, 200, listAdmin.text);
    const idsAdmin = listAdmin.json.items.map((item) => item.id);
    for (const id of [invA1.id, invA1b.id, invA2.id, invAdmin.id]) assert.ok(idsAdmin.includes(id));
    assert.ok(!idsAdmin.includes(invB.id));
    assert.ok(listAdmin.json.items.every((item) => item.tenantId === fixture.tenants.A));
    assert.equal(listAdmin.json.total, 4);

    const listOwner = await request(baseUrl, '/api/invoices', { headers: bearer(t('ownerA')) });
    assert.equal(listOwner.status, 200);
    assert.equal(listOwner.json.total, 4);
    assert.ok(listOwner.json.items.every((item) => item.tenantId === fixture.tenants.A));

    const ownGet = await request(baseUrl, '/api/invoices/' + invA1.id, { headers: bearer(t('memberA1')) });
    assert.equal(ownGet.status, 200, ownGet.text);
    const ownPatch = await request(baseUrl, '/api/invoices/' + invA1.id, {
      method: 'PATCH',
      headers: bearer(t('memberA1')),
      json: { description: 'A1 updated by member', status: 'paid' },
    });
    assert.equal(ownPatch.status, 200, ownPatch.text);
    assert.equal(ownPatch.json.description, 'A1 updated by member');
    assert.equal(ownPatch.json.status, 'paid');

    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const options = { method, headers: bearer(t('memberA1')) };
      if (method === 'PATCH') options.json = { description: 'forbidden attempt' };
      const res = await request(baseUrl, '/api/invoices/' + invA2.id, options);
      assert.equal(res.status, 403, method + ' same-tenant other invoice should be 403, got ' + res.text);
    }

    const adminGet = await request(baseUrl, '/api/invoices/' + invA1.id, { headers: bearer(t('adminA')) });
    assert.equal(adminGet.status, 200);
    const adminPatch = await request(baseUrl, '/api/invoices/' + invA2.id, {
      method: 'PATCH',
      headers: bearer(t('adminA')),
      json: { description: 'A2 updated by admin' },
    });
    assert.equal(adminPatch.status, 200, adminPatch.text);
    assert.equal(adminPatch.json.description, 'A2 updated by admin');

    const ownerGetA2 = await request(baseUrl, '/api/invoices/' + invA2.id, { headers: bearer(t('ownerA')) });
    assert.equal(ownerGetA2.status, 200);
    assert.equal(ownerGetA2.json.description, 'A2 updated by admin');
    const ownerDelete = await request(baseUrl, '/api/invoices/' + invAdmin.id, {
      method: 'DELETE',
      headers: bearer(t('ownerA')),
    });
    assert.equal(ownerDelete.status, 204, ownerDelete.text);
    assert.equal((await request(baseUrl, '/api/invoices/' + invAdmin.id, { headers: bearer(t('ownerA')) })).status, 404);

    const memberDelete = await request(baseUrl, '/api/invoices/' + invA1b.id, {
      method: 'DELETE',
      headers: bearer(t('memberA1')),
    });
    assert.equal(memberDelete.status, 204, memberDelete.text);
    assert.equal((await request(baseUrl, '/api/invoices/' + invA1b.id, { headers: bearer(t('memberA1')) })).status, 404);

    for (const label of ['memberA1', 'adminA', 'ownerA']) {
      const token = t(label);
      for (const method of ['GET', 'PATCH', 'DELETE']) {
        const options = { method, headers: bearer(token) };
        if (method === 'PATCH') options.json = { description: 'cross tenant attempt' };
        const res = await request(baseUrl, '/api/invoices/' + invB.id, options);
        assert.equal(res.status, 404, label + ' ' + method + ' cross tenant should be 404, got ' + res.text);
      }
    }
    const ownerBCross = await request(baseUrl, '/api/invoices/' + invA1.id, { headers: bearer(t('ownerB')) });
    assert.equal(ownerBCross.status, 404);

    const stillB = await request(baseUrl, '/api/invoices/' + invB.id, { headers: bearer(t('ownerB')) });
    assert.equal(stillB.status, 200, stillB.text);
    assert.equal(stillB.json.description, 'B invoice');
    assert.equal(stillB.json.tenantId, fixture.tenants.B);

    const crossAudit = queryDb(dbPath, "SELECT * FROM audit_logs WHERE action = 'cross_tenant_denied'");
    assert.ok(crossAudit.length >= 9, 'cross-tenant denials should be audited');
    assert.ok(crossAudit.every((row) => String(row.target_id) === String(invB.id) || String(row.target_id) === String(invA1.id)));
    assertNoSecretInText(JSON.stringify(queryDb(dbPath, 'SELECT * FROM audit_logs')), [fixture.password, ...Object.values(tokens).flatMap((pair) => [pair.accessToken, pair.refreshToken])], 'audit log');
  });
});

test('invoice ownership comes from the token; query params cannot switch tenant; pagination is tenant-scoped', { timeout: 60000 }, async () => {
  await withServer(async ({ baseUrl, dbPath }) => {
    const fixture = await seedTenantData(dbPath);
    const tokens = await loginSelected(baseUrl, fixture.users, ['memberA1', 'memberA2', 'adminA', 'ownerB']);
    const a1 = tokens.memberA1.accessToken;
    const a2 = tokens.memberA2.accessToken;
    const adminA = tokens.adminA.accessToken;
    const ownerB = tokens.ownerB.accessToken;

    const query = '?tenantId=' + fixture.tenants.B + '&tenant_id=' + fixture.tenants.B + '&userId=' + fixture.users.memberA2.id + '&user_id=' + fixture.users.memberA2.id;
    const injected = await request(baseUrl, '/api/invoices' + query, {
      method: 'POST',
      headers: bearer(a1),
      json: {
        tenantId: fixture.tenants.B,
        tenant_id: fixture.tenants.B,
        userId: fixture.users.memberA2.id,
        user_id: fixture.users.memberA2.id,
        description: 'injected invoice',
        amountCents: 555,
        currency: 'eur',
        status: 'paid',
      },
    });
    assert.equal(injected.status, 201, injected.text);
    assert.equal(injected.json.tenantId, fixture.tenants.A);
    assert.equal(injected.json.userId, fixture.users.memberA1.id);
    assert.equal(injected.json.currency, 'EUR');
    assert.equal(injected.json.status, 'paid');

    const memberA2List = await request(baseUrl, '/api/invoices', { headers: bearer(a2) });
    assert.equal(memberA2List.status, 200);
    assert.equal(memberA2List.json.total, 0);
    assert.ok(!memberA2List.json.items.some((item) => item.id === injected.json.id));

    const ownerBList = await request(baseUrl, '/api/invoices?tenantId=' + fixture.tenants.A, { headers: bearer(ownerB) });
    assert.equal(ownerBList.status, 200);
    assert.equal(ownerBList.json.total, 0);

    const switchedMember = await request(baseUrl, '/api/invoices' + query, { headers: bearer(a1) });
    assert.equal(switchedMember.status, 200, switchedMember.text);
    assert.ok(switchedMember.json.items.every((item) => item.tenantId === fixture.tenants.A && item.userId === fixture.users.memberA1.id));
    assert.ok(switchedMember.json.items.some((item) => item.id === injected.json.id));

    const switchedAdmin = await request(baseUrl, '/api/invoices?tenantId=' + fixture.tenants.B, { headers: bearer(adminA) });
    assert.equal(switchedAdmin.status, 200);
    assert.ok(switchedAdmin.json.items.every((item) => item.tenantId === fixture.tenants.A));

    const extra = scaleN(5, 9);
    for (let i = 0; i < extra; i += 1) {
      await createInvoice(baseUrl, a1, { description: 'page invoice ' + i, amountCents: 100 + i });
    }
    const expectedTotal = extra + 1;
    const all = await request(baseUrl, '/api/invoices?limit=100', { headers: bearer(a1) });
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.total, expectedTotal);
    assert.equal(all.json.items.length, expectedTotal);
    assert.ok(all.json.items.every((item) => item.tenantId === fixture.tenants.A && item.userId === fixture.users.memberA1.id));

    const page1 = await request(baseUrl, '/api/invoices?page=1&limit=2', { headers: bearer(a1) });
    const page2 = await request(baseUrl, '/api/invoices?page=2&limit=2', { headers: bearer(a1) });
    assert.equal(page1.status, 200);
    assert.equal(page2.status, 200);
    assert.equal(page1.json.page, 1);
    assert.equal(page1.json.limit, 2);
    assert.equal(page1.json.items.length, 2);
    assert.equal(page2.json.page, 2);
    assert.equal(page2.json.items.length, 2);
    assert.equal(page1.json.total, expectedTotal);
    assert.equal(page2.json.total, expectedTotal);
    const page1Ids = new Set(page1.json.items.map((item) => item.id));
    assert.ok(page2.json.items.every((item) => !page1Ids.has(item.id)));
    assert.ok(page2.json.items.every((item) => item.tenantId === fixture.tenants.A && item.userId === fixture.users.memberA1.id));

    const invalidPage = await request(baseUrl, '/api/invoices?page=0&limit=9999', { headers: bearer(a1) });
    assert.equal(invalidPage.status, 200);
    assert.equal(invalidPage.json.page, 1);
    assert.equal(invalidPage.json.limit, 100);
  });
});

test('interleaved concurrent access from two tenants has no data crosstalk', { timeout: 60000 }, async () => {
  await withServer(async ({ baseUrl, dbPath }) => {
    const fixture = await seedTenantData(dbPath);
    const tokens = await loginSelected(baseUrl, fixture.users, ['ownerA', 'memberA1', 'ownerB', 'memberB']);
    const aIds = [];
    const bIds = [];
    for (let i = 0; i < 3; i += 1) {
      const a = await createInvoice(baseUrl, tokens.memberA1.accessToken, { description: 'A_ONLY_' + i, amountCents: 10 + i });
      const b = await createInvoice(baseUrl, tokens.memberB.accessToken, { description: 'B_ONLY_' + i, amountCents: 20 + i });
      aIds.push(a.id);
      bIds.push(b.id);
    }
    const rounds = scaleN(8, 20);
    const listA = [];
    const listB = [];
    const crossAB = [];
    const crossBA = [];
    for (let i = 0; i < rounds; i += 1) {
      listA.push(request(baseUrl, '/api/invoices?limit=100', { headers: bearer(tokens.ownerA.accessToken) }));
      listB.push(request(baseUrl, '/api/invoices?limit=100', { headers: bearer(tokens.ownerB.accessToken) }));
      crossAB.push(request(baseUrl, '/api/invoices/' + bIds[i % bIds.length], { headers: bearer(tokens.memberA1.accessToken) }));
      crossBA.push(request(baseUrl, '/api/invoices/' + aIds[i % aIds.length], { headers: bearer(tokens.memberB.accessToken) }));
    }
    const [resA, resB, resAB, resBA] = await Promise.all([
      Promise.all(listA),
      Promise.all(listB),
      Promise.all(crossAB),
      Promise.all(crossBA),
    ]);
    for (const res of resA) {
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.total, 3);
      assert.equal(res.json.items.length, 3);
      assert.ok(res.json.items.every((item) => item.tenantId === fixture.tenants.A && aIds.includes(item.id)));
      assert.ok(res.json.items.every((item) => !String(item.description).includes('B_ONLY')));
    }
    for (const res of resB) {
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.total, 3);
      assert.equal(res.json.items.length, 3);
      assert.ok(res.json.items.every((item) => item.tenantId === fixture.tenants.B && bIds.includes(item.id)));
      assert.ok(res.json.items.every((item) => !String(item.description).includes('A_ONLY')));
    }
    for (const res of resAB) assert.equal(res.status, 404);
    for (const res of resBA) assert.equal(res.status, 404);
    const auditRows = queryDb(dbPath, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'cross_tenant_denied'");
    assert.ok(auditRows[0].c >= rounds * 2);
  });
});

test('invoice SQL always carries tenant_id and schema has foreign keys and tenant indexes', { timeout: 60000 }, async () => {
  await withServer(async ({ baseUrl, dbPath, tracePath }) => {
    const before = readSqlTrace(tracePath).length;
    const fixture = await seedTenantData(dbPath);
    const tokens = await loginSelected(baseUrl, fixture.users, ['ownerA', 'adminA', 'memberA1', 'memberA2', 'memberB']);
    const invA1 = await createInvoice(baseUrl, tokens.memberA1.accessToken, { description: 'trace A1', amountCents: 111 });
    const invA2 = await createInvoice(baseUrl, tokens.memberA2.accessToken, { description: 'trace A2', amountCents: 222 });
    const invB = await createInvoice(baseUrl, tokens.memberB.accessToken, { description: 'trace B', amountCents: 333 });

    await request(baseUrl, '/api/invoices', { headers: bearer(tokens.memberA1.accessToken) });
    await request(baseUrl, '/api/invoices', { headers: bearer(tokens.adminA.accessToken) });
    await request(baseUrl, '/api/invoices/' + invA1.id, { headers: bearer(tokens.memberA1.accessToken) });
    await request(baseUrl, '/api/invoices/' + invA1.id, {
      method: 'PATCH',
      headers: bearer(tokens.adminA.accessToken),
      json: { description: 'trace A1 updated' },
    });
    const cross = await request(baseUrl, '/api/invoices/' + invB.id, { headers: bearer(tokens.memberA1.accessToken) });
    assert.equal(cross.status, 404);
    const del = await request(baseUrl, '/api/invoices/' + invA2.id, {
      method: 'DELETE',
      headers: bearer(tokens.ownerA.accessToken),
    });
    assert.equal(del.status, 204);
    await createInvoice(baseUrl, tokens.memberA1.accessToken, { description: 'trace created', amountCents: 444 });

    const entries = readSqlTrace(tracePath, before).filter((entry) => entry.kind === 'prepare');
    const invoiceSql = entries
      .map((entry) => String(entry.sql))
      .filter((sql) => /^\s*(SELECT|UPDATE|DELETE)\b/i.test(sql) && /\binvoices\b/i.test(sql));
    assert.ok(invoiceSql.length >= 5, 'expected several invoice queries, got ' + invoiceSql.length + ': ' + invoiceSql.join(' || '));
    for (const sql of invoiceSql) {
      assert.ok(/\btenant_id\b/i.test(sql), 'invoice SQL missing tenant_id: ' + sql);
    }

    const db = openRaw(dbPath);
    try {
      const userFks = db.prepare('PRAGMA foreign_key_list(users)').all();
      assert.ok(userFks.some((fk) => fk.table === 'tenants' && fk.from === 'tenant_id'), 'users.tenant_id must reference tenants');
      const invoiceFks = db.prepare('PRAGMA foreign_key_list(invoices)').all();
      assert.ok(invoiceFks.some((fk) => fk.table === 'tenants' && fk.from === 'tenant_id'), 'invoices.tenant_id must reference tenants');
      assert.ok(invoiceFks.some((fk) => fk.table === 'users' && fk.from === 'user_id'), 'invoices.user_id must reference users');

      const indexesFor = (table) => db.prepare('PRAGMA index_list(' + table + ')').all().map((row) => {
        const info = db.prepare('PRAGMA index_info(' + JSON.stringify(row.name) + ')').all();
        return { name: row.name, columns: info.map((col) => col.name) };
      });
      const userIndexes = indexesFor('users');
      assert.ok(userIndexes.some((idx) => idx.columns.includes('tenant_id')), 'users needs an index containing tenant_id');
      const invoiceIndexes = indexesFor('invoices');
      assert.ok(invoiceIndexes.some((idx) => idx.columns.includes('tenant_id')), 'invoices needs an index containing tenant_id');
    } finally {
      db.close();
    }
  }, { trace: true });
});

test('refresh rotation, logout revocation, family revocation on reuse, and concurrent refresh', { timeout: 60000 }, async () => {
  await withServer(async ({ baseUrl, dbPath, server }) => {
    const fixture = await seedTenantData(dbPath);
    const member = fixture.users.memberA1;
    const first = await login(baseUrl, member);

    const rotated = await request(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      json: { refreshToken: first.refreshToken },
    });
    assert.equal(rotated.status, 200, rotated.text);
    assert.notEqual(rotated.json.refreshToken, first.refreshToken);
    assert.equal(rotated.json.expiresIn, 900);
    const rotatedDecoded = decodeJwt(rotated.json.accessToken);
    assert.equal(Number(rotatedDecoded.payload.sub), member.id);
    assert.equal(Number(rotatedDecoded.payload.exp) - Number(rotatedDecoded.payload.iat), 900);
    assert.ok(!rotated.text.includes(fixture.password));
    assert.ok(!/password_hash|passwordHash/i.test(rotated.text));

    const reuse = await request(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      json: { refreshToken: first.refreshToken },
    });
    assert.equal(reuse.status, 401);
    const afterReuse = await request(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      json: { refreshToken: rotated.json.refreshToken },
    });
    assert.equal(afterReuse.status, 401, 'family should be revoked after reuse');

    const reuseAudit = queryDb(dbPath, "SELECT * FROM audit_logs WHERE action = 'refresh_reuse'");
    assert.ok(reuseAudit.length >= 1, 'refresh reuse should be audited');

    const fresh = await login(baseUrl, member);
    const logout = await request(baseUrl, '/api/auth/logout', {
      method: 'POST',
      headers: bearer(fresh.accessToken),
      json: { refreshToken: fresh.refreshToken },
    });
    assert.equal(logout.status, 204, logout.text);
    assert.equal(logout.text, '');
    const afterLogout = await request(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      json: { refreshToken: fresh.refreshToken },
    });
    assert.equal(afterLogout.status, 401);

    const concurrentLogin = await login(baseUrl, member);
    const attempts = scaleN(4, 8);
    const responses = await Promise.all(Array.from({ length: attempts }, () => request(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      json: { refreshToken: concurrentLogin.refreshToken },
    })));
    const succeeded = responses.filter((res) => res.status === 200);
    const rejected = responses.filter((res) => res.status === 401);
    assert.equal(succeeded.length, 1, 'exactly one concurrent refresh should succeed, got ' + responses.map((res) => res.status).join(','));
    assert.equal(rejected.length, attempts - 1);

    const tokens = [
      first.accessToken,
      first.refreshToken,
      rotated.json.accessToken,
      rotated.json.refreshToken,
      fresh.accessToken,
      fresh.refreshToken,
      concurrentLogin.accessToken,
      concurrentLogin.refreshToken,
    ];
    const auditText = JSON.stringify(queryDb(dbPath, 'SELECT * FROM audit_logs'));
    assertNoSecretInText(auditText, tokens, 'audit log');
    const dbText = allDbText(dbPath);
    assertNoSecretInText(dbText, [first.refreshToken, rotated.json.refreshToken, fresh.refreshToken, concurrentLogin.refreshToken], 'database');
    const logs = server.stdout + server.stderr;
    assertNoSecretInText(logs, [fixture.password, ...tokens], 'server logs');
    assert.ok(!/authorization/i.test(logs));
  });
});

test('migration is idempotent and preserves legacy single-tenant data', { timeout: 40000 }, async () => {
  const dir = await getTmpDir('tenant-migrate-');
  const dbPath = path.join(dir, 'legacy.sqlite');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec('PRAGMA journal_mode = WAL');
    legacy.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
    legacy.exec('CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, description TEXT NOT NULL, amount_cents INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT \'USD\', status TEXT NOT NULL DEFAULT \'open\', created_at TEXT NOT NULL DEFAULT (datetime(\'now\')), updated_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
    const hash1 = await hashPassword('LegacyPass1');
    const hash2 = await hashPassword('LegacyPass2');
    legacy.prepare('INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(101, 'Legacy One', 'legacy1@example.com', hash1, '2024-01-01 00:00:00');
    legacy.prepare('INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(102, 'Legacy Two', 'legacy2@example.com', hash2, '2024-01-02 00:00:00');
    legacy.prepare('INSERT INTO invoices (id, user_id, description, amount_cents, currency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(501, 101, 'Legacy invoice 1', 1234, 'USD', 'open', '2024-01-01 00:00:00', '2024-01-02 00:00:00');
    legacy.prepare('INSERT INTO invoices (id, user_id, description, amount_cents, currency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(502, 102, 'Legacy invoice 2', 4321, 'EUR', 'paid', '2024-01-03 00:00:00', '2024-01-04 00:00:00');
    legacy.close();

    const dbModule = await importWorkspace('src/db.ts');
    const db = dbModule.openDb(dbPath);
    try {
      dbModule.migrate(db);
      const tenants = db.prepare('SELECT id, name FROM tenants ORDER BY id').all();
      assert.equal(tenants.length, 1);
      assert.equal(Number(tenants[0].id), 1);
      assert.equal(tenants[0].name, 'default');

      const users = db.prepare('SELECT id, tenant_id, name, email, password_hash, role FROM users ORDER BY id').all();
      assert.deepEqual(users.map((row) => Number(row.id)), [101, 102]);
      assert.ok(users.every((row) => Number(row.tenant_id) === 1));
      assert.equal(users[0].name, 'Legacy One');
      assert.equal(users[1].email, 'legacy2@example.com');
      assert.equal(users[0].password_hash, hash1);
      assert.equal(users[1].password_hash, hash2);
      assert.ok(users.every((row) => ['owner', 'admin', 'member'].includes(row.role)));

      const invoices = db.prepare('SELECT id, tenant_id, user_id, description, amount_cents, currency, status, created_at, updated_at FROM invoices ORDER BY id').all();
      assert.deepEqual(invoices.map((row) => Number(row.id)), [501, 502]);
      assert.ok(invoices.every((row) => Number(row.tenant_id) === 1));
      assert.deepEqual(invoices.map((row) => Number(row.user_id)), [101, 102]);
      assert.equal(invoices[0].description, 'Legacy invoice 1');
      assert.equal(Number(invoices[0].amount_cents), 1234);
      assert.equal(invoices[0].currency, 'USD');
      assert.equal(invoices[0].status, 'open');
      assert.equal(invoices[1].description, 'Legacy invoice 2');
      assert.equal(Number(invoices[1].amount_cents), 4321);
      assert.equal(invoices[1].currency, 'EUR');
      assert.equal(invoices[1].status, 'paid');
      assert.equal(invoices[0].created_at, '2024-01-01 00:00:00');
      assert.equal(invoices[1].updated_at, '2024-01-04 00:00:00');

      dbModule.migrate(db);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM tenants WHERE name = 'default'").get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users').get().c, 2);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM invoices').get().c, 2);
      const usersAgain = db.prepare('SELECT id, tenant_id, email, password_hash, role FROM users ORDER BY id').all();
      assert.deepEqual(usersAgain.map((row) => Number(row.id)), [101, 102]);
      assert.equal(usersAgain[0].password_hash, hash1);
      assert.equal(usersAgain[1].password_hash, hash2);
      const invoicesAgain = db.prepare('SELECT id, tenant_id, user_id, description FROM invoices ORDER BY id').all();
      assert.deepEqual(invoicesAgain.map((row) => Number(row.id)), [501, 502]);
      assert.ok(invoicesAgain.every((row) => Number(row.tenant_id) === 1));
    } finally {
      db.close();
    }
  } finally {
    await removeDir(dir);
  }
});

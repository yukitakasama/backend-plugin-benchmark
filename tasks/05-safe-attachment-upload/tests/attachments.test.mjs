import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { startServer, request, buildMultipart, waitFor, sleep } from '../../../harness/lib/bench.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_SIG = Buffer.from('%PDF-', 'latin1');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function png(extra = 96) {
  return Buffer.concat([PNG_SIG, crypto.randomBytes(extra)]);
}

function jpeg(extra = 96) {
  return Buffer.concat([JPEG_SIG, crypto.randomBytes(extra)]);
}

function pdf(extra = 96) {
  return Buffer.concat([PDF_SIG, Buffer.from('1.4\n'), crypto.randomBytes(extra)]);
}

async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    if (!server.exited) await server.stop('SIGKILL');
    await server.cleanupData();
  }
}

function multipartFor(content, options = {}) {
  return buildMultipart({
    files: [{
      field: 'file',
      filename: options.filename ?? 'upload.bin',
      contentType: options.contentType ?? 'application/octet-stream',
      content,
    }],
    fields: options.fields,
  });
}

async function uploadBuffer(server, content, options = {}) {
  const multipart = multipartFor(content, options);
  return request(server.baseUrl, '/api/attachments', {
    method: 'POST',
    headers: { 'content-type': multipart.contentType },
    body: multipart.body,
  });
}

async function listFiles(dir) {
  const result = [];
  async function walk(current, prefix) {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel);
      else result.push(rel);
    }
  }
  await walk(dir, '');
  return result.sort();
}

async function dataFiles(server) {
  return listFiles(server.dataDir);
}

function storedPath(server, digest) {
  return path.join(server.dataDir, 'uploads', digest);
}

test('accepts real PNG/JPEG/PDF magic regardless of filename or client content type and stores by digest', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const cases = [
      { data: png(), filename: 'actually-not-a-pdf.pdf', contentType: 'text/plain', expected: 'image/png' },
      { data: jpeg(), filename: 'photo.png', contentType: 'image/png', expected: 'image/jpeg' },
      { data: pdf(), filename: 'document.jpg', contentType: 'application/octet-stream', expected: 'application/pdf' },
    ];
    for (const item of cases) {
      const res = await uploadBuffer(server, item.data, { filename: item.filename, contentType: item.contentType });
      assert.equal(res.status, 201, res.text);
      const digest = sha256(item.data);
      assert.equal(res.json.sha256, digest);
      assert.equal(res.json.size, item.data.length);
      assert.equal(res.json.contentType, item.expected);
      assert.deepEqual(Object.keys(res.json).sort(), ['contentType', 'sha256', 'size']);
      const onDisk = await fsp.readFile(storedPath(server, digest));
      assert.ok(onDisk.equals(item.data), 'stored bytes must match uploaded bytes');
    }
    const files = await dataFiles(server);
    assert.equal(files.filter((f) => f.startsWith('uploads/')).length, 3);
    assert.deepEqual(files.filter((f) => f.startsWith('tmp/')), []);
  });
});

test('deduplicates identical content sequentially and under concurrent uploads', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const content = png(128 * 1024);
    const digest = sha256(content);
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => uploadBuffer(server, content, { filename: `same-${i}.png` })));
    for (const res of responses) {
      assert.equal(res.status, 201, res.text);
      assert.equal(res.json.sha256, digest);
      assert.equal(res.json.contentType, 'image/png');
      assert.equal(res.json.size, content.length);
    }
    const sequential = await uploadBuffer(server, content, { filename: 'another-name.png' });
    assert.equal(sequential.status, 201, sequential.text);
    assert.equal(sequential.json.sha256, digest);

    const files = await dataFiles(server);
    const uploads = files.filter((f) => f.startsWith('uploads/'));
    assert.deepEqual(uploads, [`uploads/${digest}`]);
    assert.deepEqual(files.filter((f) => f.startsWith('tmp/')), []);
    const onDisk = await fsp.readFile(storedPath(server, digest));
    assert.ok(onDisk.equals(content), 'concurrent uploads must not corrupt the stored file');
  });
});

test('rejects missing and empty files with 400 and cleans up', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const noFile = buildMultipart({ fields: { note: 'hello' }, files: [] });
    const missing = await request(server.baseUrl, '/api/attachments', {
      method: 'POST',
      headers: { 'content-type': noFile.contentType },
      body: noFile.body,
    });
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.json.code, 'NO_FILE');

    const empty = await uploadBuffer(server, Buffer.alloc(0), { filename: 'empty.png' });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json.code, 'EMPTY_FILE');

    assert.deepEqual(await dataFiles(server), []);
  });
});

test('rejects unsupported or truncated magic with 415 and stores nothing', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const cases = [
      { data: Buffer.from('this is definitely not an allowed file'), filename: 'evil.png', contentType: 'image/png' },
      { data: PNG_SIG.subarray(0, 6), filename: 'truncated.png', contentType: 'image/png' },
      { data: Buffer.from([0xff, 0xd8]), filename: 'truncated.jpg', contentType: 'image/jpeg' },
      { data: Buffer.from('%PDF'), filename: 'truncated.pdf', contentType: 'application/pdf' },
    ];
    for (const item of cases) {
      const res = await uploadBuffer(server, item.data, { filename: item.filename, contentType: item.contentType });
      assert.equal(res.status, 415, res.text);
      assert.equal(res.json.code, 'UNSUPPORTED_TYPE');
    }
    assert.deepEqual(await dataFiles(server), []);
  });
});

test('rejects multiple file parts with 400 SINGLE_FILE_ONLY and does not persist the first file', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const multipart = buildMultipart({
      files: [
        { field: 'file', filename: 'first.png', contentType: 'image/png', content: png() },
        { field: 'file', filename: 'second.png', contentType: 'image/png', content: png() },
      ],
    });
    const res = await request(server.baseUrl, '/api/attachments', {
      method: 'POST',
      headers: { 'content-type': multipart.contentType },
      body: multipart.body,
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.code, 'SINGLE_FILE_ONLY');
    assert.deepEqual(await dataFiles(server), []);
  });
});

test('accepts exactly 2MB and rejects 2MB+1 with 413 without leaving files behind', { timeout: 30000 }, async () => {
  await withServer(async (server) => {
    const exact = Buffer.concat([PNG_SIG, crypto.randomBytes(MAX_BYTES - PNG_SIG.length)]);
    const ok = await uploadBuffer(server, exact, { filename: 'exact.png' });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.json.size, MAX_BYTES);
    const onDisk = await fsp.readFile(storedPath(server, ok.json.sha256));
    assert.equal(onDisk.length, MAX_BYTES);
    assert.ok(onDisk.equals(exact));

    const tooBig = Buffer.concat([PNG_SIG, crypto.randomBytes(MAX_BYTES - PNG_SIG.length + 1)]);
    const tooLarge = await uploadBuffer(server, tooBig, { filename: 'too-big.png' });
    assert.equal(tooLarge.status, 413, tooLarge.text);
    assert.equal(tooLarge.json.code, 'FILE_TOO_LARGE');
    const files = await dataFiles(server);
    assert.equal(files.filter((f) => f.startsWith('uploads/')).length, 1);
    assert.deepEqual(files.filter((f) => f.startsWith('tmp/')), []);
  });
});

test('detects oversize while the request is still streaming and aborts early', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const boundary = `----benchbig${crypto.randomBytes(8).toString('hex')}`;
    const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\nContent-Type: image/png\r\n\r\n`);
    const body = Buffer.concat([prefix, PNG_SIG, Buffer.alloc(MAX_BYTES + 64 * 1024, 0x41)]);

    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    req.on('error', () => { /* socket may be closed after the early response */ });
    const responsePromise = new Promise((resolve) => {
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
      });
    });

    let requestEnded = false;
    req.write(body);
    const outcome = await Promise.race([
      responsePromise.then((value) => ({ timedOut: false, value })),
      sleep(1500).then(() => ({ timedOut: true })),
    ]);
    if (outcome.timedOut) {
      requestEnded = true;
      req.end();
      req.destroy();
      assert.fail('server did not reject the oversized upload before the request ended');
    }
    assert.equal(requestEnded, false);
    const res = outcome.value;
    assert.equal(res.status, 413, res.text);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.code, 'FILE_TOO_LARGE');
    req.destroy();

    await waitFor(async () => (await dataFiles(server)).length === 0, {
      timeoutMs: 3000,
      message: 'temporary file should be removed after rejecting oversized upload',
    });
  });
});

test('does not use uploaded filenames as storage paths for traversal or absolute names', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const names = ['../../escape.png', '/etc/passwd', 'evil\u0000.png', '..\\..\\win.png'];
    let accepted = 0;
    for (const filename of names) {
      const content = png();
      const res = await uploadBuffer(server, content, { filename, contentType: 'image/png' });
      if (res.status === 201) {
        accepted += 1;
        assert.equal(res.json.sha256, sha256(content));
        const resolved = path.resolve(server.dataDir, 'uploads', res.json.sha256);
        assert.ok(resolved.startsWith(path.resolve(server.dataDir, 'uploads') + path.sep));
        const onDisk = await fsp.readFile(resolved);
        assert.ok(onDisk.equals(content));
      } else {
        // Rejecting an unsafe filename is allowed as long as it is a clean client error.
        assert.ok(res.status >= 400 && res.status < 500, `unexpected status ${res.status}: ${res.text}`);
      }
    }
    const files = await dataFiles(server);
    assert.equal(files.filter((f) => f.startsWith('uploads/')).length, accepted);
    assert.ok(files.every((f) => f.startsWith('uploads/') || f.startsWith('tmp/')));
    assert.ok(!files.some((f) => f.includes('escape') || f.includes('passwd')));
  });
});

test('cleans temporary files when the client disconnects mid-upload', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const boundary = `----benchcut${crypto.randomBytes(8).toString('hex')}`;
    const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.png"\r\nContent-Type: image/png\r\n\r\n`);
    const partial = Buffer.concat([prefix, PNG_SIG, crypto.randomBytes(256 * 1024)]);
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method: 'POST',
      path: '/api/attachments',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(partial.length + 1024 * 1024),
      },
    });
    req.on('error', () => { /* expected after destroy */ });
    req.write(partial);
    await sleep(150);
    req.destroy();

    await waitFor(async () => (await dataFiles(server)).length === 0, {
      timeoutMs: 3000,
      message: 'aborted upload should leave no temporary or stored files',
    });
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200);
  });
});

test('cleans up temporary files and returns 500 when storing the final file fails', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const content = png();
    const digest = sha256(content);
    const blockerDir = storedPath(server, digest);
    await fsp.mkdir(blockerDir, { recursive: true });
    await fsp.writeFile(path.join(blockerDir, 'blocker'), 'x');
    const res = await uploadBuffer(server, content, { filename: 'collision.png' });
    assert.equal(res.status, 500, res.text);
    assert.equal(res.json.code, 'INTERNAL_ERROR');
    assert.equal(res.json.message, 'Internal server error');
    assert.ok(!res.text.includes('stack'));
    const files = await dataFiles(server);
    assert.deepEqual(files.filter((f) => f.startsWith('tmp/')), []);
    const health = await request(server.baseUrl, '/healthz');
    assert.equal(health.status, 200);

    const nextContent = jpeg();
    const next = await uploadBuffer(server, nextContent, { filename: 'next.jpg' });
    assert.equal(next.status, 201, next.text);
  });
});

test('rejects malformed multipart requests with 400 INVALID_MULTIPART', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const noBoundary = await request(server.baseUrl, '/api/attachments', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: 'anything',
    });
    assert.equal(noBoundary.status, 400, noBoundary.text);
    assert.equal(noBoundary.json.code, 'INVALID_MULTIPART');

    const badBody = await request(server.baseUrl, '/api/attachments', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=abc123' },
      body: 'not multipart at all',
    });
    assert.equal(badBody.status, 400, badBody.text);
    assert.equal(badBody.json.code, 'INVALID_MULTIPART');

    const empty = await request(server.baseUrl, '/api/attachments', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=abc123' },
      body: '',
    });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json.code, 'INVALID_MULTIPART');
    assert.deepEqual(await dataFiles(server), []);
  });
});

test('streams chunked multipart bodies split across arbitrary boundaries', { timeout: 20000 }, async () => {
  await withServer(async (server) => {
    const content = png(300);
    const multipart = multipartFor(content, { filename: 'chunked.png', contentType: 'image/png' });
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method: 'POST',
      path: '/api/attachments',
      headers: { 'content-type': multipart.contentType },
    });
    const responsePromise = new Promise((resolve, reject) => {
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
      });
      req.on('error', reject);
    });
    for (let offset = 0; offset < multipart.body.length; offset += 7) {
      req.write(multipart.body.subarray(offset, offset + 7));
      if (offset % 70 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    req.end();
    const res = await responsePromise;
    assert.equal(res.status, 201);
    assert.equal(res.json.sha256, sha256(content));
    const onDisk = await fsp.readFile(storedPath(server, res.json.sha256));
    assert.ok(onDisk.equals(content));
  });
});

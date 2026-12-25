import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = process.env.BENCH_REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const WORKDIR = process.env.BENCH_WORKDIR ? path.resolve(process.env.BENCH_WORKDIR) : process.cwd();
export const SCALE = process.env.BENCH_SCALE || 'default';
export const TMP_ROOT = process.env.BENCH_TMP_DIR || os.tmpdir();
export const isSmoke = SCALE === 'smoke';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function scaleN(smoke, full) {
  return isSmoke ? smoke : full;
}

export function getTmpDir(prefix = 'bench-') {
  return fsp.mkdtemp(path.join(TMP_ROOT, prefix));
}

export async function removeDir(dir) {
  if (!dir) return;
  await fsp.rm(dir, { recursive: true, force: true });
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function request(baseUrl, pathname, options = {}) {
  const {
    method = 'GET',
    headers = {},
    json,
    body,
    rawBody,
    timeoutMs = 15000,
  } = options;
  const h = new Headers(headers);
  let payload = rawBody ?? body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    if (!h.has('content-type')) h.set('content-type', 'application/json');
  }
  const res = await fetch(new URL(pathname, baseUrl), {
    method,
    headers: h,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed;
  if (text) {
    try { parsed = JSON.parse(text); } catch { /* non-JSON body */ }
  }
  return {
    status: res.status,
    ok: res.ok,
    headers: Object.fromEntries(res.headers.entries()),
    text,
    json: parsed,
    res,
  };
}

export async function requestRaw(baseUrl, pathname, options = {}) {
  return request(baseUrl, pathname, options);
}

export function buildMultipart({ fields = {}, files = [], boundary } = {}) {
  const b = boundary || `----bench${randomBytes(8).toString('hex')}`;
  const chunks = [];
  const entries = Array.isArray(fields) ? fields : Object.entries(fields).map(([name, value]) => ({ name, value }));
  for (const { name, value } of entries) {
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      chunks.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${v}\r\n`));
    }
  }
  for (const file of files) {
    const filename = file.filename || 'file.bin';
    const contentType = file.contentType || 'application/octet-stream';
    chunks.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${file.field || 'file'}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${b}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${b}`, boundary: b };
}

async function waitForServer(baseUrl, child, waitPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited before it was ready (exitCode=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const res = await fetch(new URL(waitPath, baseUrl), { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return;
      lastError = new Error(`health endpoint returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(50);
  }
  throw new Error(`server did not become ready in ${timeoutMs}ms: ${lastError?.message || 'unknown error'}`);
}

export async function startServer(options = {}) {
  const {
    entry = 'src/server.ts',
    env = {},
    args = [],
    nodeArgs = [],
    cwd = WORKDIR,
    waitPath = '/healthz',
    startupTimeoutMs = 20000,
  } = options;
  const port = await getFreePort();
  const autoDataDir = env.DATA_DIR === undefined;
  const dataDir = env.DATA_DIR ?? await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-server-'));
  const dbPath = env.DB_PATH ?? path.join(dataDir, 'app.sqlite');
  const child = spawn(process.execPath, [...nodeArgs, path.join(cwd, entry), ...args], {
    cwd,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: dbPath,
      DATA_DIR: dataDir,
      BENCH_WORKDIR: cwd,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForServer(baseUrl, child, waitPath, startupTimeoutMs);
  } catch (err) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.race([exitPromise, sleep(1000)]);
    throw new Error(`${err.message}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`);
  }
  return {
    baseUrl,
    port,
    child,
    dbPath,
    dataDir,
    exitPromise,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get exited() { return child.exitCode !== null || child.signalCode !== null; },
    get exitInfo() { return { code: child.exitCode, signal: child.signalCode }; },
    async stop(signal = 'SIGTERM', timeoutMs = 8000) {
      if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode };
      child.kill(signal);
      const result = await Promise.race([exitPromise, sleep(timeoutMs).then(() => null)]);
      if (result === null) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return exitPromise;
      }
      return result;
    },
    async cleanupData() {
      if (autoDataDir) await fsp.rm(dataDir, { recursive: true, force: true });
    },
  };
}

export function runCommand(command, args = [], options = {}) {
  const {
    cwd = WORKDIR,
    env = {},
    timeoutMs = 120000,
    input,
    maxOutputBytes = 8 * 1024 * 1024,
  } = options;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    const append = (current, chunk) => {
      if (current.length >= maxOutputBytes) { truncated = true; return current; }
      const next = current + chunk;
      if (next.length > maxOutputBytes) { truncated = true; return next.slice(0, maxOutputBytes); }
      return next;
    };
    child.stdout.on('data', (d) => { stdout = append(stdout, d.toString()); });
    child.stderr.on('data', (d) => { stderr = append(stderr, d.toString()); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, truncated, durationMs: Date.now() - started });
    });
    if (input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

export function runNpm(script, args = [], options = {}) {
  return runCommand('npm', ['run', '--silent', script, ...(args.length ? ['--', ...args] : [])], options);
}

export function spawnBackground(command, args = [], options = {}) {
  const { cwd = WORKDIR, env = {}, label = '' } = options;
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    label,
    exitPromise,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get exited() { return child.exitCode !== null || child.signalCode !== null; },
    async kill(signal = 'SIGTERM', timeoutMs = 5000) {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      const result = await Promise.race([exitPromise, sleep(timeoutMs).then(() => null)]);
      if (result === null) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return exitPromise;
      }
      return result;
    },
  };
}

export async function waitFor(fn, options = {}) {
  const { timeoutMs = 10000, intervalMs = 25, message = 'condition not met' } = options;
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastError = err; }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out: ${message}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

export function workspaceModuleUrl(relativePath) {
  return pathToFileURL(path.join(WORKDIR, relativePath)).href;
}

export async function importWorkspace(relativePath) {
  return import(workspaceModuleUrl(relativePath));
}

export function sqlTraceArgs(env) {
  const tracePath = path.join(TMP_ROOT, `sql-trace-${randomBytes(4).toString('hex')}.jsonl`);
  return {
    tracePath,
    nodeArgs: ['--import', pathToFileURL(path.join(REPO_ROOT, 'harness/lib/sqlite-trace.mjs')).href],
    env: { ...(env || {}), BENCH_SQL_TRACE_FILE: tracePath },
  };
}

export function countSqlTrace(tracePath) {
  try {
    return fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

export function readSqlTrace(tracePath, fromLine = 0) {
  try {
    return fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).slice(fromLine).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export function randomEmail(prefix = 'user') {
  return `${prefix}-${randomBytes(6).toString('hex')}@example.com`;
}

export function randomText(bytes = 16) {
  return randomBytes(bytes).toString('hex');
}

export function deepQueryCount(db, sql, params = []) {
  return db.prepare(sql).all(...params).length;
}

export { fs, fsp };
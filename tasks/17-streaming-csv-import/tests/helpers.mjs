import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  WORKDIR,
  startServer,
  request,
  runCommand,
  spawnBackground,
  waitFor,
  getTmpDir,
  removeDir,
  sleep,
} from '../../../harness/lib/bench.mjs';

export const CLI_ENTRY = 'src/scripts/import-orders.ts';
export { WORKDIR, fs, fsp, path, sleep, waitFor };

export function cliEnv(dbPath, extra = {}) {
  return {
    DB_PATH: dbPath,
    NODE_NO_WARNINGS: '1',
    ...extra,
  };
}

export function parseImportId(text) {
  const match = /^importId=([0-9a-f]{32})\s*$/m.exec(text || '');
  return match ? match[1] : null;
}

export async function runImport(dbPath, file, options = {}) {
  const { args = [], env = {}, timeoutMs = 60000, nodeArgs = [] } = options;
  return runCommand(process.execPath, [...nodeArgs, CLI_ENTRY, file, ...args], {
    cwd: WORKDIR,
    env: cliEnv(dbPath, env),
    timeoutMs,
  });
}

export function startImport(dbPath, file, options = {}) {
  const { args = [], env = {}, nodeArgs = [], label = 'import' } = options;
  return spawnBackground(process.execPath, [...nodeArgs, CLI_ENTRY, file, ...args], {
    cwd: WORKDIR,
    env: cliEnv(dbPath, env),
    label,
  });
}

export async function waitForImportId(bg, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const id = parseImportId(bg.stdout);
    if (id) return id;
    if (bg.exited) {
      throw new Error(`import exited before printing importId (exitCode=${bg.child.exitCode}, signal=${bg.child.signalCode})\nstdout:\n${bg.stdout}\nstderr:\n${bg.stderr}`);
    }
    await sleep(5);
  }
  throw new Error(`import did not print importId within ${timeoutMs}ms\nstdout:\n${bg.stdout}\nstderr:\n${bg.stderr}`);
}

export function waitForExit(bg, timeoutMs = 15000, label = 'process') {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} did not exit within ${timeoutMs}ms\nstdout:\n${bg.stdout}\nstderr:\n${bg.stderr}`));
    }, timeoutMs);
    bg.exitPromise.then((info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(info);
    });
  });
}

export async function getImport(baseUrl, id) {
  const res = await request(baseUrl, `/api/imports/${encodeURIComponent(id)}`, { timeoutMs: 5000 });
  return res;
}

export function openDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000');
  return db;
}

export function queryAll(dbPath, sql, params = []) {
  const db = openDb(dbPath);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export function execSql(dbPath, sql) {
  const db = openDb(dbPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

export async function withServer(fn) {
  const dir = await getTmpDir('task17-');
  const dataDir = path.join(dir, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  const dbPath = path.join(dir, 'app.sqlite');
  const server = await startServer({ env: { DB_PATH: dbPath, DATA_DIR: dataDir } });
  try {
    return await fn({ server, dbPath, dir, dataDir });
  } finally {
    await server.stop();
    await removeDir(dir);
  }
}

export function csvText(lines, options = {}) {
  const { bom = false, eol = '\n', trailingNewline = true } = options;
  const body = lines.join(eol) + (trailingNewline ? eol : '');
  return (bom ? '\uFEFF' : '') + body;
}

export function assertImportCompleted(importRecord, expected) {
  assert.equal(importRecord.status, 'completed');
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(importRecord[key], value, `unexpected ${key}`);
  }
  assert.equal(typeof importRecord.startedAt, 'string');
  assert.equal(typeof importRecord.finishedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(importRecord.startedAt)));
  assert.ok(Number.isFinite(Date.parse(importRecord.finishedAt)));
  assert.ok(Date.parse(importRecord.finishedAt) >= Date.parse(importRecord.startedAt));
}

export function assertImportContractShape(importRecord) {
  for (const key of ['id', 'status', 'fileName', 'bytesRead', 'totalBytes', 'recordsRead', 'successCount', 'errorCount', 'startedAt', 'finishedAt']) {
    assert.ok(Object.hasOwn(importRecord, key), `missing field ${key}`);
  }
  for (const key of ['bytesRead', 'totalBytes', 'recordsRead', 'successCount', 'errorCount']) {
    assert.equal(typeof importRecord[key], 'number', `${key} should be a number`);
  }
}

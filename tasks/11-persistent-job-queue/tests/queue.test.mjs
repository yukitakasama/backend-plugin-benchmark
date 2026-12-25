import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  WORKDIR,
  isSmoke,
  scaleN,
  getTmpDir,
  removeDir,
  runCommand,
  spawnBackground,
  waitFor,
  sleep,
  readSqlTrace,
  sqlTraceArgs,
  workspaceModuleUrl,
  fsp,
} from '../../../harness/lib/bench.mjs';

const QUEUE_URL = workspaceModuleUrl('src/queue.ts');
const SCRIPT_DIR = await getTmpDir('queue-tests-');
let scriptSeq = 0;

after(async () => {
  await removeDir(SCRIPT_DIR);
});

function withQueue(body) {
  return 'const Q = await import(' + JSON.stringify(QUEUE_URL) + ');\n' + body;
}

const ENQUEUE_BODY = [
  'const name = process.env.BENCH_JOB_NAME || "work";',
  'const payload = JSON.parse(process.env.BENCH_PAYLOAD_JSON || "{}");',
  'const options = JSON.parse(process.env.BENCH_ENQUEUE_OPTIONS || "{}");',
  'const count = Number(process.env.BENCH_COUNT || "1");',
  'const ids = [];',
  'for (let i = 0; i < count; i += 1) ids.push(await Q.enqueue(name, payload, options));',
  'process.stdout.write(JSON.stringify({ ids }));',
].join('\n');

const GET_JOB_BODY = [
  'const job = await Q.getJob(process.env.BENCH_JOB_ID);',
  'process.stdout.write(JSON.stringify({ job: job ?? null }));',
].join('\n');

const GET_JOBS_BODY = [
  'const ids = JSON.parse(process.env.BENCH_JOB_IDS || "[]");',
  'const jobs = [];',
  'for (const id of ids) jobs.push(await Q.getJob(id) ?? null);',
  'process.stdout.write(JSON.stringify({ jobs }));',
].join('\n');

const INVALID_BODY = [
  'const outcomes = [];',
  'async function check(label, fn) { try { await fn(); outcomes.push([label, false]); } catch { outcomes.push([label, true]); } }',
  'const circular = {}; circular.self = circular;',
  'await check("emptyName", () => Q.enqueue("", {}));',
  'await check("undefinedPayload", () => Q.enqueue("work", undefined));',
  'await check("circularPayload", () => Q.enqueue("work", circular));',
  'await check("badMaxAttempts", () => Q.enqueue("work", {}, { maxAttempts: 0 }));',
  'await check("badDelay", () => Q.enqueue("work", {}, { delayMs: -1 }));',
  'await check("emptyHandlerName", () => Q.registerHandler("", () => {}));',
  'await check("nonFunctionHandler", () => Q.registerHandler("work", null));',
  'process.stdout.write(JSON.stringify({ outcomes }));',
].join('\n');

const WORKER_BODY = [
  'const { DatabaseSync } = await import("node:sqlite");',
  'const mode = process.env.TEST_MODE || "ok";',
  'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
  'const db = new DatabaseSync(process.env.DB_PATH);',
  'db.exec("PRAGMA busy_timeout = 10000");',
  'const workerName = process.env.QUEUE_WORKER_ID || "w";',
  'function logExecution(job) { try { db.prepare("INSERT INTO executions (job_id, worker_id, attempt, created_at) VALUES (?, ?, ?, ?)").run(job.id, workerName, job.attempts, Date.now()); } catch {} }',
  'function recordEffect(job) { try { db.prepare("INSERT OR IGNORE INTO effects (job_id, worker_id, attempt, created_at) VALUES (?, ?, ?, ?)").run(job.id, workerName, job.attempts, Date.now()); } catch {} }',
  'const handlerName = process.env.TEST_HANDLER_NAME || "work";',
  'const failTimes = Number(process.env.TEST_FAIL_TIMES || 0);',
  'Q.registerHandler(handlerName, async (job) => {',
  '  if (mode === "fail") { logExecution(job); throw new Error("handler failed on attempt " + job.attempts); }',
  '  if (mode === "failn") { logExecution(job); if (job.attempts <= failTimes) throw new Error("planned failure " + job.attempts); }',
  '  if (mode === "crash" && job.attempts === 1) { logExecution(job); recordEffect(job); process.exit(1); }',
  '  if (mode === "sleep") { await sleep(Number(process.env.TEST_SLEEP_MS || 0)); }',
  '  logExecution(job);',
  '  recordEffect(job);',
  '});',
  'const options = process.env.TEST_WORKER_OPTIONS ? JSON.parse(process.env.TEST_WORKER_OPTIONS) : {};',
  'if (process.env.QUEUE_WORKER_ID) options.workerId = process.env.QUEUE_WORKER_ID;',
  'const worker = await Q.startWorker(options);',
  'process.stdout.write(JSON.stringify({ event: "ready", workerId: worker.workerId }) + "\\n");',
  'let stopping = false;',
  'async function shutdown() {',
  '  if (stopping) return;',
  '  stopping = true;',
  '  try { await worker.stop({ drainMs: Number(process.env.TEST_DRAIN_MS ?? 5000) }); }',
  '  catch (err) { console.error(err && err.message ? err.message : err); process.exit(1); }',
  '  process.exit(0);',
  '}',
  'process.on("SIGTERM", () => { void shutdown(); });',
  'process.on("SIGINT", () => { void shutdown(); });',
].join('\n');

async function writeScript(name, source) {
  scriptSeq += 1;
  const file = path.join(SCRIPT_DIR, String(scriptSeq) + '-' + name);
  await fsp.writeFile(file, source);
  return file;
}

const ENQUEUE_FILE = await writeScript('enqueue.mjs', withQueue(ENQUEUE_BODY));
const GET_JOB_FILE = await writeScript('get-job.mjs', withQueue(GET_JOB_BODY));
const GET_JOBS_FILE = await writeScript('get-jobs.mjs', withQueue(GET_JOBS_BODY));
const INVALID_FILE = await writeScript('invalid.mjs', withQueue(INVALID_BODY));
const WORKER_FILE = await writeScript('worker.mjs', withQueue(WORKER_BODY));

function createAuxTables(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('CREATE TABLE IF NOT EXISTS effects (job_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, attempt INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS executions (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, worker_id TEXT NOT NULL, attempt INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  db.close();
}

function queryDb(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000');
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

async function withTemp(fn) {
  const dir = await getTmpDir('queue-case-');
  const dbPath = path.join(dir, 'queue.sqlite');
  await createAuxTables(dbPath);
  try {
    return await fn(dbPath, dir);
  } finally {
    await removeDir(dir);
  }
}

async function runRaw(file, env) {
  return runCommand(process.execPath, [file], { cwd: WORKDIR, env, timeoutMs: 30000 });
}

async function runJson(file, env) {
  const result = await runRaw(file, env);
  if (result.code !== 0) {
    throw new Error('script exited ' + result.code + '\nstdout:\n' + result.stdout + '\nstderr:\n' + result.stderr);
  }
  const lines = result.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

async function enqueueJobs(dbPath, options = {}) {
  const env = {
    DB_PATH: dbPath,
    BENCH_JOB_NAME: options.name || 'work',
    BENCH_PAYLOAD_JSON: JSON.stringify(options.payload ?? {}),
    BENCH_ENQUEUE_OPTIONS: JSON.stringify(options.enqueueOptions || {}),
    BENCH_COUNT: String(options.count || 1),
    ...(options.env || {}),
  };
  const data = await runJson(ENQUEUE_FILE, env);
  return data.ids;
}

async function getJobById(dbPath, id) {
  const data = await runJson(GET_JOB_FILE, { DB_PATH: dbPath, BENCH_JOB_ID: id });
  return data.job;
}

async function getJobsByIds(dbPath, ids) {
  const data = await runJson(GET_JOBS_FILE, { DB_PATH: dbPath, BENCH_JOB_IDS: JSON.stringify(ids) });
  return data.jobs;
}

function waitForJobRow(dbPath, id, predicate, options = {}) {
  return waitFor(() => {
    const rows = queryDb(dbPath, 'SELECT * FROM jobs WHERE id = ?', [id]);
    const row = rows[0];
    return row && predicate(row) ? row : null;
  }, {
    timeoutMs: options.timeoutMs ?? 5000,
    intervalMs: options.intervalMs ?? 25,
    message: options.message || 'job state',
  });
}

function spawnWorkerNode(dbPath, env = {}, opts = {}) {
  const baseEnv = { DB_PATH: dbPath, ...env };
  let args = [WORKER_FILE];
  let outEnv = baseEnv;
  let tracePath = null;
  if (opts.trace) {
    const traced = sqlTraceArgs(baseEnv);
    args = [...traced.nodeArgs, WORKER_FILE];
    outEnv = traced.env;
    tracePath = traced.tracePath;
  }
  const worker = spawnBackground(process.execPath, args, {
    cwd: WORKDIR,
    env: outEnv,
    label: env.QUEUE_WORKER_ID || 'queue-worker',
  });
  return { worker, tracePath };
}

async function waitReady(worker) {
  await waitFor(() => worker.stdout.includes('"event":"ready"'), {
    timeoutMs: 10000,
    intervalMs: 20,
    message: 'worker ready',
  });
  return worker;
}

async function stopWorker(worker, timeoutMs = 5000) {
  if (worker.exited) return worker.exitPromise;
  return worker.kill('SIGTERM', timeoutMs);
}

async function waitForExit(worker, timeoutMs = 5000) {
  const timeout = sleep(timeoutMs).then(() => {
    throw new Error('worker did not exit in time');
  });
  return Promise.race([worker.exitPromise, timeout]);
}

test('enqueue persists jobs and exposes the documented fields', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const ids = await enqueueJobs(dbPath, { count: 2, payload: { hello: 'world' } });
    assert.equal(ids.length, 2);
    assert.equal(typeof ids[0], 'string');
    assert.notEqual(ids[0], ids[1]);

    const job = await getJobById(dbPath, ids[0]);
    assert.ok(job, 'enqueued job must be visible from a fresh process');
    assert.equal(job.id, ids[0]);
    assert.equal(job.name, 'work');
    assert.deepEqual(job.payload, { hello: 'world' });
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 0);
    assert.equal(job.maxAttempts, 5);
    assert.equal(job.lastError, null);
    assert.equal(job.lockedBy, null);
    assert.equal(job.lockedUntil, null);
    assert.equal(typeof job.runAt, 'number');
    assert.equal(typeof job.createdAt, 'number');
    assert.equal(typeof job.updatedAt, 'number');

    const [customId] = await enqueueJobs(dbPath, { enqueueOptions: { maxAttempts: 2 } });
    const customJob = await getJobById(dbPath, customId);
    assert.equal(customJob.maxAttempts, 2);

    const [envId] = await enqueueJobs(dbPath, { env: { QUEUE_MAX_ATTEMPTS: '3' } });
    const envJob = await getJobById(dbPath, envId);
    assert.equal(envJob.maxAttempts, 3);

    const invalid = await runJson(INVALID_FILE, { DB_PATH: dbPath });
    for (const [label, threw] of invalid.outcomes) {
      assert.equal(threw, true, label + ' should throw');
    }
    const count = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM jobs')[0].c;
    assert.equal(count, 4, 'invalid enqueue must not leave records');
  });
});

test('CLI queue:work processes the built-in echo handler', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { name: 'echo', payload: { message: 'hi' } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted before CLI worker starts');

    const cli = spawnBackground('setsid', ['npm', 'run', '--silent', 'queue:work'], {
      cwd: WORKDIR,
      env: {
        DB_PATH: dbPath,
        QUEUE_WORKER_ID: 'cli-test',
        QUEUE_POLL_MS: '25',
        QUEUE_LEASE_MS: '2000',
        QUEUE_DRAIN_MS: '1000',
      },
      label: 'queue-cli',
    });
    try {
      await waitForJobRow(dbPath, id, (row) => row.status === 'succeeded', {
        timeoutMs: isSmoke ? 8000 : 15000,
        intervalMs: 25,
        message: 'CLI worker processes echo job',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.status, 'succeeded');
      assert.equal(job.attempts, 1);
      assert.equal(job.lockedBy, null);
    } finally {
      if (cli.child.pid) {
        try { process.kill(-cli.child.pid, 'SIGTERM'); } catch {}
      }
      await cli.kill('SIGTERM', 3000);
    }
  });
});

test('multiple workers process normal jobs exactly once', { timeout: isSmoke ? 60000 : 120000 }, async () => {
  await withTemp(async (dbPath) => {
    const count = scaleN(40, 160);
    const workerCount = scaleN(3, 4);
    const ids = await enqueueJobs(dbPath, { count, payload: { kind: 'batch' } });
    const first = await getJobById(dbPath, ids[0]);
    assert.ok(first, 'jobs must be persisted');
    const workers = [];
    try {
      for (let i = 0; i < workerCount; i += 1) {
        const { worker } = spawnWorkerNode(dbPath, {
          TEST_MODE: 'ok',
          QUEUE_WORKER_ID: 'mw-' + i,
          TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 2, pollIntervalMs: 10, leaseMs: 2000 }),
        });
        workers.push(worker);
        await waitReady(worker);
      }
      const started = Date.now();
      await waitFor(() => queryDb(dbPath, "SELECT COUNT(*) AS c FROM jobs WHERE status = 'succeeded'")[0].c === count, {
        timeoutMs: isSmoke ? 20000 : 40000,
        intervalMs: 50,
        message: 'all jobs succeeded',
      });
      const elapsed = Date.now() - started;
      const jobs = await getJobsByIds(dbPath, ids);
      for (const job of jobs) {
        assert.equal(job.status, 'succeeded');
        assert.equal(job.attempts, 1);
        assert.equal(job.lastError, null);
        assert.equal(job.lockedBy, null);
        assert.equal(job.lockedUntil, null);
      }
      const effectCount = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM effects')[0].c;
      assert.equal(effectCount, count);
      const distinctEffects = queryDb(dbPath, 'SELECT COUNT(DISTINCT job_id) AS c FROM effects')[0].c;
      assert.equal(distinctEffects, count);
      const executionGroups = queryDb(dbPath, 'SELECT job_id, COUNT(*) AS c FROM executions GROUP BY job_id');
      assert.equal(executionGroups.length, count);
      for (const row of executionGroups) assert.equal(row.c, 1);
      if (!isSmoke) {
        assert.ok(elapsed < 20000, 'full-scale batch took ' + elapsed + 'ms');
      }
    } finally {
      for (const worker of workers) await stopWorker(worker);
    }
  });
});

test('failed handler backs off exponentially and becomes dead with lastError', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { enqueueOptions: { maxAttempts: 3 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');
    const { worker } = spawnWorkerNode(dbPath, {
      TEST_MODE: 'fail',
      QUEUE_WORKER_ID: 'fail-1',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 1000, backoffBaseMs: 120, backoffMaxMs: 500 }),
    });
    try {
      await waitReady(worker);
      await waitForJobRow(dbPath, id, (row) => row.status === 'dead', {
        timeoutMs: 8000,
        intervalMs: 25,
        message: 'job becomes dead',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.attempts, 3);
      assert.equal(job.maxAttempts, 3);
      assert.match(String(job.lastError), /handler failed/i);
      assert.equal(job.lockedBy, null);
      assert.equal(job.lockedUntil, null);

      const rows = queryDb(dbPath, 'SELECT attempt, created_at FROM executions WHERE job_id = ? ORDER BY attempt', [id]);
      assert.deepEqual(rows.map((row) => row.attempt), [1, 2, 3]);
      const gap1 = rows[1].created_at - rows[0].created_at;
      const gap2 = rows[2].created_at - rows[1].created_at;
      assert.ok(gap1 >= 80, 'first backoff too short: ' + gap1 + 'ms');
      assert.ok(gap2 >= 200, 'second backoff too short: ' + gap2 + 'ms');
      assert.ok(gap2 > gap1 * 1.4, 'backoff should grow: ' + gap1 + 'ms then ' + gap2 + 'ms');
    } finally {
      await stopWorker(worker);
    }
  });
});

test('worker renews its lease while a handler is still running', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { enqueueOptions: { maxAttempts: 3 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');
    const workerA = spawnWorkerNode(dbPath, {
      TEST_MODE: 'sleep',
      TEST_SLEEP_MS: '1200',
      QUEUE_WORKER_ID: 'lease-a',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 300 }),
    }).worker;
    const workerB = spawnWorkerNode(dbPath, {
      TEST_MODE: 'sleep',
      TEST_SLEEP_MS: '1200',
      QUEUE_WORKER_ID: 'lease-b',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 300 }),
    }).worker;
    try {
      await waitReady(workerA);
      await waitReady(workerB);
      await waitForJobRow(dbPath, id, (row) => row.status === 'running', {
        timeoutMs: 4000,
        intervalMs: 20,
        message: 'job claimed by a worker',
      });
      await waitForJobRow(dbPath, id, (row) => row.status === 'succeeded', {
        timeoutMs: 8000,
        intervalMs: 25,
        message: 'job finished once',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.attempts, 1, 'renewed lease must prevent a second claim');
      assert.equal(job.lockedBy, null);
      const executions = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM executions WHERE job_id = ?', [id])[0].c;
      assert.equal(executions, 1);
    } finally {
      await stopWorker(workerA);
      await stopWorker(workerB);
    }
  });
});

test('crashed worker lease expires and another worker reprocesses idempotently', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { enqueueOptions: { maxAttempts: 3 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');
    const crashed = spawnWorkerNode(dbPath, {
      TEST_MODE: 'crash',
      QUEUE_WORKER_ID: 'crash-a',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 400 }),
    }).worker;
    const exit = await waitForExit(crashed, 5000);
    assert.notEqual(exit.code, 0, 'worker should exit abnormally');
    const afterCrash = await getJobById(dbPath, id);
    assert.equal(afterCrash.status, 'running');
    assert.equal(afterCrash.attempts, 1);
    assert.equal(afterCrash.lockedBy, 'crash-a');
    assert.equal(typeof afterCrash.lockedUntil, 'number');

    const resumed = spawnWorkerNode(dbPath, {
      TEST_MODE: 'ok',
      QUEUE_WORKER_ID: 'crash-b',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 400 }),
    }).worker;
    try {
      await waitReady(resumed);
      await waitForJobRow(dbPath, id, (row) => row.status === 'succeeded', {
        timeoutMs: 8000,
        intervalMs: 25,
        message: 'expired lease reclaimed',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.attempts, 2);
      assert.equal(job.lockedBy, null);
      assert.equal(job.lastError, null);
      const effects = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM effects WHERE job_id = ?', [id])[0].c;
      assert.equal(effects, 1);
      const executions = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM executions WHERE job_id = ?', [id])[0].c;
      assert.equal(executions, 2);
    } finally {
      await stopWorker(resumed);
    }
  });
});

test('graceful stop waits for in-flight work and leaves queued work unclaimed', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const ids = await enqueueJobs(dbPath, { count: 2, enqueueOptions: { maxAttempts: 3 } });
    const persisted = await getJobsByIds(dbPath, ids);
    assert.ok(persisted.every((job) => job !== null), 'jobs must be persisted');
    const workerA = spawnWorkerNode(dbPath, {
      TEST_MODE: 'sleep',
      TEST_SLEEP_MS: '1200',
      TEST_DRAIN_MS: '3000',
      QUEUE_WORKER_ID: 'grace-a',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 2000 }),
    }).worker;
    let workerB = null;
    try {
      await waitReady(workerA);
      await waitFor(() => queryDb(dbPath, "SELECT COUNT(*) AS c FROM jobs WHERE status = 'running'")[0].c >= 1, {
        timeoutMs: 3000,
        intervalMs: 20,
        message: 'one job is running',
      });
      const exit = await workerA.kill('SIGTERM', 5000);
      assert.equal(exit.code, 0, 'graceful shutdown should exit cleanly');
      const afterStop = await getJobsByIds(dbPath, ids);
      assert.equal(afterStop.filter((job) => job.status === 'succeeded').length, 1);
      assert.equal(afterStop.filter((job) => job.status === 'pending').length, 1);

      workerB = spawnWorkerNode(dbPath, {
        TEST_MODE: 'ok',
        QUEUE_WORKER_ID: 'grace-b',
        TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 2000 }),
      }).worker;
      await waitReady(workerB);
      await waitFor(() => queryDb(dbPath, "SELECT COUNT(*) AS c FROM jobs WHERE status = 'succeeded'")[0].c === 2, {
        timeoutMs: 6000,
        intervalMs: 25,
        message: 'remaining job succeeds',
      });
      const finalJobs = await getJobsByIds(dbPath, ids);
      assert.ok(finalJobs.every((job) => job.attempts === 1));
      const effects = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM effects')[0].c;
      assert.equal(effects, 2);
    } finally {
      await stopWorker(workerA);
      if (workerB) await stopWorker(workerB);
    }
  });
});

test('drain timeout releases an unfinished lease for recovery', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { enqueueOptions: { maxAttempts: 3 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');
    const workerA = spawnWorkerNode(dbPath, {
      TEST_MODE: 'sleep',
      TEST_SLEEP_MS: '5000',
      TEST_DRAIN_MS: '100',
      QUEUE_WORKER_ID: 'drain-a',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 5000 }),
    }).worker;
    let workerB = null;
    try {
      await waitReady(workerA);
      await waitForJobRow(dbPath, id, (row) => row.status === 'running' && row.locked_by === 'drain-a', {
        timeoutMs: 3000,
        intervalMs: 20,
        message: 'worker A is running job',
      });
      const exit = await workerA.kill('SIGTERM', 4000);
      assert.equal(exit.code, 0);
      const released = await getJobById(dbPath, id);
      assert.equal(released.status, 'pending');
      assert.equal(released.lockedBy, null);
      assert.equal(released.lockedUntil, null);
      assert.equal(released.attempts, 1);

      workerB = spawnWorkerNode(dbPath, {
        TEST_MODE: 'ok',
        QUEUE_WORKER_ID: 'drain-b',
        TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 2000 }),
      }).worker;
      await waitReady(workerB);
      await waitForJobRow(dbPath, id, (row) => row.status === 'succeeded', {
        timeoutMs: 5000,
        intervalMs: 25,
        message: 'released job succeeds',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.attempts, 2);
      assert.equal(job.lockedBy, null);
      const effects = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM effects WHERE job_id = ?', [id])[0].c;
      assert.equal(effects, 1);
    } finally {
      await stopWorker(workerA);
      if (workerB) await stopWorker(workerB);
    }
  });
});

test('unknown handlers retry to dead and invalid handler registration throws', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { name: 'ghost', enqueueOptions: { maxAttempts: 2 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');
    const invalid = await runJson(INVALID_FILE, { DB_PATH: dbPath });
    const registerChecks = invalid.outcomes.filter(([label]) => label === 'emptyHandlerName' || label === 'nonFunctionHandler');
    assert.equal(registerChecks.length, 2);
    assert.ok(registerChecks.every(([, threw]) => threw), 'invalid handler registrations must throw');

    const { worker } = spawnWorkerNode(dbPath, {
      TEST_MODE: 'ok',
      TEST_HANDLER_NAME: 'work',
      QUEUE_WORKER_ID: 'ghost-worker',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 10, leaseMs: 1000, backoffBaseMs: 40, backoffMaxMs: 100 }),
    });
    try {
      await waitReady(worker);
      await waitForJobRow(dbPath, id, (row) => row.status === 'dead', {
        timeoutMs: 5000,
        intervalMs: 25,
        message: 'unknown handler job becomes dead',
      });
      const job = await getJobById(dbPath, id);
      assert.equal(job.attempts, 2);
      assert.equal(job.maxAttempts, 2);
      assert.match(String(job.lastError), /ghost|handler/i);
    } finally {
      await stopWorker(worker);
    }
  });
});

test('jobs table has claim indexes and idle claim queries use them', { timeout: 30000 }, async () => {
  await withTemp(async (dbPath) => {
    const [id] = await enqueueJobs(dbPath, { enqueueOptions: { delayMs: 60000 } });
    const persisted = await getJobById(dbPath, id);
    assert.ok(persisted, 'job must be persisted');

    const db = new DatabaseSync(dbPath);
    try {
      const indexRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'").all();
      const indexes = indexRows.map((row) => {
        const info = db.prepare('PRAGMA index_info(' + JSON.stringify(row.name) + ')').all();
        return { name: row.name, columns: info.map((col) => col.name) };
      });
      assert.ok(indexes.some((idx) => idx.columns.includes('status') && idx.columns.includes('run_at')), 'missing index on jobs(status, run_at)');
      assert.ok(indexes.some((idx) => idx.columns.includes('status') && idx.columns.includes('locked_until')), 'missing index on jobs(status, locked_until)');
    } finally {
      db.close();
    }

    const traced = spawnWorkerNode(dbPath, {
      TEST_MODE: 'ok',
      QUEUE_WORKER_ID: 'idle-index',
      TEST_WORKER_OPTIONS: JSON.stringify({ concurrency: 1, pollIntervalMs: 20, leaseMs: 2000 }),
    }, { trace: true });
    try {
      await waitReady(traced.worker);
      await sleep(300);
      await traced.worker.kill('SIGTERM', 3000);
      const entries = readSqlTrace(traced.tracePath).filter((entry) => entry.kind === 'prepare');
      const selects = entries
        .map((entry) => String(entry.sql))
        .filter((sql) => /^\s*(SELECT|WITH)\b/i.test(sql) && /\bFROM\s+jobs\b/i.test(sql) && /\bWHERE\b/i.test(sql));
      assert.ok(selects.length > 0, 'worker should prepare at least one claim SELECT');

      const explainDb = new DatabaseSync(dbPath);
      try {
        for (const sql of [...new Set(selects)]) {
          if (/[:@$][A-Za-z_]/.test(sql)) continue;
          const placeholders = (sql.match(/\?/g) || []).length;
          const plan = explainDb.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array(placeholders).fill(1));
          const details = plan.map((row) => String(row.detail ?? ''));
          assert.ok(!details.some((detail) => /^SCAN\s+jobs\b/i.test(detail)), 'claim query scanned jobs table: ' + sql + ' -> ' + details.join(' | '));
        }
      } finally {
        explainDb.close();
      }
    } finally {
      await stopWorker(traced.worker);
    }
  });
});

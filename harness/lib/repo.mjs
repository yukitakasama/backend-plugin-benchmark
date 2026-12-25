import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand, getTmpDir, removeDir } from './bench.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const TASKS_DIR = path.join(REPO_ROOT, 'tasks');
export const RESULTS_DIR = path.join(REPO_ROOT, '.bench-results');

export async function listTaskIds() {
  const entries = await fsp.readdir(TASKS_DIR, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

export async function loadMeta(taskId) {
  return JSON.parse(await fsp.readFile(path.join(TASKS_DIR, taskId, 'meta.json'), 'utf8'));
}

export async function taskTestFiles(taskId) {
  const dir = path.join(TASKS_DIR, taskId, 'tests');
  const entries = await fsp.readdir(dir);
  return entries.filter((n) => n.endsWith('.test.mjs')).sort().map((n) => path.join(dir, n));
}

async function pathExists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function copyTree(source, destination) {
  const stat = await fsp.lstat(source);
  if (stat.isSymbolicLink()) {
    const target = await fsp.readlink(source);
    await fsp.symlink(target, destination);
    return;
  }
  if (stat.isDirectory()) {
    await fsp.mkdir(destination, { recursive: true });
    for (const entry of await fsp.readdir(source)) {
      await copyTree(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  await fsp.copyFile(source, destination);
}

async function linkTree(source, destination) {
  const stat = await fsp.lstat(source);
  if (stat.isSymbolicLink()) {
    const target = await fsp.readlink(source);
    await fsp.symlink(target, destination);
    return;
  }
  if (stat.isDirectory()) {
    await fsp.mkdir(destination, { recursive: true });
    for (const entry of await fsp.readdir(source)) {
      await linkTree(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  try {
    await fsp.link(source, destination);
  } catch {
    await fsp.copyFile(source, destination);
  }
}

async function mergeTree(source, destination) {
  const stat = await fsp.lstat(source);
  if (stat.isDirectory()) {
    await fsp.mkdir(destination, { recursive: true });
    for (const entry of await fsp.readdir(source)) {
      await mergeTree(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  if (stat.isSymbolicLink()) {
    await fsp.rm(destination, { recursive: true, force: true });
    await fsp.symlink(await fsp.readlink(source), destination);
    return;
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.copyFile(source, destination);
}

export async function copyDependencies(workdir) {
  const source = path.join(REPO_ROOT, 'node_modules');
  if (!(await pathExists(source))) return false;
  const target = path.join(workdir, 'node_modules');
  if (await pathExists(target)) return true;
  await linkTree(source, target);
  return true;
}

export async function stageTask(taskId, outDir) {
  const seedDir = path.join(TASKS_DIR, taskId, 'seed');
  const promptPath = path.join(TASKS_DIR, taskId, 'prompt.md');
  if (!(await pathExists(seedDir))) throw new Error(`unknown task or missing seed: ${taskId}`);
  if (typeof outDir !== 'string' || outDir.length === 0) throw new Error('output directory is required');
  const workdir = path.resolve(outDir);
  if (await pathExists(workdir)) {
    const existing = await fsp.readdir(workdir);
    if (existing.length > 0) throw new Error(`output directory is not empty: ${workdir}`);
  } else {
    await fsp.mkdir(workdir, { recursive: true });
  }
  for (const entry of await fsp.readdir(seedDir)) {
    await copyTree(path.join(seedDir, entry), path.join(workdir, entry));
  }
  const deps = await copyDependencies(workdir);
  return {
    taskId,
    workdir,
    promptPath,
    dependenciesCopied: deps,
    files: await listWorkdirFiles(workdir),
  };
}

export async function listWorkdirFiles(workdir) {
  const result = [];
  async function walk(dir, prefix) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (prefix === '' && entry.name === 'node_modules') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else result.push(rel);
    }
  }
  await walk(workdir, '');
  return result.sort();
}

export async function applySolution(taskId, workdir) {
  const solutionDir = path.join(TASKS_DIR, taskId, 'solution');
  const overlayDir = path.join(solutionDir, 'overlay');
  if (await pathExists(overlayDir)) {
    await mergeTree(overlayDir, workdir);
  }
  const deleteFile = path.join(solutionDir, 'delete.txt');
  if (await pathExists(deleteFile)) {
    const lines = (await fsp.readFile(deleteFile, 'utf8')).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const rel of lines) {
      if (path.isAbsolute(rel) || rel.includes('..')) throw new Error(`invalid delete.txt entry: ${rel}`);
      await fsp.rm(path.join(workdir, rel), { recursive: true, force: true });
    }
  }
  return workdir;
}

export async function createWorkspace(taskId, options = {}) {
  const { apply = false, outDir } = options;
  let base = outDir;
  if (!base) {
    const parent = process.env.BENCH_WORKSPACES || path.join(os.homedir(), '.dsh-bench', 'workspaces');
    await fsp.mkdir(parent, { recursive: true });
    base = await fsp.mkdtemp(path.join(parent, `${taskId}-`));
  }
  const staged = await stageTask(taskId, base);
  if (apply) await applySolution(taskId, staged.workdir);
  return staged;
}

export async function typecheckWorkspace(workdir, options = {}) {
  const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!(await pathExists(tscBin))) {
    return { code: 127, stdout: '', stderr: 'typescript is not installed in the benchmark repository; run npm install first', timedOut: false, durationMs: 0 };
  }
  const tsconfigPath = path.join(workdir, 'tsconfig.json');
  if (!(await pathExists(tsconfigPath))) return { code: 127, stdout: '', stderr: `missing tsconfig.json in ${workdir}`, timedOut: false, durationMs: 0 };
  return runCommand(process.execPath, [tscBin, '-p', tsconfigPath, '--noEmit', '--pretty', 'false'], {
    cwd: workdir,
    timeoutMs: options.timeoutMs ?? 120000,
    env: options.env || {},
  });
}

export async function runTaskTests(taskId, workdir, options = {}) {
  const { scale = 'full', timeoutMs, keepTmp = false } = options;
  const testFiles = await taskTestFiles(taskId);
  if (testFiles.length === 0) throw new Error(`no test files for task ${taskId}`);
  const tmpDir = await getTmpDir(`run-${taskId}-`);
  await fsp.mkdir(RESULTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(RESULTS_DIR, `${taskId}-${scale}-${stamp}.log`);
  const limit = timeoutMs ?? (scale === 'smoke' ? 5 * 60 * 1000 : 20 * 60 * 1000);
  const result = await runCommand(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...testFiles], {
    cwd: REPO_ROOT,
    timeoutMs: limit,
    env: {
      BENCH_WORKDIR: path.resolve(workdir),
      BENCH_REPO_ROOT: REPO_ROOT,
      BENCH_SCALE: scale,
      BENCH_TMP_DIR: tmpDir,
      TMPDIR: tmpDir,
      NODE_NO_WARNINGS: '1',
    },
    maxOutputBytes: 32 * 1024 * 1024,
  });
  const output = `# task: ${taskId}\n# scale: ${scale}\n# workdir: ${workdir}\n# exitCode: ${result.code}, timedOut: ${result.timedOut}, durationMs: ${result.durationMs}\n\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`;
  await fsp.writeFile(logPath, output);
  if (!keepTmp) await removeDir(tmpDir);
  return {
    taskId,
    scale,
    workdir: path.resolve(workdir),
    passed: result.code === 0 && !result.timedOut,
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    testFiles: testFiles.map((f) => path.relative(TASKS_DIR, f)),
    logPath: path.relative(REPO_ROOT, logPath),
    tmpDir: keepTmp ? tmpDir : undefined,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export { pathExists };
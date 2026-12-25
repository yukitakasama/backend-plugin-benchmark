#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { listTaskIds, runTaskTests } from './lib/repo.mjs';

function parseArgs(argv) {
  const args = { taskId: undefined, workdir: undefined, scale: 'full', timeoutMs: undefined, keepTmp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--workdir') args.workdir = argv[++i];
    else if (a.startsWith('--workdir=')) args.workdir = a.slice('--workdir='.length);
    else if (a === '--scale') args.scale = argv[++i];
    else if (a.startsWith('--scale=')) args.scale = a.slice('--scale='.length);
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice('--timeout-ms='.length));
    else if (a === '--keep-tmp') args.keepTmp = true;
    else if (!a.startsWith('--') && !args.taskId) args.taskId = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (!args.taskId || !args.workdir) {
    console.error('Usage: node harness/run-tests.mjs <task-id> --workdir <dir> [--scale=full|smoke] [--timeout-ms N] [--keep-tmp]');
    process.exit(2);
  }
  const ids = await listTaskIds();
  if (!ids.includes(args.taskId)) { console.error(`Unknown task: ${args.taskId}`); process.exit(2); }
  if (!['full', 'smoke'].includes(args.scale)) { console.error('scale must be full or smoke'); process.exit(2); }
  if (!fs.existsSync(args.workdir)) { console.error(`workdir not found: ${args.workdir}`); process.exit(2); }
  const result = await runTaskTests(args.taskId, args.workdir, {
    scale: args.scale,
    timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined,
    keepTmp: args.keepTmp,
  });
  if (!result.passed) {
    const tail = (s) => (s || '').split('\n').slice(-80).join('\n');
    console.error('--- stdout tail ---');
    console.error(tail(result.stdout));
    console.error('--- stderr tail ---');
    console.error(tail(result.stderr));
  }
  console.log(JSON.stringify({
    taskId: result.taskId,
    scale: result.scale,
    workdir: result.workdir,
    passed: result.passed,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    testFiles: result.testFiles,
    logPath: result.logPath,
    tmpDir: result.tmpDir,
  }, null, 2));
  process.exit(result.passed ? 0 : 1);
} catch (err) {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
}
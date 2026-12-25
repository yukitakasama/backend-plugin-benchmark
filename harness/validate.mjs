#!/usr/bin/env node
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listTaskIds, stageTask, applySolution, runTaskTests, typecheckWorkspace } from './lib/repo.mjs';

function parseArgs(argv) {
  const args = { taskId: undefined, all: false, scale: 'smoke', keep: false, solutionOnly: false, baselineFull: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') args.all = true;
    else if (a === '--keep') args.keep = true;
    else if (a === '--solution-only') args.solutionOnly = true;
    else if (a === '--baseline-full') args.baselineFull = true;
    else if (a === '--scale') args.scale = argv[++i];
    else if (a.startsWith('--scale=')) args.scale = a.slice('--scale='.length);
    else if (!a.startsWith('--') && !args.taskId) args.taskId = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

async function validateTask(taskId, args, baseRoot) {
  const record = { taskId, baseline: null, solution: null, typecheck: null, ok: false };
  const work = path.join(baseRoot, taskId);
  const runBaseline = args.scale === 'smoke' || args.baselineFull;
  if (!args.solutionOnly && runBaseline) {
    const baseWorkspace = await stageTask(taskId, path.join(work, 'baseline'));
    const result = await runTaskTests(taskId, baseWorkspace.workdir, {
      scale: args.scale,
      timeoutMs: args.scale === 'smoke' ? 180000 : 600000,
    });
    record.baseline = {
      expected: 'fail',
      passed: result.passed,
      timedOut: result.timedOut,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      logPath: result.logPath,
      ok: !result.passed && !result.timedOut,
    };
  }
  const solutionWorkspace = await stageTask(taskId, path.join(work, 'solution'));
  await applySolution(taskId, solutionWorkspace.workdir);
  const typecheck = await typecheckWorkspace(solutionWorkspace.workdir, { timeoutMs: 180000 });
  record.typecheck = {
    ok: typecheck.code === 0,
    code: typecheck.code,
    durationMs: typecheck.durationMs,
    stderrTail: (typecheck.stderr || typecheck.stdout || '').split('\n').slice(-12).join('\n'),
  };
  const result = await runTaskTests(taskId, solutionWorkspace.workdir, { scale: args.scale });
  record.solution = {
    expected: 'pass',
    passed: result.passed,
    timedOut: result.timedOut,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    logPath: result.logPath,
    stdoutTail: result.passed ? undefined : (result.stdout || '').split('\n').slice(-40).join('\n'),
    stderrTail: result.passed ? undefined : (result.stderr || '').split('\n').slice(-40).join('\n'),
    ok: result.passed,
  };
  record.ok = record.typecheck.ok && record.solution.ok && (record.baseline === null || record.baseline.ok);
  record.workspaces = { baseline: path.join(work, 'baseline'), solution: path.join(work, 'solution') };
  return record;
}

try {
  const args = parseArgs(process.argv.slice(2));
  const ids = await listTaskIds();
  let selected;
  if (args.all) selected = ids;
  else if (args.taskId) {
    if (!ids.includes(args.taskId)) { console.error(`Unknown task: ${args.taskId}`); process.exit(2); }
    selected = [args.taskId];
  } else {
    console.error('Usage: node harness/validate.mjs <task-id>|--all [--scale=smoke|full] [--solution-only] [--baseline-full] [--keep]');
    process.exit(2);
  }
  if (!['smoke', 'full'].includes(args.scale)) { console.error('scale must be smoke or full'); process.exit(2); }
  const baseRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-validate-'));
  const results = [];
  let allOk = true;
  for (const taskId of selected) {
    const record = await validateTask(taskId, args, baseRoot);
    if (!args.keep) {
      record.workspaces = undefined;
    }
    results.push(record);
    allOk = allOk && record.ok;
    console.error(`${record.ok ? 'PASS' : 'FAIL'} ${taskId} scale=${args.scale} baseline=${record.baseline === null ? 'skipped' : record.baseline.ok ? 'failed-as-expected' : record.baseline.timedOut ? 'timed-out' : 'unexpected-pass'} typecheck=${record.typecheck.ok ? 'ok' : 'fail'} solution=${record.solution.ok ? 'pass' : 'fail'} (${record.solution.durationMs}ms)`);
    if (!args.keep) await fsp.rm(path.join(baseRoot, taskId), { recursive: true, force: true });
  }
  if (!args.keep) await fsp.rm(baseRoot, { recursive: true, force: true });
  else console.error(`Kept workspaces under ${baseRoot}`);
  console.log(JSON.stringify({ scale: args.scale, tasks: results, ok: allOk }, null, 2));
  process.exit(allOk ? 0 : 1);
} catch (err) {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
}
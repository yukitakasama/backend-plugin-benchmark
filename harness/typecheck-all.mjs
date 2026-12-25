#!/usr/bin/env node
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listTaskIds, stageTask, applySolution, typecheckWorkspace } from './lib/repo.mjs';

const args = new Set(process.argv.slice(2));
const seedsOnly = args.has('--seeds-only');
const solutionsOnly = args.has('--solutions-only');
const ids = await listTaskIds();
const baseRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-typecheck-'));
const results = [];
let allOk = true;
for (const taskId of ids) {
  const record = { taskId };
  if (!solutionsOnly) {
    const staged = await stageTask(taskId, path.join(baseRoot, taskId, 'seed'));
    const r = await typecheckWorkspace(staged.workdir, { timeoutMs: 180000 });
    record.seed = { ok: r.code === 0, code: r.code, stderrTail: (r.stderr || r.stdout || '').split('\n').slice(-8).join('\n') };
    allOk = allOk && record.seed.ok;
  }
  if (!seedsOnly) {
    const staged = await stageTask(taskId, path.join(baseRoot, taskId, 'solution'));
    await applySolution(taskId, staged.workdir);
    const r = await typecheckWorkspace(staged.workdir, { timeoutMs: 180000 });
    record.solution = { ok: r.code === 0, code: r.code, stderrTail: (r.stderr || r.stdout || '').split('\n').slice(-8).join('\n') };
    allOk = allOk && record.solution.ok;
  }
  results.push(record);
  console.error(`${record.seed && !record.seed.ok || record.solution && !record.solution.ok ? 'FAIL' : 'PASS'} ${taskId}: ${record.seed ? `seed=${record.seed.ok ? 'ok' : 'fail'} ` : ''}${record.solution ? `solution=${record.solution.ok ? 'ok' : 'fail'}` : ''}`);
}
await fsp.rm(baseRoot, { recursive: true, force: true });
console.log(JSON.stringify({ ok: allOk, tasks: results }, null, 2));
process.exit(allOk ? 0 : 1);
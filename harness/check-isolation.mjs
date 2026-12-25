#!/usr/bin/env node
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listTaskIds, stageTask, listWorkdirFiles, TASKS_DIR, pathExists } from './lib/repo.mjs';

const ids = await listTaskIds();
const baseRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'bench-isolation-'));
const results = [];
let allOk = true;
for (const taskId of ids) {
  const errors = [];
  const taskDir = path.join(TASKS_DIR, taskId);
  const promptPath = path.join(taskDir, 'prompt.md');
  const metaPath = path.join(taskDir, 'meta.json');
  const promptExists = await pathExists(promptPath);
  const metaExists = await pathExists(metaPath);
  const testsExist = await pathExists(path.join(taskDir, 'tests'));
  const solutionExists = await pathExists(path.join(taskDir, 'solution'));
  if (!promptExists) errors.push('missing prompt.md');
  if (!metaExists) errors.push('missing meta.json');
  if (!testsExist) errors.push('missing tests/');
  if (!solutionExists) errors.push('missing solution/');
  if (promptExists) {
    const prompt = await fsp.readFile(promptPath, 'utf8');
    if (!prompt.trim()) errors.push('prompt.md is empty');
    if (prompt.includes('验收（隐藏测试）')) errors.push('prompt.md contains the hidden acceptance section');
    if (/solution\/overlay|tests\/[^\s]+\.test/.test(prompt)) errors.push('prompt.md references solution or test files');
  }
  const staged = await stageTask(taskId, path.join(baseRoot, taskId));
  const seedFiles = await listWorkdirFiles(path.join(taskDir, 'seed'));
  if (JSON.stringify(seedFiles) !== JSON.stringify(staged.files)) errors.push('staged file list differs from seed');
  const forbidden = staged.files.filter((f) => f === 'prompt.md' || f === 'meta.json' || f.startsWith('tests/') || f.startsWith('solution/') || f === 'answer.md');
  if (forbidden.length) errors.push(`staged workspace contains forbidden files: ${forbidden.join(', ')}`);
  const ok = errors.length === 0;
  allOk = allOk && ok;
  results.push({ taskId, ok, errors });
  console.error(`${ok ? 'PASS' : 'FAIL'} isolation ${taskId}`);
  await fsp.rm(path.join(baseRoot, taskId), { recursive: true, force: true });
}
await fsp.rm(baseRoot, { recursive: true, force: true });
console.log(JSON.stringify({ ok: allOk, tasks: results }, null, 2));
process.exit(allOk ? 0 : 1);
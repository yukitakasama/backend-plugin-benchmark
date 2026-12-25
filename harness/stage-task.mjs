#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTaskIds, stageTask, createWorkspace, REPO_ROOT } from './lib/repo.mjs';

function usage() {
  console.error('Usage: node harness/stage-task.mjs <task-id> [--out <dir>]');
}

function parseArgs(argv) {
  const args = { out: undefined, taskId: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') { args.out = argv[++i]; }
    else if (a.startsWith('--out=')) { args.out = a.slice('--out='.length); }
    else if (!a.startsWith('--') && !args.taskId) { args.taskId = a; }
    else { throw new Error(`unknown argument: ${a}`); }
  }
  return args;
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (!args.taskId) { usage(); process.exit(2); }
  const ids = await listTaskIds();
  if (!ids.includes(args.taskId)) {
    console.error(`Unknown task: ${args.taskId}`);
    console.error(`Available: ${ids.join(', ')}`);
    process.exit(2);
  }
  let staged;
  if (args.out) {
    const target = path.resolve(args.out);
    const root = REPO_ROOT + path.sep;
    if (target === REPO_ROOT || target.startsWith(root)) {
      throw new Error('Refusing to stage a task inside the benchmark repository (it would expose tests/solutions via relative paths). Use --out outside the repository.');
    }
    staged = await stageTask(args.taskId, target);
  } else {
    staged = await createWorkspace(args.taskId);
  }
  console.log(JSON.stringify({
    taskId: staged.taskId,
    workdir: staged.workdir,
    prompt: staged.promptPath,
    dependenciesCopied: staged.dependenciesCopied,
    files: staged.files,
  }, null, 2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
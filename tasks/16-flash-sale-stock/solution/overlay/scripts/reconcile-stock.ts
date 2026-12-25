import { openDb, migrate } from '../src/db.ts';
import { reconcileStock } from '../src/reconcile.ts';

const dbPath = process.env.DB_PATH || undefined;
const db = openDb(dbPath);
migrate(db);
const fix = process.argv.includes('--fix');
try {
  const report = reconcileStock(db, { fix });
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
} finally {
  db.close();
}

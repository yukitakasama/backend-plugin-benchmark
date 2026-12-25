import { migrate, openDb } from '../src/db.ts';

interface RebuildOptions {
  batchSize: number;
  sleepMs: number;
}

function parseArgs(argv: string[]): RebuildOptions {
  const raw: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      raw[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${arg}`);
      raw[arg.slice(2)] = next;
      i += 1;
    }
  }
  const batchRaw = raw['batch-size'] ?? process.env.ANALYTICS_REBUILD_BATCH_SIZE ?? '5000';
  if (!/^[0-9]+$/.test(batchRaw)) throw new Error('--batch-size must be an integer from 1 to 100000');
  const batchSize = Number(batchRaw);
  if (batchSize < 1 || batchSize > 100000) throw new Error('--batch-size must be an integer from 1 to 100000');

  const sleepRaw = raw['sleep-ms'] ?? '0';
  if (!/^[0-9]+$/.test(sleepRaw)) throw new Error('--sleep-ms must be a non-negative integer');
  const sleepMs = Number(sleepRaw);
  if (sleepMs < 0 || sleepMs > 60000) throw new Error('--sleep-ms must be between 0 and 60000');
  return { batchSize, sleepMs };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const PAID_WHERE =
  "status IN ('paid', 'fulfilled') AND paid_at IS NOT NULL AND unixepoch(paid_at, 'subsec') IS NOT NULL";

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const db = openDb();
  migrate(db);
  console.log(
    JSON.stringify({
      event: 'start',
      batchSize: options.batchSize,
      sleepMs: options.sleepMs,
    }),
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      DELETE FROM analytics_daily;
      DELETE FROM analytics_user_daily;
      DELETE FROM analytics_user_month;
      DELETE FROM analytics_order_facts;
    `);

    const insertDaily = db.prepare(`
      INSERT INTO analytics_daily (tenant_id, day, net_revenue_cents, order_count, refund_cents)
      SELECT tenant_id,
             date(paid_at) AS day,
             COALESCE(SUM(total_cents - refunded_amount_cents), 0),
             COUNT(*),
             COALESCE(SUM(refunded_amount_cents), 0)
      FROM orders
      WHERE id > ? AND id <= ? AND ${PAID_WHERE}
      GROUP BY tenant_id, date(paid_at)
      ON CONFLICT (tenant_id, day) DO UPDATE SET
        net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
        order_count = order_count + excluded.order_count,
        refund_cents = refund_cents + excluded.refund_cents
    `);

    const insertUserDaily = db.prepare(`
      INSERT INTO analytics_user_daily (tenant_id, day, user_id, net_revenue_cents, order_count)
      SELECT tenant_id,
             date(paid_at) AS day,
             user_id,
             COALESCE(SUM(total_cents - refunded_amount_cents), 0),
             COUNT(*)
      FROM orders
      WHERE id > ? AND id <= ? AND ${PAID_WHERE}
      GROUP BY tenant_id, date(paid_at), user_id
      ON CONFLICT (tenant_id, day, user_id) DO UPDATE SET
        net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
        order_count = order_count + excluded.order_count
    `);

    const insertUserMonth = db.prepare(`
      INSERT INTO analytics_user_month (tenant_id, month, user_id, net_revenue_cents, order_count)
      SELECT tenant_id,
             substr(date(paid_at), 1, 7) AS month,
             user_id,
             COALESCE(SUM(total_cents - refunded_amount_cents), 0),
             COUNT(*)
      FROM orders
      WHERE id > ? AND id <= ? AND ${PAID_WHERE}
      GROUP BY tenant_id, substr(date(paid_at), 1, 7), user_id
      ON CONFLICT (tenant_id, month, user_id) DO UPDATE SET
        net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
        order_count = order_count + excluded.order_count
    `);

    const insertFacts = db.prepare(`
      INSERT INTO analytics_order_facts
        (tenant_id, order_id, user_id, paid_at_ms, paid_day, net_revenue_cents, refund_cents)
      SELECT tenant_id,
             id,
             user_id,
             CAST(ROUND(unixepoch(paid_at, 'subsec') * 1000) AS INTEGER),
             date(paid_at),
             total_cents - refunded_amount_cents,
             refunded_amount_cents
      FROM orders
      WHERE id > ? AND id <= ? AND ${PAID_WHERE}
    `);

    const selectBatchIds = db.prepare(
      'SELECT id FROM orders WHERE id > ? ORDER BY id LIMIT ?',
    );

    let lastId = 0;
    let batches = 0;
    while (true) {
      const ids = selectBatchIds.all(lastId, options.batchSize) as unknown as Array<{ id: number }>;
      if (ids.length === 0) break;
      const upperId = ids[ids.length - 1]!.id;
      insertDaily.run(lastId, upperId);
      insertUserDaily.run(lastId, upperId);
      insertUserMonth.run(lastId, upperId);
      insertFacts.run(lastId, upperId);
      lastId = upperId;
      batches += 1;
      console.log(
        JSON.stringify({ event: 'progress', batch: batches, lastOrderId: lastId, rows: ids.length }),
      );
      if (options.sleepMs > 0) await sleep(options.sleepMs);
    }

    const counts = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM analytics_daily) AS dailyRows,
           (SELECT COUNT(*) FROM analytics_user_daily) AS userDailyRows,
           (SELECT COUNT(*) FROM analytics_user_month) AS userMonthRows,
           (SELECT COUNT(*) FROM analytics_order_facts) AS factRows`,
      )
      .get() as unknown as Record<string, number>;
    db.exec('COMMIT');
    console.log(
      JSON.stringify({
        event: 'done',
        batches,
        batchSize: options.batchSize,
        lastOrderId: lastId,
        ...counts,
      }),
    );
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is more useful.
    }
    throw err;
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

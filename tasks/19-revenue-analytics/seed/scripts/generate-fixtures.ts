import { migrate, openDb, type Database } from '../src/db.ts';

interface FixtureOptions {
  tenants: number;
  users: number;
  orders: number;
  items: number;
  days: number;
  start: string;
  seed: number;
}

const DEFAULTS: FixtureOptions = {
  tenants: 8,
  users: 100_000,
  orders: 1_000_000,
  items: 3_000_000,
  days: 366,
  start: '2024-01-01',
  seed: 1,
};

function parseArgs(argv: string[]): FixtureOptions {
  const raw: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      raw[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`missing value for ${arg}`);
      }
      raw[arg.slice(2)] = next;
      i += 1;
    }
  }

  const numberOption = (name: keyof FixtureOptions, fallback: number): number => {
    const value = raw[name];
    if (value === undefined) return fallback;
    if (!/^[0-9]+$/.test(value)) throw new Error(`--${name} must be a non-negative integer`);
    return Number(value);
  };

  const options: FixtureOptions = {
    tenants: numberOption('tenants', DEFAULTS.tenants),
    users: numberOption('users', DEFAULTS.users),
    orders: numberOption('orders', DEFAULTS.orders),
    items: numberOption('items', DEFAULTS.items),
    days: numberOption('days', DEFAULTS.days),
    start: raw.start ?? DEFAULTS.start,
    seed: numberOption('seed', DEFAULTS.seed),
  };

  if (options.tenants < 1) throw new Error('--tenants must be >= 1');
  if (options.users < options.tenants) throw new Error('--users must be >= --tenants');
  if (options.orders < 0) throw new Error('--orders must be >= 0');
  if (options.items < 0) throw new Error('--items must be >= 0');
  if (options.items > 0 && options.orders < 1) throw new Error('--items requires --orders >= 1');
  if (options.days < 1 || options.days > 3650) throw new Error('--days must be between 1 and 3650');
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(options.start)) {
    throw new Error('--start must be YYYY-MM-DD');
  }
  const startMs = Date.parse(`${options.start}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || new Date(startMs).toISOString().slice(0, 10) !== options.start) {
    throw new Error('--start must be a valid UTC calendar date');
  }
  return options;
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class BatchInserter {
  private readonly db: Database;
  private readonly table: string;
  private readonly columns: string[];
  private readonly batchSize: number;
  private rows: unknown[][] = [];
  private params: Array<string | number | null> = [];

  constructor(db: Database, table: string, columns: string[], batchSize: number) {
    this.db = db;
    this.table = table;
    this.columns = columns;
    this.batchSize = batchSize;
  }

  add(values: Array<string | number | null>): void {
    this.rows.push(values);
    for (const value of values) this.params.push(value);
    if (this.rows.length >= this.batchSize) this.flush();
  }

  flush(): void {
    if (this.rows.length === 0) return;
    const placeholder = `(${this.columns.map(() => '?').join(', ')})`;
    const sql = `INSERT INTO ${this.table} (${this.columns.join(', ')}) VALUES ${this.rows
      .map(() => placeholder)
      .join(', ')}`;
    this.db.prepare(sql).run(...this.params);
    this.rows = [];
    this.params = [];
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const db = openDb();
  migrate(db);

  const existing = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM tenants) AS tenants,
         (SELECT COUNT(*) FROM users) AS users,
         (SELECT COUNT(*) FROM orders) AS orders,
         (SELECT COUNT(*) FROM order_items) AS items`,
    )
    .get() as { tenants: number; users: number; orders: number; items: number };
  if (existing.tenants || existing.users || existing.orders || existing.items) {
    throw new Error('fixture generation requires empty tenants/users/orders/order_items tables');
  }

  const rng = makeRng(options.seed);
  const randomInt = (max: number): number => Math.floor(rng() * max);
  const startMs = Date.parse(`${options.start}T00:00:00.000Z`);
  const baseUsers = Math.floor(options.users / options.tenants);
  const extraUsers = options.users % options.tenants;

  db.exec('BEGIN IMMEDIATE');
  try {
    const tenantInserter = new BatchInserter(db, 'tenants', ['id', 'name'], 100);
    for (let t = 1; t <= options.tenants; t += 1) {
      tenantInserter.add([`tenant-${t}`, `Tenant ${t}`]);
    }
    tenantInserter.flush();

    const userInserter = new BatchInserter(db, 'users', ['tenant_id', 'id', 'name'], 1000);
    for (let t = 1; t <= options.tenants; t += 1) {
      const count = baseUsers + (t <= extraUsers ? 1 : 0);
      for (let k = 1; k <= count; k += 1) {
        userInserter.add([`tenant-${t}`, `u-${t}-${k}`, `用户${t}-${k}`]);
      }
    }
    userInserter.flush();

    const orderInserter = new BatchInserter(
      db,
      'orders',
      ['id', 'tenant_id', 'user_id', 'status', 'total_cents', 'refunded_amount_cents', 'created_at', 'paid_at'],
      500,
    );
    const dayMs = 86_400_000;
    for (let i = 1; i <= options.orders; i += 1) {
      const tenantIndex = ((i - 1) % options.tenants) + 1;
      const usersInTenant = baseUsers + (tenantIndex <= extraUsers ? 1 : 0);
      const userId = `u-${tenantIndex}-${randomInt(usersInTenant) + 1}`;
      const createdMs =
        startMs + randomInt(options.days) * dayMs + randomInt(86_400) * 1000 + randomInt(1000);
      const statusRoll = randomInt(100);
      const status =
        statusRoll < 80 ? 'paid' : statusRoll < 90 ? 'fulfilled' : statusRoll < 95 ? 'pending' : 'cancelled';
      const isPaid = status === 'paid' || status === 'fulfilled';
      const totalCents = 100 + randomInt(499_901);
      let refundedCents = 0;
      if (isPaid) {
        const refundRoll = randomInt(100);
        if (refundRoll < 8) refundedCents = totalCents;
        else if (refundRoll < 18) refundedCents = 1 + randomInt(totalCents - 1);
      }
      const paidMs = isPaid ? createdMs + randomInt(3 * 3_600_000 + 1) : null;
      orderInserter.add([
        i,
        `tenant-${tenantIndex}`,
        userId,
        status,
        totalCents,
        refundedCents,
        new Date(createdMs).toISOString(),
        paidMs === null ? null : new Date(paidMs).toISOString(),
      ]);
    }
    orderInserter.flush();

    if (options.items > 0) {
      const itemInserter = new BatchInserter(
        db,
        'order_items',
        ['order_id', 'product_id', 'quantity', 'unit_price_cents'],
        1000,
      );
      for (let i = 0; i < options.items; i += 1) {
        itemInserter.add([
          (i % options.orders) + 1,
          `sku-${randomInt(5000) + 1}`,
          randomInt(3) + 1,
          randomInt(100_000) + 1,
        ]);
      }
      itemInserter.flush();
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  console.log(
    JSON.stringify({
      ok: true,
      tenants: options.tenants,
      users: options.users,
      orders: options.orders,
      items: options.items,
      start: options.start,
      days: options.days,
      seed: options.seed,
    }),
  );
  db.close();
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

import { openDb, migrate } from '../src/db.ts';

const rawArgs = process.argv.slice(2);

function getIntArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  let value: string | undefined;
  const inline = rawArgs.find((arg) => arg.startsWith(prefix));
  if (inline) value = inline.slice(prefix.length);
  const index = rawArgs.indexOf(`--${name}`);
  if (index >= 0) value = rawArgs[index + 1];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid --${name}: ${value}`);
  return parsed;
}

const customersCount = getIntArg('customers', 100000);
const ordersCount = getIntArg('orders', 100000);
const itemsPerOrder = getIntArg('itemsPerOrder', 3);
const dbPath = process.env.DB_PATH || undefined;

const db = openDb(dbPath);
migrate(db);

const statuses = ['pending', 'paid', 'cancelled'];
const base = Date.parse('2026-01-01T00:00:00.000Z');
const insertCustomer = db.prepare('INSERT INTO customers (id, name, email, created_at) VALUES (?, ?, ?, ?)');
const insertOrder = db.prepare('INSERT INTO orders (id, customer_id, status, total_cents, created_at) VALUES (?, ?, ?, ?, ?)');
const insertItem = db.prepare('INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)');

db.exec('BEGIN IMMEDIATE');
try {
  db.exec('DELETE FROM order_items');
  db.exec('DELETE FROM orders');
  db.exec('DELETE FROM customers');
  for (let i = 1; i <= customersCount; i += 1) {
    insertCustomer.run(i, `Customer ${i}`, `customer${i}@example.com`, '2026-01-01T00:00:00.000Z');
  }
  for (let i = 1; i <= ordersCount; i += 1) {
    const customerId = i % 100 === 0 ? null : ((i - 1) % Math.max(customersCount, 1)) + 1;
    const createdAt = new Date(base + i * 1000).toISOString();
    insertOrder.run(i, customerId, statuses[(i - 1) % statuses.length], (i * 137) % 100000, createdAt);
    for (let j = 0; j < itemsPerOrder; j += 1) {
      insertItem.run(i, (j % 50) + 1, 1, 100 + j);
    }
  }
  db.exec('COMMIT');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
  throw error;
} finally {
  db.close();
}

console.log(`seeded customers=${customersCount} orders=${ordersCount} items=${ordersCount * itemsPerOrder}`);
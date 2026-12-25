import type { Database } from './db.ts';
import {
  bucketStartForDay,
  listBuckets,
  splitByUtcDay,
  splitByUtcMonth,
  type GroupBy,
} from './time.ts';

export interface RevenueQuery {
  fromMs: number;
  toMs: number;
  groupBy: GroupBy;
  topUsersLimit: number;
}

export interface RevenueBucket {
  bucketStart: string;
  netRevenueCents: number;
  orderCount: number;
  refundCents: number;
}

export interface TopUser {
  userId: string;
  name: string;
  netRevenueCents: number;
  orderCount: number;
}

export interface RevenueResponse {
  summary: {
    netRevenueCents: number;
    orderCount: number;
    refundCents: number;
  };
  buckets: RevenueBucket[];
  topUsers: TopUser[];
}

interface AggregatedRow {
  day: string;
  net: number;
  order_count: number;
  refund: number;
}

interface TopRow {
  user_id: string;
  net_revenue_cents: number;
  order_count: number;
}

interface SqlPiece {
  sql: string;
  params: Array<string | number>;
}

function queryDailyRows(db: Database, tenantId: string, fromDay: string, toDayExclusive: string): AggregatedRow[] {
  return db
    .prepare(
      `SELECT day, net_revenue_cents AS net, order_count, refund_cents AS refund
       FROM analytics_daily
       WHERE tenant_id = ? AND day >= ? AND day < ?`,
    )
    .all(tenantId, fromDay, toDayExclusive) as unknown as AggregatedRow[];
}

function queryFactDayRows(db: Database, tenantId: string, fromMs: number, toMs: number): AggregatedRow[] {
  return db
    .prepare(
      `SELECT paid_day AS day,
              SUM(net_revenue_cents) AS net,
              COUNT(*) AS order_count,
              SUM(refund_cents) AS refund
       FROM analytics_order_facts
       WHERE tenant_id = ? AND paid_at_ms >= ? AND paid_at_ms < ?
       GROUP BY paid_day`,
    )
    .all(tenantId, fromMs, toMs) as unknown as AggregatedRow[];
}

function addToBucket(
  buckets: Map<string, RevenueBucket>,
  day: string,
  groupBy: GroupBy,
  net: number,
  orderCount: number,
  refund: number,
): void {
  const bucket = buckets.get(bucketStartForDay(day, groupBy));
  if (!bucket) return;
  bucket.netRevenueCents += net;
  bucket.orderCount += orderCount;
  bucket.refundCents += refund;
}

function queryTopUsers(db: Database, tenantId: string, query: RevenueQuery): TopUser[] {
  const pieces: SqlPiece[] = [];
  const monthSplit = splitByUtcMonth(query.fromMs, query.toMs);

  if (monthSplit.fullMonthStart !== null && monthSplit.fullMonthEnd !== null) {
    pieces.push({
      sql:
        `SELECT user_id, SUM(net_revenue_cents) AS net, SUM(order_count) AS cnt
         FROM analytics_user_month
         WHERE tenant_id = ? AND month >= ? AND month < ?
         GROUP BY user_id`,
      params: [tenantId, monthSplit.fullMonthStart, monthSplit.fullMonthEnd],
    });
  }

  for (const monthEdge of monthSplit.edgeRanges) {
    const daySplit = splitByUtcDay(monthEdge.fromMs, monthEdge.toMs);
    if (daySplit.fullDayStart !== null && daySplit.fullDayEnd !== null) {
      pieces.push({
        sql:
          `SELECT user_id, SUM(net_revenue_cents) AS net, SUM(order_count) AS cnt
           FROM analytics_user_daily
           WHERE tenant_id = ? AND day >= ? AND day < ?
           GROUP BY user_id`,
        params: [tenantId, daySplit.fullDayStart, daySplit.fullDayEnd],
      });
    }
    for (const edge of daySplit.edgeRanges) {
      pieces.push({
        sql:
          `SELECT user_id, SUM(net_revenue_cents) AS net, COUNT(*) AS cnt
           FROM analytics_order_facts
           WHERE tenant_id = ? AND paid_at_ms >= ? AND paid_at_ms < ?
           GROUP BY user_id`,
        params: [tenantId, edge.fromMs, edge.toMs],
      });
    }
  }

  if (pieces.length === 0) return [];

  const unionSql = pieces.map((piece) => piece.sql).join(' UNION ALL ');
  const sql = `
    SELECT user_id,
           SUM(net) AS net_revenue_cents,
           SUM(cnt) AS order_count
    FROM (${unionSql})
    GROUP BY user_id
    ORDER BY net_revenue_cents DESC, user_id ASC
    LIMIT ?
  `;
  const params: Array<string | number> = pieces.flatMap((piece) => piece.params);
  params.push(query.topUsersLimit);
  const rows = db.prepare(sql).all(...params) as unknown as TopRow[];
  if (rows.length === 0) return [];

  const nameRows = db
    .prepare(
      `SELECT id, name FROM users
       WHERE tenant_id = ? AND id IN (${rows.map(() => '?').join(', ')})`,
    )
    .all(tenantId, ...rows.map((row) => row.user_id)) as unknown as Array<{ id: string; name: string }>;
  const names = new Map(nameRows.map((row) => [row.id, row.name]));

  return rows.map((row) => ({
    userId: row.user_id,
    name: names.get(row.user_id) ?? row.user_id,
    netRevenueCents: row.net_revenue_cents,
    orderCount: row.order_count,
  }));
}

export function getRevenueAnalytics(
  db: Database,
  tenantId: string,
  query: RevenueQuery,
): RevenueResponse {
  const bucketKeys = listBuckets(query.fromMs, query.toMs, query.groupBy);
  const bucketMap = new Map<string, RevenueBucket>();
  for (const bucketStart of bucketKeys) {
    bucketMap.set(bucketStart, {
      bucketStart,
      netRevenueCents: 0,
      orderCount: 0,
      refundCents: 0,
    });
  }

  const daySplit = splitByUtcDay(query.fromMs, query.toMs);
  if (daySplit.fullDayStart !== null && daySplit.fullDayEnd !== null) {
    for (const row of queryDailyRows(db, tenantId, daySplit.fullDayStart, daySplit.fullDayEnd)) {
      addToBucket(bucketMap, row.day, query.groupBy, row.net, row.order_count, row.refund);
    }
  }
  for (const edge of daySplit.edgeRanges) {
    for (const row of queryFactDayRows(db, tenantId, edge.fromMs, edge.toMs)) {
      addToBucket(bucketMap, row.day, query.groupBy, row.net, row.order_count, row.refund);
    }
  }

  const buckets = bucketKeys.map((bucketStart) => bucketMap.get(bucketStart)!);
  const summary = buckets.reduce(
    (acc, bucket) => ({
      netRevenueCents: acc.netRevenueCents + bucket.netRevenueCents,
      orderCount: acc.orderCount + bucket.orderCount,
      refundCents: acc.refundCents + bucket.refundCents,
    }),
    { netRevenueCents: 0, orderCount: 0, refundCents: 0 },
  );

  return {
    summary,
    buckets,
    topUsers: queryTopUsers(db, tenantId, query),
  };
}

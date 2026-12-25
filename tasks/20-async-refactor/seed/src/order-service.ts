import { getConfig } from './config.ts';
import { getCurrentContext } from './context.ts';
import { getDb } from './db.ts';
import { AppError } from './errors.ts';
import { orderEvents, type OrderEventType } from './events.ts';
import { fetchJson } from './http-client.ts';
import { logInfo } from './logger.ts';
import {
  findOrderById,
  insertAuditEvent,
  insertOrder,
  updateOrderStatus,
  type OrderRow,
} from './repository.ts';
import { getCachedOrder } from './cache.ts';

export interface CreateOrderInput {
  customerEmail: string;
  amountCents: number;
  currency: string;
}

export interface FulfillOptions {
  signal?: AbortSignal;
  upstreamUrl?: string;
  timeoutMs?: number;
}

export interface OrderView {
  id: number;
  tenantId: string;
  userId: string;
  customerEmail: string;
  status: string;
  amountCents: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
}

export function toOrderView(row: OrderRow): OrderView {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    customerEmail: row.customer_email,
    status: row.status,
    amountCents: row.amount_cents,
    currency: row.currency,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeCreateInput(input: CreateOrderInput): CreateOrderInput {
  const details: Array<{ field: string; reason: string }> = [];
  const rawEmail = typeof input?.customerEmail === 'string' ? input.customerEmail : '';
  const email = rawEmail.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    details.push({ field: 'customerEmail', reason: 'must be a valid email address' });
  }
  const amount = input?.amountCents;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
    details.push({ field: 'amountCents', reason: 'must be a positive integer' });
  }
  const rawCurrency = typeof input?.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(rawCurrency)) {
    details.push({ field: 'currency', reason: 'must be a 3-letter currency code' });
  }
  if (details.length > 0) {
    throw new AppError('Invalid order input', 'VALIDATION_ERROR', 400, details);
  }
  return {
    customerEmail: email,
    amountCents: amount as number,
    currency: rawCurrency,
  };
}

function notFoundError(): AppError {
  return new AppError('Order not found', 'ORDER_NOT_FOUND', 404);
}

function emitOrderEvent(type: OrderEventType, orderId: number): void {
  const context = getCurrentContext();
  orderEvents.emit(type, {
    type,
    orderId,
    tenantId: context.tenantId,
    userId: context.userId,
    requestId: context.requestId,
  });
}

export function createOrder(
  input: CreateOrderInput,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  let normalized: CreateOrderInput;
  try {
    normalized = normalizeCreateInput(input);
  } catch (err) {
    queueMicrotask(() => cb(err as Error));
    return;
  }
  const context = getCurrentContext();
  insertOrder(
    getDb(),
    {
      tenantId: context.tenantId,
      userId: context.userId,
      ...normalized,
    },
    (err, row) => {
      if (err) {
        queueMicrotask(() => cb(err));
        return;
      }
      if (!row) {
        queueMicrotask(() => cb(new Error('Order insert returned no row')));
        return;
      }
      const auditContext = getCurrentContext();
      insertAuditEvent(
        getDb(),
        {
          tenantId: auditContext.tenantId,
          userId: auditContext.userId,
          requestId: auditContext.requestId,
          action: 'order.created',
          orderId: row.id,
        },
        (auditErr) => {
          if (auditErr) {
            queueMicrotask(() => cb(auditErr));
            return;
          }
          queueMicrotask(() => cb(null, toOrderView(row)));
        },
      );
    },
  );
}

export function getOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  getCachedOrder(getDb(), id, (err, row) => {
    if (err) {
      queueMicrotask(() => cb(err));
      return;
    }
    if (!row) {
      queueMicrotask(() => cb(notFoundError()));
      return;
    }
    const context = getCurrentContext();
    logInfo('service.order.get', { orderId: id });
    insertAuditEvent(
      getDb(),
      {
        tenantId: context.tenantId,
        userId: context.userId,
        requestId: context.requestId,
        action: 'order.viewed',
        orderId: id,
      },
      (auditErr) => {
        if (auditErr) {
          queueMicrotask(() => cb(auditErr));
          return;
        }
        queueMicrotask(() => cb(null, toOrderView(row)));
      },
    );
  });
}

export function payOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  findOrderById(getDb(), id, (err, row) => {
    if (err) {
      queueMicrotask(() => cb(err));
      return;
    }
    if (!row) {
      queueMicrotask(() => cb(notFoundError()));
      return;
    }
    if (row.status !== 'pending') {
      const message = row.status === 'paid' ? 'Order is already paid' : 'Order is not payable';
      // Baseline: ad-hoc Error without a classification or status code.
      queueMicrotask(() => cb(new Error(message)));
      return;
    }
    updateOrderStatus(getDb(), id, 'paid', (updateErr, updated) => {
      if (updateErr) {
        queueMicrotask(() => cb(updateErr));
        return;
      }
      if (!updated) {
        queueMicrotask(() => cb(notFoundError()));
        return;
      }
      const context = getCurrentContext();
      insertAuditEvent(
        getDb(),
        {
          tenantId: context.tenantId,
          userId: context.userId,
          requestId: context.requestId,
          action: 'order.paid',
          orderId: id,
        },
        (auditErr) => {
          if (auditErr) {
            queueMicrotask(() => cb(auditErr));
            return;
          }
          emitOrderEvent('order.paid', id);
          setTimeout(() => {
            logInfo('timer.callback', { action: 'order.paid', orderId: id });
          }, 5);
          queueMicrotask(() => cb(null, toOrderView(updated)));
        },
      );
    });
  });
}

export function fulfillOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  findOrderById(getDb(), id, (err, row) => {
    if (err) {
      queueMicrotask(() => cb(err));
      return;
    }
    if (!row) {
      queueMicrotask(() => cb(notFoundError()));
      return;
    }
    if (row.status !== 'paid') {
      queueMicrotask(() => cb(new Error('Order is not payable')));
      return;
    }
    // Baseline: ignores transport errors, non-2xx statuses, and cancellation.
    fetchJson(getConfig().upstreamUrl, (_fetchErr, result) => {
      if (result && result.status >= 400) {
        // status is intentionally ignored in the baseline
      }
      updateOrderStatus(getDb(), id, 'fulfilled', (updateErr, updated) => {
        if (updateErr) {
          queueMicrotask(() => cb(updateErr));
          return;
        }
        if (!updated) {
          queueMicrotask(() => cb(notFoundError()));
          return;
        }
        const context = getCurrentContext();
        insertAuditEvent(
          getDb(),
          {
            tenantId: context.tenantId,
            userId: context.userId,
            requestId: context.requestId,
            action: 'order.fulfilled',
            orderId: id,
          },
          (auditErr) => {
            if (auditErr) {
              queueMicrotask(() => cb(auditErr));
              return;
            }
            emitOrderEvent('order.fulfilled', id);
            setTimeout(() => {
              logInfo('timer.callback', { action: 'order.fulfilled', orderId: id });
            }, 5);
            queueMicrotask(() => cb(null, toOrderView(updated)));
          },
        );
      });
    });
  });
}

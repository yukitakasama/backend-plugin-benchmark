import { deliverCallback } from './callback.ts';
import { getConfig } from './config.ts';
import { getCurrentContext, type RequestContext } from './context.ts';
import { getDb } from './db.ts';
import { AppError, classifyError, createAbortError } from './errors.ts';
import { orderEvents, type OrderEventType } from './events.ts';
import { fetchJsonAsync } from './http-client.ts';
import { logInfo } from './logger.ts';
import {
  findOrderByIdAsync,
  insertAuditEventAsync,
  insertOrderAsync,
  updateOrderStatusAsync,
  type OrderRow,
} from './repository.ts';
import { getCachedOrderAsync } from './cache.ts';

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
  const record = (input && typeof input === 'object' ? input : {}) as Partial<CreateOrderInput>;
  const rawEmail = typeof record.customerEmail === 'string' ? record.customerEmail : '';
  const email = rawEmail.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    details.push({ field: 'customerEmail', reason: 'must be a valid email address' });
  }
  const amount = record.amountCents;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
    details.push({ field: 'amountCents', reason: 'must be a positive integer' });
  }
  const rawCurrency = typeof record.currency === 'string' ? record.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(rawCurrency)) {
    details.push({ field: 'currency', reason: 'must be a 3-letter currency code' });
  }
  if (details.length > 0) {
    throw new AppError('Invalid order input', 'VALIDATION_ERROR', 400, details, {
      kind: 'validation',
    });
  }
  return {
    customerEmail: email,
    amountCents: amount as number,
    currency: rawCurrency,
  };
}

function notFoundError(): AppError {
  return new AppError('Order not found', 'ORDER_NOT_FOUND', 404, undefined, {
    kind: 'notFound',
  });
}

function conflictError(message: string, code: string): AppError {
  return new AppError(message, code, 409, undefined, { kind: 'conflict' });
}

function isOwnedBy(row: OrderRow | undefined, context: RequestContext): row is OrderRow {
  return (
    row !== undefined &&
    row.tenant_id === context.tenantId &&
    row.user_id === context.userId
  );
}

function emitOrderEvent(type: OrderEventType, orderId: number, context: RequestContext): void {
  orderEvents.emit(type, {
    type,
    orderId,
    tenantId: context.tenantId,
    userId: context.userId,
    requestId: context.requestId,
  });
}

function schedulePostTransitionTimer(type: OrderEventType, orderId: number): void {
  setTimeout(() => {
    logInfo('timer.callback', { action: type, orderId });
  }, 5);
}

export async function createOrderAsync(input: CreateOrderInput): Promise<OrderView> {
  try {
    const normalized = normalizeCreateInput(input);
    const context = getCurrentContext();
    const db = getDb();
    const row = await insertOrderAsync(db, {
      tenantId: context.tenantId,
      userId: context.userId,
      ...normalized,
    });
    await insertAuditEventAsync(db, {
      tenantId: context.tenantId,
      userId: context.userId,
      requestId: context.requestId,
      action: 'order.created',
      orderId: row.id,
    });
    return toOrderView(row);
  } catch (err) {
    throw classifyError(err);
  }
}

export async function getOrderAsync(id: number): Promise<OrderView> {
  try {
    const context = getCurrentContext();
    const row = await getCachedOrderAsync(getDb(), id);
    if (!isOwnedBy(row, context)) throw notFoundError();
    logInfo('service.order.get', { orderId: id });
    await insertAuditEventAsync(getDb(), {
      tenantId: context.tenantId,
      userId: context.userId,
      requestId: context.requestId,
      action: 'order.viewed',
      orderId: id,
    });
    return toOrderView(row);
  } catch (err) {
    throw classifyError(err);
  }
}

export async function payOrderAsync(id: number): Promise<OrderView> {
  try {
    const context = getCurrentContext();
    const db = getDb();
    const row = await findOrderByIdAsync(db, id);
    if (!isOwnedBy(row, context)) throw notFoundError();
    if (row.status !== 'pending') {
      if (row.status === 'paid') {
        throw conflictError('Order is already paid', 'ORDER_ALREADY_PAID');
      }
      throw conflictError('Order is not payable', 'ORDER_NOT_PAYABLE');
    }
    const updated = await updateOrderStatusAsync(db, id, 'paid');
    if (!updated) throw notFoundError();
    await insertAuditEventAsync(db, {
      tenantId: context.tenantId,
      userId: context.userId,
      requestId: context.requestId,
      action: 'order.paid',
      orderId: id,
    });
    emitOrderEvent('order.paid', id, context);
    schedulePostTransitionTimer('order.paid', id);
    return toOrderView(updated);
  } catch (err) {
    throw classifyError(err);
  }
}

export async function fulfillOrderAsync(
  id: number,
  options: FulfillOptions = {},
): Promise<OrderView> {
  const signal = options.signal;
  try {
    if (signal?.aborted) throw createAbortError();
    const context = getCurrentContext();
    const db = getDb();
    const row = await findOrderByIdAsync(db, id);
    if (signal?.aborted) throw createAbortError();
    if (!isOwnedBy(row, context)) throw notFoundError();
    if (row.status !== 'paid') {
      throw conflictError('Order is not payable', 'ORDER_NOT_PAYABLE');
    }

    const upstreamUrl = options.upstreamUrl || getConfig().upstreamUrl;
    const timeoutMs = options.timeoutMs ?? getConfig().upstreamTimeoutMs;
    await fetchJsonAsync(upstreamUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: id,
        tenantId: context.tenantId,
        userId: context.userId,
      }),
      signal,
      timeoutMs,
    });

    // No new step is allowed after the caller aborts. The repository async
    // functions below execute their synchronous sqlite work immediately, so
    // the status update and audit insert happen in one uninterrupted turn
    // after this final check.
    if (signal?.aborted) throw createAbortError();
    const updatePromise = updateOrderStatusAsync(db, id, 'fulfilled');
    const auditPromise = insertAuditEventAsync(db, {
      tenantId: context.tenantId,
      userId: context.userId,
      requestId: context.requestId,
      action: 'order.fulfilled',
      orderId: id,
    });
    const [updated] = await Promise.all([updatePromise, auditPromise]);
    if (!updated) throw notFoundError();

    emitOrderEvent('order.fulfilled', id, context);
    schedulePostTransitionTimer('order.fulfilled', id);
    return toOrderView(updated);
  } catch (err) {
    if (signal?.aborted) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw createAbortError();
    }
    throw classifyError(err);
  }
}

export function createOrder(
  input: CreateOrderInput,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  deliverCallback(cb, createOrderAsync(input));
}

export function getOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  deliverCallback(cb, getOrderAsync(id));
}

export function payOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
): void {
  deliverCallback(cb, payOrderAsync(id));
}

export function fulfillOrder(
  id: number,
  cb: (err: Error | null, order?: OrderView) => void,
  options: FulfillOptions = {},
): void {
  deliverCallback(cb, fulfillOrderAsync(id, options));
}

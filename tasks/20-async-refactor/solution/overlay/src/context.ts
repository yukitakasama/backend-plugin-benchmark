import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
  tenantId: string;
  userId: string;
}

export const DEFAULT_CONTEXT: RequestContext = Object.freeze({
  requestId: '',
  tenantId: 'public',
  userId: 'anonymous',
});

const storage = new AsyncLocalStorage<RequestContext>();

function normalizeContext(context: Partial<RequestContext> | undefined): RequestContext {
  return {
    requestId: typeof context?.requestId === 'string' ? context.requestId : '',
    tenantId: typeof context?.tenantId === 'string' && context.tenantId ? context.tenantId : 'public',
    userId: typeof context?.userId === 'string' && context.userId ? context.userId : 'anonymous',
  };
}

// Legacy entry points stay exported for compatibility. New code should use
// runWithContext so the context is scoped to an async execution tree.
export function setRequestContext(context: RequestContext): void {
  storage.enterWith(normalizeContext(context));
}

export function clearRequestContext(): void {
  storage.enterWith({ ...DEFAULT_CONTEXT });
}

export function getCurrentContext(): RequestContext {
  const context = storage.getStore();
  if (!context) return { ...DEFAULT_CONTEXT };
  return { ...context };
}

export function runWithContext<T>(
  context: RequestContext,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return storage.run(normalizeContext(context), fn);
}

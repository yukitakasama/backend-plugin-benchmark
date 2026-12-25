export interface RequestContext {
  requestId: string;
  tenantId: string;
  userId: string;
}

export const DEFAULT_CONTEXT: RequestContext = {
  requestId: '',
  tenantId: 'public',
  userId: 'anonymous',
};

// Baseline: request state lives in module-level mutable variables. Concurrent
// requests overwrite each other and timers read whatever was written last.
let currentRequestId = '';
let currentTenant = 'public';
let currentUser = 'anonymous';

export function setRequestContext(context: RequestContext): void {
  currentRequestId = context.requestId || '';
  currentTenant = context.tenantId || 'public';
  currentUser = context.userId || 'anonymous';
}

export function clearRequestContext(): void {
  currentRequestId = '';
  currentTenant = 'public';
  currentUser = 'anonymous';
}

export function getCurrentContext(): RequestContext {
  return {
    requestId: currentRequestId,
    tenantId: currentTenant,
    userId: currentUser,
  };
}

export function runWithContext<T>(
  context: RequestContext,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  setRequestContext(context);
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<T>).then === 'function') {
      return Promise.resolve(result).finally(() => clearRequestContext());
    }
    clearRequestContext();
    return result;
  } catch (err) {
    clearRequestContext();
    throw err;
  }
}

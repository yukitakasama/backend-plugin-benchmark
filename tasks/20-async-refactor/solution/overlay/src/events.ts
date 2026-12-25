import { EventEmitter } from 'node:events';
import { logInfo } from './logger.ts';

export type OrderEventType = 'order.paid' | 'order.fulfilled';

export interface OrderEvent {
  type: OrderEventType;
  orderId: number;
  tenantId: string;
  userId: string;
  requestId: string;
}

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(100);

function attachListener(type: OrderEventType): void {
  orderEvents.on(type, (event: OrderEvent) => {
    // The timer is created while the emitter is running inside the request
    // context, so AsyncLocalStorage keeps the same store for this callback.
    setTimeout(() => {
      logInfo('event.listener', {
        type: event.type,
        action: event.type,
        orderId: event.orderId,
      });
    }, 5);
  });
}

attachListener('order.paid');
attachListener('order.fulfilled');

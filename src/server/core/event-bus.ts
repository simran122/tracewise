import { errorMessage } from "./errors.js";
import type { Logger } from "./logger.js";

export interface Observer<TEvent> {
  notify(event: TEvent): void;
}

export type Unsubscribe = () => void;

export interface EventPublisher<TEvent> {
  publish(event: TEvent): void;
}

/**
 * Observer pattern: synchronous fan-out with per-observer isolation,
 * so one failing observer never blocks the others or the publisher.
 */
export class EventBus<TEvent> implements EventPublisher<TEvent> {
  private readonly observers = new Set<Observer<TEvent>>();

  constructor(private readonly logger: Logger) {}

  subscribe(observer: Observer<TEvent>): Unsubscribe {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  publish(event: TEvent): void {
    for (const observer of this.observers) {
      try {
        observer.notify(event);
      } catch (error: unknown) {
        this.logger.error("Observer failed", {
          observer: observer.constructor.name,
          error: errorMessage(error),
        });
      }
    }
  }
}

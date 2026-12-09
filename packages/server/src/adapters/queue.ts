import type { JobQueue, Services } from "@trafficlab/core/ports";

/** Retry backoff for the in-process queue, in milliseconds. */
export const RETRY_DELAYS_MS = [0, 200, 1000] as const;

const DEFAULT_CONCURRENCY = 1;

/** One unit of work handed to the consumer. */
export interface QueueMessage<T> {
  body: T;
  /** Mark the message complete. Later ack/retry calls are ignored. */
  ack(): void;
  /** Schedule another attempt. Later ack/retry calls are ignored. */
  retry(): void;
}

export type QueueConsumer<T> = (
  message: QueueMessage<T>,
  services: Services,
) => Promise<void> | void;

export interface InProcessQueueOptions<T> {
  /** Process one message. Call exactly one of `ack()` or `retry()`. */
  consumer: QueueConsumer<T>;
  /**
   * Lazily resolve the services bundle. The queue must be constructible before
   * `services` exists (bootstrap wires `eventsQueue` into `services`).
   */
  getServices: () => Services;
  concurrency?: number;
  /** Total retries before a message is dropped. Defaults to 3. */
  maxRetries?: number;
  /** Override the retry backoff (mostly useful in tests). */
  retryDelaysMs?: readonly number[];
  /** Called instead of the default log when all retries are exhausted. */
  onFinalFailure?: (body: T, attempts: number, error?: unknown) => void;
}

export interface InProcessQueue<T> extends JobQueue<T> {
  /** Resolve once every accepted message has been acked or finally dropped. */
  idle(): Promise<void>;
}

interface QueuedMessage<T> {
  body: T;
  /**
   * Attempts that requested another try. Starts at 0 and increments on each
   * retry, so when the message is dropped it equals the total attempt count.
   */
  attempts: number;
}

/**
 * Single-process FIFO job queue with bounded retries.
 *
 * Delivery is at-most-once per attempt and each message is finalized exactly
 * once: the first `ack()`/`retry()` wins, and a consumer that returns without
 * calling either is acknowledged (matching Cloudflare's "return = ack"
 * semantics). A thrown consumer error is retried.
 *
 * This queue is not durable. A process crash loses queued work; deployments
 * that need durability should use a real broker, as Cloudflare deployments do.
 */
export function createInProcessQueue<T>(
  options: InProcessQueueOptions<T>,
): InProcessQueue<T> {
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const maxRetries = Math.max(0, options.maxRetries ?? RETRY_DELAYS_MS.length);
  const retryDelays =
    options.retryDelaysMs !== undefined && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : RETRY_DELAYS_MS;

  const pending: QueuedMessage<T>[] = [];
  let active = 0;
  let accepted = 0;
  let pumping = false;
  let idleWaiters: (() => void)[] = [];

  function settleIdleIfDone(): void {
    if (accepted !== 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function reportFinalFailure(message: QueuedMessage<T>, error?: unknown): void {
    const attempts = message.attempts;
    if (options.onFinalFailure !== undefined) {
      try {
        options.onFinalFailure(message.body, attempts, error);
      } catch (hookError) {
        // A broken failure hook must not become an unhandled rejection in the
        // fire-and-forget worker; the message is already accounted for.
        console.error("in-process queue: final-failure hook threw", hookError);
      }
      return;
    }
    console.error("in-process queue: dropping message after retries", {
      attempts,
      error: error instanceof Error ? error.message : undefined,
    });
  }

  function enqueue(message: QueuedMessage<T>, delayMs: number): void {
    if (delayMs <= 0) {
      pending.push(message);
      pump();
      return;
    }
    setTimeout(() => {
      pending.push(message);
      pump();
    }, delayMs);
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      while (active < concurrency && pending.length > 0) {
        const message = pending.shift()!;
        active += 1;
        void run(message);
      }
    } finally {
      pumping = false;
    }
  }

  async function run(message: QueuedMessage<T>): Promise<void> {
    let outcome: "ack" | "retry" | undefined;
    let thrown: unknown;

    const handle: QueueMessage<T> = {
      body: message.body,
      ack() {
        outcome ??= "ack";
      },
      retry() {
        outcome ??= "retry";
      },
    };

    try {
      await options.consumer(handle, options.getServices());
    } catch (error) {
      thrown = error;
    }

    // The consumer may have finalized the message itself; only apply the
    // default outcome when it did not.
    outcome ??= thrown !== undefined ? "retry" : "ack";
    active -= 1;

    if (outcome === "ack") {
      accepted -= 1;
      settleIdleIfDone();
      pump();
      return;
    }

    message.attempts += 1;
    if (message.attempts > maxRetries) {
      accepted -= 1;
      reportFinalFailure(message, thrown);
      settleIdleIfDone();
      pump();
      return;
    }

    const delay =
      retryDelays[Math.min(message.attempts - 1, retryDelays.length - 1)] ?? 0;
    enqueue(message, delay);
    pump();
  }

  function accept(body: T, delaySeconds = 0): void {
    accepted += 1;
    enqueue({ body, attempts: 0 }, Math.max(0, delaySeconds) * 1000);
  }

  return {
    async send(body, sendOptions) {
      accept(body, sendOptions?.delaySeconds ?? 0);
    },

    async sendBatch(messages) {
      // Enqueue synchronously in input order so FIFO order is preserved.
      for (const message of messages) {
        accept(message.body);
      }
    },

    idle() {
      if (accepted === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
}

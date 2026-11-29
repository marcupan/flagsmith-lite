/**
 * Webhook delivery orchestration — enqueue and process deliveries.
 *
 * Enqueue: creates delivery rows and transition audit log entries.
 * Process: sends HTTP POST to consumer, manages state transitions.
 *
 * This module has no Fastify dependency — it takes a Db instance
 * directly, making it testable without spinning up a server.
 */

import { createHmac } from "node:crypto";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { type WebhookEventType, transition, type WebhookPayload } from "@project/shared";
import { flags, webhookSubscriptions, webhookDeliveries, deliveryTransitions } from "./schema.js";
import type { Db, DbExecutor } from "./db.js";
import { getBreaker, domainOf, CircuitOpenError } from "./circuit-breaker.js";
import { deliveriesTotal, deliveryDuration, queueDepth, deliveryAttempts } from "./metrics.js";
import type { Logger } from "pino";

// ── Errors ───────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(public readonly status: number) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
  }
}

// ── Configuration ────────────────────────────────────────────────────────

const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 1000;
const DELIVERY_TIMEOUT_MS = 10_000;
/** Max deliveries handled per worker tick — bounds tick time and memory. */
const BATCH_SIZE = 100;
/**
 * A row still in `sending` this long after its last update belongs to a
 * worker that died mid-attempt. Must be well above DELIVERY_TIMEOUT_MS so a
 * live (slow) attempt is never reclaimed.
 */
const STALE_SENDING_MS = 5 * 60_000;

// ── Enqueue ──────────────────────────────────────────────────────────────

export interface EnqueueParams {
  flagKey: string;
  eventType: WebhookEventType;
  enabled: boolean;
  correlationId: string;
}

/**
 * Find all active subscriptions listening for the given event type,
 * create a pending delivery row for each, and log the initial transition.
 * Returns the number of deliveries enqueued.
 *
 * Pass the caller's transaction (`tx`) so the delivery rows commit or roll
 * back together with the change that triggered them (ADR-004 §Decision.1).
 * Called with the pool instead, a crash between the caller's commit and this
 * insert would change the flag and silently drop the webhook.
 */
export async function enqueueDeliveries(db: DbExecutor, params: EnqueueParams): Promise<number> {
  const subs = await db.query.webhookSubscriptions.findMany({
    where: eq(webhookSubscriptions.active, true),
  });

  const relevant = subs.filter((s) => s.events.includes(params.eventType));

  if (relevant.length === 0) {
    return 0;
  }

  let enqueued = 0;

  for (const sub of relevant) {
    const [delivery] = await db
      .insert(webhookDeliveries)
      .values({
        subscriptionId: sub.id,
        flagKey: params.flagKey,
        eventType: params.eventType,
        correlationId: params.correlationId,
      })
      .returning();

    await db.insert(deliveryTransitions).values({
      deliveryId: delivery.id,
      fromState: null,
      toState: "pending",
      reason: `Flag "${params.flagKey}" ${params.eventType}`,
    });

    enqueued++;
  }

  return enqueued;
}

// ── Process (Worker) ─────────────────────────────────────────────────────

/**
 * Sign a payload body with HMAC-SHA256 using the subscription secret.
 */
export function signPayload(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/**
 * Record a state transition in both the delivery row and the audit log.
 */
async function transitionDelivery(
  db: Db,
  deliveryId: number,
  fromState: string,
  toState: string,
  reason: string,
  extraUpdates?: Partial<typeof webhookDeliveries.$inferInsert>,
): Promise<void> {
  // Validate via state machine (throws on invalid transition)
  transition(
    fromState as Parameters<typeof transition>[0],
    toState as Parameters<typeof transition>[1],
  );

  await db
    .update(webhookDeliveries)
    .set({
      state: toState,
      updatedAt: new Date(),
      ...extraUpdates,
    })
    .where(eq(webhookDeliveries.id, deliveryId));

  await db.insert(deliveryTransitions).values({
    deliveryId,
    fromState,
    toState,
    reason,
  });
}

/**
 * Process a single pending delivery:
 * 1. Transition pending → sending
 * 2. Build and sign the payload
 * 3. POST to the consumer URL
 * 4. On 2xx → delivered
 * 5. On 4xx → failed (permanent, no retry)
 * 6. On 5xx/timeout → retrying (or dead if max attempts reached)
 */
export async function processDelivery(db: Db, deliveryId: number, logger?: Logger): Promise<void> {
  const startTime = performance.now();

  // Fetch the delivery + its subscription
  const delivery = await db.query.webhookDeliveries.findFirst({
    where: eq(webhookDeliveries.id, deliveryId),
  });

  if (!delivery) return;

  // Create a child logger scoped to this delivery's correlation
  const log = logger?.child({
    correlationId: delivery.correlationId,
    deliveryId: delivery.id,
    flagKey: delivery.flagKey,
    subscriptionId: delivery.subscriptionId,
  });

  const subscription = await db.query.webhookSubscriptions.findFirst({
    where: eq(webhookSubscriptions.id, delivery.subscriptionId),
  });

  if (!subscription) {
    log?.warn("Subscription deleted — marking delivery as dead");
    await transitionDelivery(db, deliveryId, delivery.state, "failed", "Subscription deleted");
    await transitionDelivery(db, deliveryId, "failed", "dead", "Subscription no longer exists");

    return;
  }

  // 1. pending → sending (or retrying → sending)
  await transitionDelivery(db, deliveryId, delivery.state, "sending", "Worker picked up delivery");

  log?.info({ attempt: delivery.attempts + 1, url: subscription.url }, "Sending delivery");

  // 2. Build payload — read the current flag state from DB (not hardcoded)
  const flag = await db.query.flags.findFirst({
    where: eq(flags.key, delivery.flagKey),
  });

  const payload: WebhookPayload = {
    event: delivery.eventType as WebhookEventType,
    key: delivery.flagKey,
    enabled: flag?.enabled ?? false,
    timestamp: new Date().toISOString(),
    deliveryId: delivery.id,
  };

  const body = JSON.stringify(payload);
  const signature = signPayload(body, subscription.secret);
  const attemptNumber = delivery.attempts + 1;

  // 3. POST to consumer (wrapped in circuit breaker)
  const domain = domainOf(subscription.url);
  const breaker = getBreaker(domain);

  try {
    const response = await breaker.execute(async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

      const res = await fetch(subscription.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Signature": `sha256=${signature}`,
          "X-Delivery-Id": String(delivery.id),
          "X-Correlation-Id": delivery.correlationId,
        },
        body,
        signal: controller.signal,
        // Never follow redirects: a public URL could 302 to an internal host
        // (e.g. 169.254.169.254) and bypass the SSRF policy checked at
        // registration. A redirect is treated as a permanent failure below.
        redirect: "manual",
      });

      clearTimeout(timeout);

      // Throw on 5xx so the breaker counts it as failure
      if (res.status >= 500) {
        throw new HttpError(res.status);
      }

      return res;
    });

    if (response.ok) {
      // 4. 2xx → delivered
      log?.info({ status: response.status }, "Delivery successful");
      await transitionDelivery(db, deliveryId, "sending", "delivered", `HTTP ${response.status}`, {
        attempts: attemptNumber,
      });

      deliveriesTotal.inc({ state: "delivered" });
      deliveryAttempts.inc({ result: "success" });
      deliveryDuration.observe({ result: "success" }, (performance.now() - startTime) / 1000);
    } else {
      // 5. 3xx/4xx → failed (permanent) — does NOT trip breaker (not a server
      //    fault). 3xx lands here because redirects are not followed; before
      //    this branch was widened, a 3xx left the row stuck in `sending`.
      log?.warn({ status: response.status }, "Delivery permanently failed (non-2xx, non-5xx)");
      await transitionDelivery(
        db,
        deliveryId,
        "sending",
        "failed",
        `HTTP ${response.status} (permanent)`,
        { attempts: attemptNumber, lastError: `HTTP ${response.status}` },
      );
      await transitionDelivery(db, deliveryId, "failed", "dead", "Non-retryable status");

      deliveriesTotal.inc({ state: "dead" });
      deliveryAttempts.inc({ result: "failure" });
      deliveryDuration.observe({ result: "failure" }, (performance.now() - startTime) / 1000);
    }
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      // No request left this process, so it is not an attempt: defer without
      // spending the retry budget. Otherwise 5 ticks of an open breaker would
      // kill the delivery before the consumer was ever contacted.
      log?.warn({ domain }, "Circuit open — deferring delivery");
      await transitionDelivery(
        db,
        deliveryId,
        "sending",
        "retrying",
        `Circuit open for ${domain}`,
        {
          lastError: `Circuit open for ${domain}`,
        },
      );
    } else if (err instanceof HttpError) {
      log?.error({ status: err.status, attempt: attemptNumber }, "Delivery failed (5xx)");
      await handleRetry(db, deliveryId, attemptNumber, `HTTP ${err.status}`);
    } else {
      const message = err instanceof Error ? err.message : "Unknown error";
      log?.error({ err: message, attempt: attemptNumber }, "Delivery failed (network/timeout)");
      await handleRetry(db, deliveryId, attemptNumber, message);
    }
  }
}

/**
 * Handle retry logic: if under max attempts → retrying, else → failed → dead.
 */
async function handleRetry(
  db: Db,
  deliveryId: number,
  attemptNumber: number,
  errorMessage: string,
): Promise<void> {
  deliveryAttempts.inc({ result: "failure" });

  if (attemptNumber < MAX_ATTEMPTS) {
    await transitionDelivery(
      db,
      deliveryId,
      "sending",
      "retrying",
      `Attempt ${attemptNumber}/${MAX_ATTEMPTS}: ${errorMessage}`,
      { attempts: attemptNumber, lastError: errorMessage },
    );
  } else {
    // Max retries exhausted
    await transitionDelivery(
      db,
      deliveryId,
      "sending",
      "failed",
      `Attempt ${attemptNumber}/${MAX_ATTEMPTS}: ${errorMessage}`,
      { attempts: attemptNumber, lastError: errorMessage },
    );
    await transitionDelivery(
      db,
      deliveryId,
      "failed",
      "dead",
      `Max retries (${MAX_ATTEMPTS}) exhausted`,
    );

    deliveriesTotal.inc({ state: "dead" });
  }
}

// ── Poll-based worker ────────────────────────────────────────────────────

/**
 * Return deliveries stuck in `sending` (worker died mid-attempt) to the
 * retry path. The lost attempt is counted: a payload that crashes the worker
 * every time must eventually go dead instead of looping forever.
 *
 * Single-worker only — with several workers a slow peer's live row could be
 * reclaimed. Phase A (pg-boss) replaces this with lease-based locking.
 */
async function reclaimStaleSending(db: Db, logger?: Logger): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_SENDING_MS);
  const stale = await db.query.webhookDeliveries.findMany({
    where: and(eq(webhookDeliveries.state, "sending"), lt(webhookDeliveries.updatedAt, cutoff)),
    orderBy: [asc(webhookDeliveries.id)],
    limit: BATCH_SIZE,
  });

  for (const delivery of stale) {
    logger?.warn({ deliveryId: delivery.id }, "Reclaiming delivery stuck in sending");
    await handleRetry(
      db,
      delivery.id,
      delivery.attempts + 1,
      "Worker stopped mid-attempt (reclaimed)",
    );
  }

  return stale.length;
}

/**
 * Process up to BATCH_SIZE pending and retrying deliveries, oldest first.
 * In a real system, pg-boss would handle this. For now, we use a simple
 * poll-based approach that can be called on a timer or after flag changes.
 *
 * Returns the number of deliveries processed.
 */
export async function processPendingDeliveries(db: Db, logger?: Logger): Promise<number> {
  await reclaimStaleSending(db, logger);

  const batch = await db.query.webhookDeliveries.findMany({
    where: or(eq(webhookDeliveries.state, "pending"), eq(webhookDeliveries.state, "retrying")),
    orderBy: [asc(webhookDeliveries.id)],
    limit: BATCH_SIZE,
  });

  // Gauge reports the real backlog, not just this batch.
  const [{ depth }] = await db
    .select({ depth: sql<number>`count(*)::int` })
    .from(webhookDeliveries)
    .where(inArray(webhookDeliveries.state, ["pending", "retrying"]));
  queueDepth.set(depth);

  let processed = 0;

  for (const delivery of batch) {
    await processDelivery(db, delivery.id, logger);
    processed++;
  }

  return processed;
}

/** Exponential backoff delay for retry N. */
export function backoffDelay(attempt: number): number {
  return BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
}

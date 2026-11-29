/**
 * Campaign execution — find due campaigns and flip flags accordingly.
 *
 * This module is the "business logic" half of the poll-based worker:
 *   - `processDueCampaigns(db, cache, log)`  called on every worker tick
 *   - pure transition logic from `campaigns.ts` is reused here
 *
 * Design notes:
 *   - No Fastify dependency — the worker passes a plain `Db` (and optional
 *     `Cache`) in, so this module is testable without spinning up a server.
 *   - Idempotent: if the worker crashes mid-tick and restarts, a campaign
 *     that was already transitioned will be skipped on the next pass because
 *     `isCampaignDue` only returns a non-null action for campaigns in a
 *     non-terminal state with a due timestamp.
 *   - Race-safe against the API: the flag flip and the campaign transition run
 *     in one transaction, and the transition is a compare-and-set on the
 *     status the worker read (`WHERE id = ? AND status = ?`). If an operator
 *     cancels the campaign between the poll and the write, the update matches
 *     zero rows, the transaction does nothing, and the cancel wins.
 *   - Fire-and-forget webhooks: `enqueueDeliveries` writes rows; the worker
 *     itself will pick them up on a subsequent tick (deliveries and campaigns
 *     share the same poll loop).
 */
import { and, eq, inArray, lte, or, isNotNull } from "drizzle-orm";
import type { Logger } from "pino";
import { randomUUID } from "node:crypto";

import { ENVIRONMENTS, type WebhookEventType } from "@project/shared";

import { recordAudit } from "./audit.js";
import type { Cache } from "./cache.js";
import type { Db } from "./db.js";
import { enqueueDeliveries } from "./delivery-service.js";
import { isCampaignDue, postEnableStatus } from "./campaigns.js";
import { campaignsProcessed, campaignTransitions } from "./metrics.js";
import { campaigns, flags } from "./schema.js";

// ── Cache invalidation (worker-side) ─────────────────────────────────────

/**
 * Invalidate all per-environment cache entries for a flag key.
 *
 * Duplicated from `routes/overrides.ts::invalidateAllEnvCaches` on purpose:
 * the worker doesn't depend on Fastify, so it can't import from `routes/`.
 * The logic is two lines — not worth creating a shared module to DRY out.
 */
async function invalidateFlagCache(
  cache: Cache | null,
  flagKey: string,
  log?: Logger,
): Promise<void> {
  if (!cache) {
    return;
  }

  const keys = ENVIRONMENTS.map((env) => `flag:${env}:${flagKey}`);
  keys.push(`flag:${flagKey}`);

  await cache.del(...keys).catch((err: Error) => {
    log?.warn({ err, flagKey }, "Cache invalidation failed");
  });
}

// ── Enable / disable actions ─────────────────────────────────────────────

export interface CampaignRow {
  id: number;
  flagKey: string;
  status: string;
  enableAt: Date | null;
  disableAt: Date | null;
  targetRolloutPercentage: number | null;
}

/**
 * Execute the "enable" action for a due campaign.
 * Returns false when the campaign changed state concurrently (e.g. cancelled).
 *
 * Side effects (in order):
 *   1. In one transaction: advance campaign state (→ active or → completed)
 *      guarded by `status = 'scheduled'`, then flip the flag
 *   2. Invalidate cache
 *   3. Audit log the transition
 *   4. Enqueue `campaign.activated` webhook
 *
 * Errors: a failure inside step 1 rolls back both writes, so the campaign is
 * still `scheduled` and the next tick retries. A crash after step 1 leaves
 * the flag correct and only the webhook/audit missing (closed by Phase A's
 * transactional enqueue).
 */
async function executeEnable(
  db: Db,
  cache: Cache | null,
  campaign: CampaignRow,
  log?: Logger,
): Promise<boolean> {
  const now = new Date();
  const nextStatus = postEnableStatus(campaign.disableAt);

  const flagUpdate: Partial<typeof flags.$inferInsert> = {
    enabled: true,
    updatedAt: now,
  };

  if (campaign.targetRolloutPercentage !== null) {
    flagUpdate.rolloutPercentage = campaign.targetRolloutPercentage;
  }

  // 1. Compare-and-set the campaign, then flip the flag — atomically
  const transitioned = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(campaigns)
      .set({
        status: nextStatus,
        executedEnableAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "scheduled")))
      .returning({ id: campaigns.id });

    if (!updated) {
      return false;
    }

    await tx.update(flags).set(flagUpdate).where(eq(flags.key, campaign.flagKey));

    return true;
  });

  if (!transitioned) {
    log?.info({ campaignId: campaign.id }, "Campaign changed concurrently — enable skipped");

    return false;
  }

  // 2. Cache invalidation
  await invalidateFlagCache(cache, campaign.flagKey, log);

  // 3. Audit log (awaited so it lands before the webhook; never throws)
  await recordAudit(
    db,
    {
      entityType: "campaign",
      entityKey: String(campaign.id),
      action: "updated",
      actor: "system:campaign-worker",
      changes: {
        status: { from: "scheduled", to: nextStatus },
        executedEnableAt: { from: null, to: now.toISOString() },
      },
      metadata: { flagKey: campaign.flagKey, transition: "enable" },
    },
    log,
  );

  // 4. Webhook — "activated" for active campaigns, "completed" for enable-only
  const eventType: WebhookEventType =
    nextStatus === "completed" ? "campaign.completed" : "campaign.activated";

  await enqueueDeliveries(db, {
    flagKey: campaign.flagKey,
    eventType,
    enabled: true,
    correlationId: `campaign-${campaign.id}-${randomUUID()}`,
  }).catch((err: Error) => {
    log?.warn({ err, campaignId: campaign.id }, "Failed to enqueue campaign.activated webhook");
  });

  campaignsProcessed.inc({ action: "enable", result: "success" });
  campaignTransitions.inc({ from: "scheduled", to: nextStatus });

  log?.info({ campaignId: campaign.id, flagKey: campaign.flagKey, nextStatus }, "Campaign enabled");

  return true;
}

/**
 * Execute the "disable" action for a due campaign.
 *
 * This is only reachable from `active` state — campaigns that were never
 * enabled (stuck in scheduled) can't hit this path. Same compare-and-set
 * transaction as enable; returns false when the campaign was cancelled
 * concurrently, in which case the flag is left untouched.
 */
async function executeDisable(
  db: Db,
  cache: Cache | null,
  campaign: CampaignRow,
  log?: Logger,
): Promise<boolean> {
  const now = new Date();

  // 1. Compare-and-set campaign → completed, then disable the flag. Rollout
  //    percentage is left as-is — the campaign doesn't remember what the flag
  //    was before, and restoring would need an extra field we'd only use once.
  const transitioned = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(campaigns)
      .set({
        status: "completed",
        executedDisableAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "active")))
      .returning({ id: campaigns.id });

    if (!updated) {
      return false;
    }

    await tx
      .update(flags)
      .set({ enabled: false, updatedAt: now })
      .where(eq(flags.key, campaign.flagKey));

    return true;
  });

  if (!transitioned) {
    log?.info({ campaignId: campaign.id }, "Campaign changed concurrently — disable skipped");

    return false;
  }

  // 2. Cache invalidation
  await invalidateFlagCache(cache, campaign.flagKey, log);

  // 3. Audit log (awaited so it lands before the webhook; never throws)
  await recordAudit(
    db,
    {
      entityType: "campaign",
      entityKey: String(campaign.id),
      action: "updated",
      actor: "system:campaign-worker",
      changes: {
        status: { from: "active", to: "completed" },
        executedDisableAt: { from: null, to: now.toISOString() },
      },
      metadata: { flagKey: campaign.flagKey, transition: "disable" },
    },
    log,
  );

  // 4. Webhook
  await enqueueDeliveries(db, {
    flagKey: campaign.flagKey,
    eventType: "campaign.completed",
    enabled: false,
    correlationId: `campaign-${campaign.id}-${randomUUID()}`,
  }).catch((err: Error) => {
    log?.warn({ err, campaignId: campaign.id }, "Failed to enqueue campaign.completed webhook");
  });

  campaignsProcessed.inc({ action: "disable", result: "success" });
  campaignTransitions.inc({ from: "active", to: "completed" });

  log?.info({ campaignId: campaign.id, flagKey: campaign.flagKey }, "Campaign disabled");

  return true;
}

/**
 * Apply one due action to a campaign row the caller has already read.
 * Returns false when the row changed state since that read (nothing applied).
 * Exported so tests can replay the "stale read" race deterministically.
 */
export async function applyCampaignAction(
  db: Db,
  cache: Cache | null,
  campaign: CampaignRow,
  action: "enable" | "disable",
  log?: Logger,
): Promise<boolean> {
  return action === "enable"
    ? executeEnable(db, cache, campaign, log)
    : executeDisable(db, cache, campaign, log);
}

// ── Worker entry point ───────────────────────────────────────────────────

/**
 * Poll for due campaigns and execute their next action.
 * Returns the number of campaigns processed.
 *
 * Query scope: we only fetch campaigns in non-terminal states (`scheduled`
 * or `active`) that have a due timestamp at or before `now`. This means:
 *   - cancelled/completed rows are never scanned (cheap with the status index)
 *   - future-dated campaigns are skipped (the `<= now` filter)
 *   - a campaign with `status=scheduled` but `enableAt=null` is ignored
 *     (shouldn't happen — route layer enforces non-null — but defensive)
 */
export async function processDueCampaigns(
  db: Db,
  cache: Cache | null,
  log?: Logger,
): Promise<number> {
  const now = new Date();

  // One DB query picks up both scheduled-due and active-due campaigns.
  // The filter is `(status='scheduled' AND enableAt<=now) OR (status='active' AND disableAt<=now)`
  const rows = await db
    .select()
    .from(campaigns)
    .where(
      and(
        inArray(campaigns.status, ["scheduled", "active"]),
        or(
          and(
            eq(campaigns.status, "scheduled"),
            isNotNull(campaigns.enableAt),
            lte(campaigns.enableAt, now),
          ),
          and(
            eq(campaigns.status, "active"),
            isNotNull(campaigns.disableAt),
            lte(campaigns.disableAt, now),
          ),
        ),
      ),
    );

  if (rows.length === 0) {
    return 0;
  }

  let processed = 0;

  for (const row of rows) {
    const action = isCampaignDue(
      {
        status: row.status as "scheduled" | "active",
        enableAt: row.enableAt,
        disableAt: row.disableAt,
      },
      now,
    );

    if (action === null) {
      // Defensive: shouldn't happen given the WHERE clause above, but
      // isCampaignDue is our source of truth — trust it, skip inconsistent rows.
      continue;
    }

    try {
      if (await applyCampaignAction(db, cache, row, action, log)) {
        processed++;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      log?.error({ err: message, campaignId: row.id, action }, "Campaign processing failed");

      // Record the failure on the campaign row so the operator can see it via API
      await db
        .update(campaigns)
        .set({ lastError: message, updatedAt: new Date() })
        .where(eq(campaigns.id, row.id))
        .catch(() => {
          // If even the error-write fails, log and give up for this tick
          log?.error({ campaignId: row.id }, "Failed to record campaign error");
        });

      campaignsProcessed.inc({ action, result: "error" });
    }
  }

  return processed;
}

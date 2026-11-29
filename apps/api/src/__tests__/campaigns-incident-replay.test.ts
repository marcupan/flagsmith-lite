/**
 * Campaign worker — incident replay tests.
 *
 * `campaign-service.ts` documents (in comments) two important properties:
 *
 *   1. "Self-healing" — if the flag is already in the target state while the
 *      campaign still waits (an operator flipped it by hand, or a pre-transaction
 *      worker crashed mid-way), the next tick converges without errors.
 *   2. "WHERE-clause idempotency" — terminal rows (completed, cancelled) are
 *      excluded by the worker's query, so a second tick is a no-op.
 *   3. "Cancel wins the race" — the worker writes with compare-and-set on the
 *      status it read, so a cancel landing between poll and write is kept.
 *
 * Without tests, these are aspirations. This file converts them into
 * verifiable contracts. We don't simulate crashes via fault injection —
 * instead we manually craft the half-applied DB state and assert that
 * `processDueCampaigns` converges to the right end state.
 *
 * This is the "post-incident replay" lens you'd want in a postmortem:
 * given a known-bad state in production, can the system recover unattended?
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import pino from "pino";

import { applyCampaignAction, processDueCampaigns } from "../campaign-service.js";
import { createDb } from "../db.js";
import {
  auditEvents,
  campaigns,
  deliveryTransitions,
  flagOverrides,
  flags,
  webhookDeliveries,
  webhookSubscriptions,
} from "../schema.js";

const db = createDb(process.env.DATABASE_URL!);
// Silent logger so tests don't pollute output. Real worker uses pino at info level.
const log = pino({ level: "silent" });

beforeEach(async () => {
  // FK order: deliveries/transitions → subscriptions; campaigns/overrides → flags.
  await db.delete(deliveryTransitions);
  await db.delete(webhookDeliveries);
  await db.delete(webhookSubscriptions);
  await db.delete(campaigns);
  await db.delete(flagOverrides);
  await db.delete(flags);
  await db.delete(auditEvents);
});

async function seedFlag(key: string, enabled = false, rolloutPercentage = 0): Promise<void> {
  await db.insert(flags).values({
    key,
    name: `${key} flag`,
    enabled,
    rolloutPercentage,
  });
}

interface SeedCampaignOpts {
  flagKey: string;
  status?: "scheduled" | "active" | "completed" | "cancelled";
  enableAt?: Date | null;
  disableAt?: Date | null;
  targetRolloutPercentage?: number | null;
  executedEnableAt?: Date | null;
}

async function seedCampaign(opts: SeedCampaignOpts) {
  const [row] = await db
    .insert(campaigns)
    .values({
      flagKey: opts.flagKey,
      name: `Test campaign for ${opts.flagKey}`,
      status: opts.status ?? "scheduled",
      enableAt: opts.enableAt ?? new Date(Date.now() - 1000),
      disableAt: opts.disableAt ?? null,
      targetRolloutPercentage: opts.targetRolloutPercentage ?? null,
      executedEnableAt: opts.executedEnableAt ?? null,
    })
    .returning();

  return row;
}

/** Pull only the worker-driven enable/disable transitions out of the audit log. */
async function getCampaignTransitions(campaignId: number) {
  const rows = await db.query.auditEvents.findMany({
    where: eq(auditEvents.entityKey, String(campaignId)),
  });

  return rows
    .map((r) => (r.metadata as { transition?: string } | null)?.transition)
    .filter((t): t is string => Boolean(t));
}

describe("campaign worker — incident replay", () => {
  describe("self-healing after a half-applied enable", () => {
    it("converges when flag is already enabled but campaign is still 'scheduled'", async () => {
      // Pretend the previous tick crashed between step 1 (flag.update) and
      // step 2 (campaign.update). The flag-side write succeeded; the
      // campaign-side write did not.
      await seedFlag("promo");
      const c = await seedCampaign({
        flagKey: "promo",
        status: "scheduled",
        enableAt: new Date(Date.now() - 5_000),
        disableAt: new Date(Date.now() + 60_000),
        targetRolloutPercentage: 100,
      });
      await db
        .update(flags)
        .set({ enabled: true, rolloutPercentage: 100 })
        .where(eq(flags.key, "promo"));

      const processed = await processDueCampaigns(db, null, log);

      expect(processed).toBe(1);

      const refreshed = await db.query.campaigns.findFirst({
        where: eq(campaigns.id, c.id),
      });
      // Worker completed step 2: scheduled → active (because disableAt is set).
      expect(refreshed?.status).toBe("active");
      expect(refreshed?.executedEnableAt).not.toBeNull();
      expect(refreshed?.lastError).toBeNull();

      // Audit was written exactly once — not twice. The "lost" first attempt
      // never reached step 4, so there's no ghost audit row to dedupe.
      const transitions = await getCampaignTransitions(c.id);
      expect(transitions).toEqual(["enable"]);
    });

    it("converges for an enable-only campaign (scheduled → completed)", async () => {
      // Same crash story, but no disableAt — postEnableStatus should pick
      // "completed" directly, skipping "active".
      await seedFlag("go-live");
      const c = await seedCampaign({
        flagKey: "go-live",
        status: "scheduled",
        enableAt: new Date(Date.now() - 1_000),
        disableAt: null,
      });
      await db.update(flags).set({ enabled: true }).where(eq(flags.key, "go-live"));

      await processDueCampaigns(db, null, log);

      const refreshed = await db.query.campaigns.findFirst({
        where: eq(campaigns.id, c.id),
      });
      expect(refreshed?.status).toBe("completed");
      expect(refreshed?.executedEnableAt).not.toBeNull();
      // executedDisableAt stays null — there is no disable boundary on this campaign.
      expect(refreshed?.executedDisableAt).toBeNull();
    });
  });

  describe("self-healing after a half-applied disable", () => {
    it("converges when flag is already disabled but campaign is still 'active'", async () => {
      // Mirror of the enable case: imagine the worker crashed between
      // step 1 (flag.update enabled=false) and step 2 (campaign.update
      // status=completed). Flag is off, campaign still says active.
      await seedFlag("promo", true, 100);
      const enableAt = new Date(Date.now() - 60_000);
      const disableAt = new Date(Date.now() - 5_000);
      const c = await seedCampaign({
        flagKey: "promo",
        status: "active",
        enableAt,
        disableAt,
        executedEnableAt: enableAt,
      });
      await db.update(flags).set({ enabled: false }).where(eq(flags.key, "promo"));

      const processed = await processDueCampaigns(db, null, log);

      expect(processed).toBe(1);
      const refreshed = await db.query.campaigns.findFirst({
        where: eq(campaigns.id, c.id),
      });
      expect(refreshed?.status).toBe("completed");
      expect(refreshed?.executedDisableAt).not.toBeNull();

      const transitions = await getCampaignTransitions(c.id);
      // Only the disable transition — the enable was never recorded
      // (because in this scenario, the original enable also crashed before
      // step 4 in some prior-prior tick — but that's beside the point here).
      expect(transitions).toEqual(["disable"]);
    });
  });

  describe("WHERE-clause idempotency on terminal rows", () => {
    it("re-running the worker on a completed campaign is a no-op", async () => {
      await seedFlag("promo");
      const c = await seedCampaign({
        flagKey: "promo",
        status: "scheduled",
        enableAt: new Date(Date.now() - 1_000),
        // enable-only — terminal after first tick
      });

      const first = await processDueCampaigns(db, null, log);
      expect(first).toBe(1);

      // Second tick: row is "completed" → excluded by `status IN ('scheduled','active')`.
      const second = await processDueCampaigns(db, null, log);
      expect(second).toBe(0);

      // Critically: still exactly one enable transition. No double-fire.
      const transitions = await getCampaignTransitions(c.id);
      expect(transitions).toEqual(["enable"]);
    });

    it("ignores cancelled campaigns even if their timestamps are due", async () => {
      // A cancelled campaign with enableAt in the past is exactly the kind of
      // row that would be "due" by timestamp alone. The status filter is what
      // protects us. If someone refactors the WHERE clause and breaks this,
      // a cancelled campaign would silently flip a flag — exactly the bug
      // the cancel semantic in CAMPAIGNS.md is designed to prevent.
      await seedFlag("promo");
      const c = await seedCampaign({
        flagKey: "promo",
        status: "cancelled",
        enableAt: new Date(Date.now() - 1_000),
      });

      const processed = await processDueCampaigns(db, null, log);
      expect(processed).toBe(0);

      const flag = await db.query.flags.findFirst({ where: eq(flags.key, "promo") });
      expect(flag?.enabled).toBe(false);

      const transitions = await getCampaignTransitions(c.id);
      expect(transitions).toEqual([]);
    });
  });

  // NOTE: "per-row error containment" (one failing campaign doesn't stall the
  // batch) is documented behavior in `processDueCampaigns`'s per-row try/catch,
  // but is hard to exercise without fault injection — every plausible failure
  // mode is either pre-empted by the FK (`flag_key`) or swallowed elsewhere.
  // Left as a future exercise: thread an injectable "side-effect runner" into
  // `executeEnable`/`executeDisable` and assert `lastError` populates.

  describe("cancel racing the worker", () => {
    it("keeps a cancel that lands between the worker's poll and its enable", async () => {
      await seedFlag("race-enable", false);
      const staleRow = await seedCampaign({ flagKey: "race-enable" });

      // Operator cancels after the worker has already read the row as 'scheduled'
      await db.update(campaigns).set({ status: "cancelled" }).where(eq(campaigns.id, staleRow.id));

      const applied = await applyCampaignAction(db, null, staleRow, "enable", log);

      expect(applied).toBe(false);
      const campaign = await db.query.campaigns.findFirst({ where: eq(campaigns.id, staleRow.id) });
      expect(campaign?.status).toBe("cancelled");
      const flag = await db.query.flags.findFirst({ where: eq(flags.key, "race-enable") });
      expect(flag?.enabled).toBe(false);
    });

    it("keeps a cancel that lands between the worker's poll and its disable", async () => {
      await seedFlag("race-disable", true);
      const staleRow = await seedCampaign({
        flagKey: "race-disable",
        status: "active",
        enableAt: new Date(Date.now() - 60_000),
        disableAt: new Date(Date.now() - 1000),
        executedEnableAt: new Date(Date.now() - 60_000),
      });

      await db.update(campaigns).set({ status: "cancelled" }).where(eq(campaigns.id, staleRow.id));

      const applied = await applyCampaignAction(db, null, staleRow, "disable", log);

      expect(applied).toBe(false);
      const campaign = await db.query.campaigns.findFirst({ where: eq(campaigns.id, staleRow.id) });
      expect(campaign?.status).toBe("cancelled");
      // Cancelling an active campaign must leave the flag on (documented route contract)
      const flag = await db.query.flags.findFirst({ where: eq(flags.key, "race-disable") });
      expect(flag?.enabled).toBe(true);
    });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import type { Campaign } from "@project/shared";

import { processDueCampaigns } from "../campaign-service.js";
import { createDb } from "../db.js";
import { buildServer } from "../index.js";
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
let server: Awaited<ReturnType<typeof buildServer>>;
const authHeader = { "x-api-key": "test-api-key" };

beforeAll(async () => {
  server = await buildServer({ db, cache: null, apiKey: "test-api-key", rateLimit: false });
});

afterAll(() => server.close());

beforeEach(async () => {
  // FK order: deliveries/transitions → subscriptions; campaigns/overrides → flags;
  // auditEvents is independent.
  await db.delete(deliveryTransitions);
  await db.delete(webhookDeliveries);
  await db.delete(webhookSubscriptions);
  await db.delete(campaigns);
  await db.delete(flagOverrides);
  await db.delete(flags);
  await db.delete(auditEvents);
});

async function createFlag(key: string, opts?: { enabled?: boolean; rolloutPercentage?: number }) {
  const res = await server.inject({
    method: "POST",
    url: "/api/v1/flags",
    headers: authHeader,
    payload: {
      key,
      name: `${key} flag`,
      enabled: opts?.enabled ?? false,
      rolloutPercentage: opts?.rolloutPercentage ?? 100,
    },
  });
  expect(res.statusCode).toBe(201);
}

async function createCampaign(payload: Record<string, unknown>): Promise<Campaign> {
  const res = await server.inject({
    method: "POST",
    url: "/api/v1/campaigns",
    headers: authHeader,
    payload,
  });
  expect(res.statusCode).toBe(201);
  return res.json() as Campaign;
}

describe("campaigns CRUD", () => {
  it("creates a scheduled campaign with enable/disable window", async () => {
    await createFlag("black-friday");
    const campaign = await createCampaign({
      flagKey: "black-friday",
      name: "Black Friday sale",
      enableAt: "2026-11-27T00:00:00.000Z",
      disableAt: "2026-11-30T23:59:00.000Z",
      targetRolloutPercentage: 100,
    });

    expect(campaign.status).toBe("scheduled");
    expect(campaign.flagKey).toBe("black-friday");
    expect(campaign.targetRolloutPercentage).toBe(100);
    expect(campaign.executedEnableAt).toBeNull();
    expect(campaign.executedDisableAt).toBeNull();
  });

  it("rejects a campaign with disableAt <= enableAt", async () => {
    await createFlag("bad-schedule");
    const res = await server.inject({
      method: "POST",
      url: "/api/v1/campaigns",
      headers: authHeader,
      payload: {
        flagKey: "bad-schedule",
        name: "Invalid",
        enableAt: "2026-11-27T00:00:00.000Z",
        disableAt: "2026-11-27T00:00:00.000Z",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("CAMPAIGN_INVALID_SCHEDULE");
  });

  it("rejects a campaign for a non-existent flag", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/api/v1/campaigns",
      headers: authHeader,
      payload: {
        flagKey: "does-not-exist",
        name: "ghost",
        enableAt: "2026-11-27T00:00:00.000Z",
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("FLAG_NOT_FOUND");
  });

  it("lists campaigns filtered by status and flagKey", async () => {
    await createFlag("flag-a");
    await createFlag("flag-b");
    await createCampaign({
      flagKey: "flag-a",
      name: "A1",
      enableAt: "2026-12-01T00:00:00.000Z",
    });
    await createCampaign({
      flagKey: "flag-b",
      name: "B1",
      enableAt: "2026-12-01T00:00:00.000Z",
    });

    const res = await server.inject({
      method: "GET",
      url: "/api/v1/campaigns?flagKey=flag-a",
      headers: authHeader,
    });
    expect(res.statusCode).toBe(200);
    const list = res.json() as Campaign[];
    expect(list).toHaveLength(1);
    expect(list[0].flagKey).toBe("flag-a");
  });

  it("returns 404 for a missing campaign", async () => {
    const res = await server.inject({
      method: "GET",
      url: "/api/v1/campaigns/99999",
      headers: authHeader,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("campaigns cancellation", () => {
  it("cancels a scheduled campaign without touching the flag", async () => {
    await createFlag("promo", { enabled: false });
    const campaign = await createCampaign({
      flagKey: "promo",
      name: "Spring promo",
      enableAt: "2026-12-01T00:00:00.000Z",
      disableAt: "2026-12-05T00:00:00.000Z",
    });

    const res = await server.inject({
      method: "DELETE",
      url: `/api/v1/campaigns/${campaign.id}`,
      headers: authHeader,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");

    // Flag should still be disabled — cancelling doesn't touch the flag
    const flag = await db.query.flags.findFirst({ where: eq(flags.key, "promo") });
    expect(flag?.enabled).toBe(false);
  });

  it("refuses to cancel an already-completed campaign", async () => {
    await createFlag("done");
    const campaign = await createCampaign({
      flagKey: "done",
      name: "done",
      enableAt: "2026-12-01T00:00:00.000Z",
    });

    // Manually mark as completed via DB (simulates the worker having run it)
    await db.update(campaigns).set({ status: "completed" }).where(eq(campaigns.id, campaign.id));

    const res = await server.inject({
      method: "DELETE",
      url: `/api/v1/campaigns/${campaign.id}`,
      headers: authHeader,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("CAMPAIGN_INVALID_STATE");
  });
});

describe("processDueCampaigns (worker tick)", () => {
  it("enables a flag when a scheduled campaign is due", async () => {
    await createFlag("promo-banner", { enabled: false, rolloutPercentage: 50 });

    // Create a campaign with enableAt in the past so it's immediately due
    const pastEnable = new Date(Date.now() - 60_000).toISOString();
    const futureDisable = new Date(Date.now() + 3_600_000).toISOString();

    await createCampaign({
      flagKey: "promo-banner",
      name: "Promo",
      enableAt: pastEnable,
      disableAt: futureDisable,
      targetRolloutPercentage: 100,
    });

    const processed = await processDueCampaigns(db, null);
    expect(processed).toBe(1);

    // Flag should now be enabled at 100%
    const flag = await db.query.flags.findFirst({
      where: eq(flags.key, "promo-banner"),
    });
    expect(flag?.enabled).toBe(true);
    expect(flag?.rolloutPercentage).toBe(100);

    // Campaign should be in 'active' (waiting for disable)
    const campaignRow = await db.query.campaigns.findFirst({
      where: eq(campaigns.flagKey, "promo-banner"),
    });
    expect(campaignRow?.status).toBe("active");
    expect(campaignRow?.executedEnableAt).not.toBeNull();
  });

  it("disables a flag when an active campaign's disableAt has passed", async () => {
    await createFlag("short-promo", { enabled: false });

    // Create and set to 'active' with disableAt in the past
    const pastEnable = new Date(Date.now() - 7_200_000);
    const pastDisable = new Date(Date.now() - 60_000);

    await db.insert(campaigns).values({
      flagKey: "short-promo",
      name: "Short",
      status: "active",
      enableAt: pastEnable,
      disableAt: pastDisable,
      executedEnableAt: pastEnable,
    });

    // Flag needs to be enabled (simulate a prior enable action)
    await db
      .update(flags)
      .set({ enabled: true, rolloutPercentage: 100 })
      .where(eq(flags.key, "short-promo"));

    const processed = await processDueCampaigns(db, null);
    expect(processed).toBe(1);

    const flag = await db.query.flags.findFirst({ where: eq(flags.key, "short-promo") });
    expect(flag?.enabled).toBe(false);

    const campaign = await db.query.campaigns.findFirst({
      where: eq(campaigns.flagKey, "short-promo"),
    });
    expect(campaign?.status).toBe("completed");
    expect(campaign?.executedDisableAt).not.toBeNull();
  });

  it("skips future-dated campaigns", async () => {
    await createFlag("not-yet");
    await createCampaign({
      flagKey: "not-yet",
      name: "Later",
      enableAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const processed = await processDueCampaigns(db, null);
    expect(processed).toBe(0);
  });

  it("transitions enable-only campaigns directly to 'completed'", async () => {
    await createFlag("one-shot", { enabled: false });
    await createCampaign({
      flagKey: "one-shot",
      name: "One-shot enable",
      enableAt: new Date(Date.now() - 60_000).toISOString(),
      // no disableAt — this is an enable-only campaign
    });

    const processed = await processDueCampaigns(db, null);
    expect(processed).toBe(1);

    const flag = await db.query.flags.findFirst({ where: eq(flags.key, "one-shot") });
    expect(flag?.enabled).toBe(true);

    const campaign = await db.query.campaigns.findFirst({
      where: eq(campaigns.flagKey, "one-shot"),
    });
    // With no disableAt, enable transitions scheduled → completed directly
    expect(campaign?.status).toBe("completed");
  });

  it("is idempotent — re-running processes nothing the second time", async () => {
    await createFlag("idempotent");
    await createCampaign({
      flagKey: "idempotent",
      name: "Idem",
      enableAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const first = await processDueCampaigns(db, null);
    expect(first).toBe(1);

    const second = await processDueCampaigns(db, null);
    expect(second).toBe(0);
  });

  it("ignores cancelled campaigns even if their enableAt is in the past", async () => {
    await createFlag("cancelled-test", { enabled: false });
    const c = await createCampaign({
      flagKey: "cancelled-test",
      name: "Will be cancelled",
      enableAt: new Date(Date.now() - 60_000).toISOString(),
    });

    // Cancel it
    const delRes = await server.inject({
      method: "DELETE",
      url: `/api/v1/campaigns/${c.id}`,
      headers: authHeader,
    });
    expect(delRes.statusCode).toBe(200);

    const processed = await processDueCampaigns(db, null);
    expect(processed).toBe(0);

    // Flag must remain disabled
    const flag = await db.query.flags.findFirst({ where: eq(flags.key, "cancelled-test") });
    expect(flag?.enabled).toBe(false);
  });
});

describe("campaigns audit log", () => {
  it("records created + transition audit events through the lifecycle", async () => {
    await createFlag("audit-flag");
    const c = await createCampaign({
      flagKey: "audit-flag",
      name: "Audit test",
      enableAt: new Date(Date.now() - 60_000).toISOString(),
    });

    await processDueCampaigns(db, null);

    const events = await db.query.auditEvents.findMany({
      where: eq(auditEvents.entityKey, String(c.id)),
    });

    // Expect at least two audit entries: 'created' (from the POST) and
    // 'updated' (from the worker transition).
    expect(events.length).toBeGreaterThanOrEqual(2);

    const created = events.find((e) => e.action === "created");
    expect(created?.entityType).toBe("campaign");

    const updated = events.find(
      (e) =>
        e.action === "updated" && (e.metadata as Record<string, unknown>).transition === "enable",
    );
    expect(updated).toBeDefined();
    expect(updated?.actor).toBe("system:campaign-worker");
  });
});

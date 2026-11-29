/**
 * Transactional enqueue (ADR-004 §Decision.1): a state change and the webhook
 * deliveries it triggers commit together or not at all.
 *
 * Failure injection: a `CHECK (false) NOT VALID` constraint on
 * webhook_deliveries rejects every new row while leaving existing rows alone,
 * so the enqueue step fails inside the real transaction — no mocks involved.
 * Safe because integration files run sequentially (fileParallelism: false).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import pino from "pino";

import { buildServer } from "../index.js";
import { createDb } from "../db.js";
import { processDueCampaigns } from "../campaign-service.js";
import {
  campaigns,
  deliveryTransitions,
  flags,
  webhookDeliveries,
  webhookSubscriptions,
} from "../schema.js";

const db = createDb(process.env.DATABASE_URL!);
const log = pino({ level: "silent" });
let server: Awaited<ReturnType<typeof buildServer>>;
const authHeader = { "x-api-key": "test-api-key" };

let broken = false;

async function breakEnqueue() {
  await db.execute(
    sql`ALTER TABLE webhook_deliveries ADD CONSTRAINT test_reject_all CHECK (false) NOT VALID`,
  );
  broken = true;
}

async function restoreEnqueue() {
  if (!broken) return;
  await db.execute(sql`ALTER TABLE webhook_deliveries DROP CONSTRAINT test_reject_all`);
  broken = false;
}

beforeAll(async () => {
  server = await buildServer({ db, cache: null, apiKey: "test-api-key", rateLimit: false });
});

afterAll(async () => {
  await restoreEnqueue();
  await server.close();
});

beforeEach(async () => {
  await db.delete(deliveryTransitions);
  await db.delete(webhookDeliveries);
  await db.delete(webhookSubscriptions);
  await db.delete(campaigns);
  await db.delete(flags);

  await db.insert(flags).values({ key: "tx-flag", name: "Tx flag", enabled: false });
  await db.insert(webhookSubscriptions).values({
    url: "http://localhost:9/hook",
    events: ["flag.toggled", "campaign.activated", "campaign.completed", "campaign.cancelled"],
    secret: "a-secret-that-is-long-enough",
  });
});

afterEach(restoreEnqueue);

const flagRow = () => db.query.flags.findFirst({ where: eq(flags.key, "tx-flag") });
const deliveryCount = async () => (await db.select().from(webhookDeliveries)).length;

describe("PUT /flags/:key", () => {
  it("commits the toggle and its delivery together", async () => {
    const res = await server.inject({
      method: "PUT",
      url: "/api/v1/flags/tx-flag",
      headers: authHeader,
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(200);
    expect((await flagRow())?.enabled).toBe(true);
    expect(await deliveryCount()).toBe(1);
  });

  it("rolls the toggle back when the enqueue fails", async () => {
    await breakEnqueue();

    const res = await server.inject({
      method: "PUT",
      url: "/api/v1/flags/tx-flag",
      headers: authHeader,
      payload: { enabled: true },
    });

    expect(res.statusCode).toBe(500);
    expect((await flagRow())?.enabled).toBe(false);
    expect(await deliveryCount()).toBe(0);
  });
});

describe("campaign worker", () => {
  it("keeps the campaign scheduled and the flag off when the enqueue fails", async () => {
    const [campaign] = await db
      .insert(campaigns)
      .values({
        flagKey: "tx-flag",
        name: "Tx campaign",
        status: "scheduled",
        enableAt: new Date(Date.now() - 60_000),
      })
      .returning();
    await breakEnqueue();

    await processDueCampaigns(db, null, log);

    const row = await db.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(row?.status).toBe("scheduled");
    expect(row?.lastError).toBeTruthy();
    expect((await flagRow())?.enabled).toBe(false);
    expect(await deliveryCount()).toBe(0);

    // Next tick after recovery retries the whole step
    await restoreEnqueue();
    await processDueCampaigns(db, null, log);

    const retried = await db.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(retried?.status).toBe("completed");
    expect((await flagRow())?.enabled).toBe(true);
    expect(await deliveryCount()).toBe(1);
  });
});

describe("DELETE /campaigns/:id", () => {
  it("rolls the cancellation back when the enqueue fails", async () => {
    const [campaign] = await db
      .insert(campaigns)
      .values({
        flagKey: "tx-flag",
        name: "Tx campaign",
        status: "scheduled",
        enableAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    await breakEnqueue();

    const res = await server.inject({
      method: "DELETE",
      url: `/api/v1/campaigns/${campaign.id}`,
      headers: authHeader,
    });

    expect(res.statusCode).toBe(500);
    const row = await db.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(row?.status).toBe("scheduled");
    expect(await deliveryCount()).toBe(0);
  });
});

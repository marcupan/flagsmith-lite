import { and, desc, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";

import type { Campaign, CampaignStatus, CreateCampaignBody } from "@project/shared";

import { diffChanges, hashActor, recordAudit } from "../audit.js";
import type { Cache } from "../cache.js";
import { canTransitionCampaign, validateSchedule } from "../campaigns.js";
import type { Db } from "../db.js";
import { enqueueDeliveries } from "../delivery-service.js";
import {
  campaignInvalidSchedule,
  campaignInvalidState,
  campaignNotFound,
  flagNotFound,
} from "../errors.js";
import { toCampaignResponse } from "../mappers.js";
import { campaignTransitions } from "../metrics.js";
import { campaigns, flags } from "../schema.js";
import { invalidateAllEnvCaches } from "./overrides.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Db;
    cache: Cache | null;
  }
}

const createCampaignSchema = {
  body: {
    type: "object",
    required: ["flagKey", "name", "enableAt"],
    additionalProperties: false,
    properties: {
      flagKey: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-z0-9_-]+$" },
      name: { type: "string", minLength: 1, maxLength: 200 },
      enableAt: { type: "string", format: "date-time" },
      disableAt: { type: "string", format: "date-time" },
      targetRolloutPercentage: { type: "integer", minimum: 0, maximum: 100 },
      notes: { type: "string", maxLength: 4000 },
    },
  },
};

function parseId(raw: string): number | null {
  const id = Number(raw);

  return Number.isInteger(id) && id > 0 ? id : null;
}

export const campaignsRoutes: FastifyPluginAsync = async (fastify) => {
  // POST /campaigns — schedule a new campaign
  fastify.post<{ Body: CreateCampaignBody; Reply: Campaign }>(
    "/",
    { schema: createCampaignSchema },
    async (request, reply) => {
      const body = request.body;
      const enableAt = new Date(body.enableAt);
      const disableAt = body.disableAt ? new Date(body.disableAt) : null;

      const schedule = validateSchedule(enableAt, disableAt);
      if (!schedule.ok) {
        throw campaignInvalidSchedule(schedule.reason);
      }

      // Flag must exist. FK would catch this, but a typed 404 is nicer than
      // Postgres `foreign_key_violation`.
      const flag = await fastify.db.query.flags.findFirst({
        where: eq(flags.key, body.flagKey),
      });
      if (!flag) {
        throw flagNotFound(body.flagKey);
      }

      const [row] = await fastify.db
        .insert(campaigns)
        .values({
          flagKey: body.flagKey,
          name: body.name,
          enableAt,
          disableAt,
          targetRolloutPercentage: body.targetRolloutPercentage ?? null,
          notes: body.notes ?? null,
        })
        .returning();

      const apiKey = request.headers["x-api-key"] as string;
      void recordAudit(
        fastify.db,
        {
          entityType: "campaign",
          entityKey: String(row.id),
          action: "created",
          actor: hashActor(apiKey),
          changes: diffChanges(
            {},
            {
              flagKey: row.flagKey,
              name: row.name,
              enableAt: row.enableAt?.toISOString() ?? null,
              disableAt: row.disableAt?.toISOString() ?? null,
              targetRolloutPercentage: row.targetRolloutPercentage,
            },
          ),
          metadata: { flagKey: row.flagKey },
        },
        request.log,
      );

      return reply.status(201).send(toCampaignResponse(row));
    },
  );

  // GET /campaigns — list with optional status and flagKey filters
  fastify.get<{
    Querystring: { status?: CampaignStatus; flagKey?: string };
    Reply: Campaign[];
  }>(
    "/",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: {
              type: "string",
              enum: ["scheduled", "active", "completed", "cancelled"],
            },
            flagKey: { type: "string", minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (request) => {
      const conditions = [];
      if (request.query.status) {
        conditions.push(eq(campaigns.status, request.query.status));
      }
      if (request.query.flagKey) {
        conditions.push(eq(campaigns.flagKey, request.query.flagKey));
      }

      const rows = await fastify.db
        .select()
        .from(campaigns)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(campaigns.createdAt));

      return rows.map(toCampaignResponse);
    },
  );

  // GET /campaigns/:id — single campaign detail
  fastify.get<{ Params: { id: string }; Reply: Campaign }>("/:id", async (request) => {
    const id = parseId(request.params.id);
    if (!id) throw campaignNotFound(0);

    const row = await fastify.db.query.campaigns.findFirst({
      where: eq(campaigns.id, id),
    });
    if (!row) throw campaignNotFound(id);

    return toCampaignResponse(row);
  });

  // DELETE /campaigns/:id — cancel a scheduled or active campaign
  //
  // Cancelling does NOT touch the flag state. Rationale: if a campaign is
  // already "active" (flag is currently enabled), cancelling it in the API
  // doesn't mean the operator wants the flag disabled — they might want to
  // leave it on and just remove the auto-disable. If they also want to
  // disable the flag, they call PUT /flags/:key { enabled: false } explicitly.
  // The audit log captures the cancellation as a separate event from any
  // subsequent flag change, which is easier to reason about.
  fastify.delete<{ Params: { id: string }; Reply: Campaign }>("/:id", async (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) throw campaignNotFound(0);

    const existing = await fastify.db.query.campaigns.findFirst({
      where: eq(campaigns.id, id),
    });
    if (!existing) throw campaignNotFound(id);

    const fromStatus = existing.status as CampaignStatus;
    if (!canTransitionCampaign(fromStatus, "cancelled")) {
      throw campaignInvalidState(existing.status, "cancelled");
    }

    // Compare-and-set on the status we just validated: if the worker moved the
    // campaign (e.g. active → completed) in between, this matches zero rows
    // and we report the real current state instead of overwriting it.
    // The cancellation webhook is enqueued in the same transaction, so a
    // cancelled campaign always has its notification (and vice versa).
    const now = new Date();
    const row = await fastify.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(campaigns)
        .set({ status: "cancelled", updatedAt: now })
        .where(and(eq(campaigns.id, id), eq(campaigns.status, fromStatus)))
        .returning();

      if (updated) {
        await enqueueDeliveries(tx, {
          flagKey: updated.flagKey,
          eventType: "campaign.cancelled",
          enabled: false,
          correlationId: request.correlationId,
        });
      }

      return updated;
    });

    if (!row) {
      const current = await fastify.db.query.campaigns.findFirst({
        where: eq(campaigns.id, id),
      });
      throw campaignInvalidState(current?.status ?? fromStatus, "cancelled");
    }

    // Invalidate cache as a safety net — if the flag was toggled by the
    // campaign and we're in a half-applied state, this avoids serving stale
    // values. Cheap and harmless when unnecessary.
    await invalidateAllEnvCaches(fastify.cache, row.flagKey, fastify.log);

    const apiKey = request.headers["x-api-key"] as string;
    void recordAudit(
      fastify.db,
      {
        entityType: "campaign",
        entityKey: String(row.id),
        action: "updated",
        actor: hashActor(apiKey),
        changes: {
          status: { from: fromStatus, to: "cancelled" },
        },
        metadata: { flagKey: row.flagKey, transition: "cancel" },
      },
      request.log,
    );

    campaignTransitions.inc({ from: fromStatus, to: "cancelled" });

    return reply.status(200).send(toCampaignResponse(row));
  });
};

import { eq, desc } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import type { CreateFlagBody, Flag, UpdateFlagBody } from "@project/shared";
import { flagKeyExists, flagNotFound } from "../errors.js";
import { toFlagResponse } from "../mappers.js";
import { flags } from "../schema.js";
import { enqueueDeliveries } from "../delivery-service.js";
import { invalidateAllEnvCaches } from "./overrides.js";
import { recordAudit, diffChanges, hashActor } from "../audit.js";
import { isUniqueViolation, type Db } from "../db.js";
import type { Cache } from "../cache.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Db;
    cache: Cache | null;
  }
  interface FastifyRequest {
    correlationId: string;
  }
}

const createFlagSchema = {
  body: {
    type: "object",
    required: ["key", "name"],
    additionalProperties: false,
    properties: {
      key: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        pattern: "^[a-z0-9_-]+$",
      },
      name: { type: "string", minLength: 1, maxLength: 256 },
      enabled: { type: "boolean" },
      description: { type: "string", maxLength: 1024 },
      rolloutPercentage: { type: "integer", minimum: 0, maximum: 100 },
    },
  },
};

const updateFlagSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 256 },
      enabled: { type: "boolean" },
      description: { type: "string", maxLength: 1024 },
      rolloutPercentage: { type: "integer", minimum: 0, maximum: 100 },
    },
  },
};

export const flagsRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /flags — list all flags sorted by creation time (newest first)
  fastify.get<{ Reply: Flag[] }>("/", async () => {
    const rows = await fastify.db.query.flags.findMany({
      orderBy: [desc(flags.createdAt)],
    });

    return rows.map(toFlagResponse);
  });

  // POST /flags — create a new flag
  fastify.post<{ Body: CreateFlagBody; Reply: Flag }>(
    "/",
    { schema: createFlagSchema },
    async (request, reply) => {
      // No "check, then insert": two concurrent creates would both pass the
      // check and the loser would surface as a 500. The unique index on
      // flags.key is the single source of truth — map its violation to 409.
      // The flag and its `flag.created` deliveries commit together (ADR-004
      // §Decision.1): an enqueue failure fails the request and creates nothing.
      const { row, enqueued } = await fastify.db
        .transaction(async (tx) => {
          const [created] = await tx
            .insert(flags)
            .values({
              key: request.body.key,
              name: request.body.name,
              enabled: request.body.enabled ?? false,
              description: request.body.description ?? null,
              rolloutPercentage: request.body.rolloutPercentage ?? 100,
            })
            .returning();

          const count = await enqueueDeliveries(tx, {
            flagKey: created.key,
            eventType: "flag.created",
            enabled: created.enabled,
            correlationId: request.correlationId,
          });

          return { row: created, enqueued: count };
        })
        .catch((err: unknown) => {
          if (isUniqueViolation(err)) {
            throw flagKeyExists(request.body.key);
          }

          throw err;
        });

      if (enqueued > 0) {
        request.log.info({ flagKey: row.key, enqueued }, "Webhook deliveries enqueued");
      }

      // Fire-and-forget: audit write failure never blocks the response
      const apiKey = request.headers["x-api-key"] as string;
      void recordAudit(
        fastify.db,
        {
          entityType: "flag",
          entityKey: row.key,
          action: "created",
          actor: hashActor(apiKey),
          changes: diffChanges(
            {},
            {
              key: row.key,
              name: row.name,
              enabled: row.enabled,
              description: row.description,
              rolloutPercentage: row.rolloutPercentage,
            },
          ),
        },
        request.log,
      );

      return reply.status(201).send(toFlagResponse(row));
    },
  );

  // GET /flags/:key — get a single flag
  fastify.get<{ Params: { key: string }; Reply: Flag }>("/:key", async (request) => {
    const row = await fastify.db.query.flags.findFirst({
      where: eq(flags.key, request.params.key),
    });

    if (!row) {
      throw flagNotFound(request.params.key);
    }

    return toFlagResponse(row);
  });

  // PUT /flags/:key — update flag fields
  fastify.put<{ Params: { key: string }; Body: UpdateFlagBody; Reply: Flag }>(
    "/:key",
    { schema: updateFlagSchema },
    async (request) => {
      const existing = await fastify.db.query.flags.findFirst({
        where: eq(flags.key, request.params.key),
      });

      if (!existing) {
        throw flagNotFound(request.params.key);
      }

      const updates: Partial<typeof flags.$inferInsert> = {
        updatedAt: new Date(),
      };

      if (request.body.name !== undefined) {
        updates.name = request.body.name;
      }

      if (request.body.enabled !== undefined) {
        updates.enabled = request.body.enabled;
      }

      if (request.body.description !== undefined) {
        updates.description = request.body.description;
      }

      if (request.body.rolloutPercentage !== undefined) {
        updates.rolloutPercentage = request.body.rolloutPercentage;
        // Setting rollout automatically enables the flag — a flag with
        // rolloutPercentage makes no sense in disabled state
        if (updates.enabled === undefined) {
          updates.enabled = true;
        }
      }

      // Snapshot before state for audit diff
      const before = {
        name: existing.name,
        enabled: existing.enabled,
        description: existing.description,
        rolloutPercentage: existing.rolloutPercentage,
      };

      // Flag update and webhook deliveries commit together: either the change
      // and its notifications both exist, or neither does. An enqueue failure
      // therefore fails the request (500) and leaves the flag unchanged.
      const { row, enqueued } = await fastify.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(flags)
          .set(updates)
          .where(eq(flags.key, request.params.key))
          .returning();

        // Only an explicit toggle notifies subscribers
        const count =
          request.body.enabled !== undefined
            ? await enqueueDeliveries(tx, {
                flagKey: updated.key,
                eventType: "flag.toggled",
                enabled: updated.enabled,
                correlationId: request.correlationId,
              })
            : 0;

        return { row: updated, enqueued: count };
      });

      if (enqueued > 0) {
        request.log.info({ flagKey: row.key, enqueued }, "Webhook deliveries enqueued");
      }

      // Compute diff and record audit event (fire-and-forget)
      const after = {
        name: row.name,
        enabled: row.enabled,
        description: row.description,
        rolloutPercentage: row.rolloutPercentage,
      };
      const changes = diffChanges(before, after);

      if (Object.keys(changes).length > 0) {
        const apiKey = request.headers["x-api-key"] as string;

        void recordAudit(
          fastify.db,
          {
            entityType: "flag",
            entityKey: row.key,
            action: "updated",
            actor: hashActor(apiKey),
            changes,
          },
          request.log,
        );
      }

      // Invalidate cache for all environments (flag default change affects all).
      // After commit on purpose: invalidating inside the transaction would let
      // a concurrent read refill the cache with the pre-commit value.
      await invalidateAllEnvCaches(fastify.cache, request.params.key, fastify.log);

      return toFlagResponse(row);
    },
  );

  // DELETE /flags/:key — remove flag
  fastify.delete<{ Params: { key: string }; Reply: { deleted: true } }>(
    "/:key",
    async (request, reply) => {
      // Delete and `flag.deleted` deliveries commit together. Deliveries keep
      // the key as plain text (no FK to flags), so they outlive the row; the
      // worker then reports `enabled: false` for a flag that no longer exists.
      const { deleted, enqueued } = await fastify.db.transaction(async (tx) => {
        const [row] = await tx.delete(flags).where(eq(flags.key, request.params.key)).returning();

        // Unknown key: nothing changed, so nobody is notified
        if (!row) {
          return { deleted: undefined, enqueued: 0 };
        }

        const count = await enqueueDeliveries(tx, {
          flagKey: row.key,
          eventType: "flag.deleted",
          enabled: false,
          correlationId: request.correlationId,
        });

        return { deleted: row, enqueued: count };
      });

      if (!deleted) {
        throw flagNotFound(request.params.key);
      }

      if (enqueued > 0) {
        request.log.info({ flagKey: deleted.key, enqueued }, "Webhook deliveries enqueued");
      }

      // Record audit for deletion — diff is full object → empty
      const apiKey = request.headers["x-api-key"] as string;

      void recordAudit(
        fastify.db,
        {
          entityType: "flag",
          entityKey: deleted.key,
          action: "deleted",
          actor: hashActor(apiKey),
          changes: diffChanges(
            {
              key: deleted.key,
              name: deleted.name,
              enabled: deleted.enabled,
              description: deleted.description,
              rolloutPercentage: deleted.rolloutPercentage,
            },
            {},
          ),
        },
        request.log,
      );

      // Invalidate cache for all environments after deletion
      await invalidateAllEnvCaches(fastify.cache, request.params.key, fastify.log);

      return reply.status(200).send({ deleted: true });
    },
  );
};

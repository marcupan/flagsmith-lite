import { sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import {
  API_VERSION,
  Timestamp,
  type DependencyStatus,
  type HealthResponse,
} from "@project/shared";

/**
 * A probe slower than this counts as "down". Load balancers and Kubernetes
 * probes have their own timeouts (usually 1–5 s); answering late is the same
 * as not answering, and a hung probe must not pin the request forever.
 */
const PROBE_TIMEOUT_MS = 2000;

async function probe(check: () => Promise<unknown>): Promise<DependencyStatus> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("probe timeout")), PROBE_TIMEOUT_MS);
  });

  try {
    await Promise.race([check(), timeout]);

    return "ok";
  } catch {
    return "down";
  } finally {
    clearTimeout(timer);
  }
}

// Health check — probes Postgres and (when configured) Redis.
//
// Redis counts as a hard dependency only when REDIS_URL is set: evaluate
// falls back to the DB when the cache errors, but an operator who configured
// a cache wants to know it is gone. Postgres is always required.
export const healthRoute: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Reply: HealthResponse }>("/health", async (request, reply) => {
    const cache = fastify.cache;

    const [database, cacheStatus] = await Promise.all([
      probe(() => fastify.db.execute(sql`select 1`)),
      cache
        ? probe(async () => {
            // The client is created with lazyConnect + no offline queue, so a
            // command before the first connect fails instantly. Open it here,
            // or the first probe after boot reports a healthy Redis as down.
            if (cache.status === "wait") {
              await cache.connect();
            }

            return cache.ping();
          })
        : Promise.resolve<DependencyStatus>("skipped"),
    ]);

    const healthy = database !== "down" && cacheStatus !== "down";

    if (!healthy) {
      request.log.warn({ database, cache: cacheStatus }, "Health check failed");
    }

    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? "ok" : "unavailable",
      version: API_VERSION,
      timestamp: Timestamp(),
      checks: { database, cache: cacheStatus },
    });
  });
};

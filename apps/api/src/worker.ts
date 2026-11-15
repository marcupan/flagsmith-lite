/**
 * Standalone worker process.
 *
 * Polls for two kinds of pending work on each tick:
 *   1. Webhook deliveries (pending / retrying)
 *   2. Due campaigns (scheduled → enable, active → disable)
 *
 * Runs as a separate process from the API server — same codebase,
 * different entry point. This is the pattern Docker Compose uses:
 *   api:    pnpm exec tsx src/index.ts
 *   worker: pnpm exec tsx src/worker.ts
 *
 * Each tick processes both kinds independently: failures in one don't block
 * the other, so a broken webhook consumer can't delay campaign execution.
 */

import pino from "pino";

import { createCache } from "./cache.js";
import { processDueCampaigns } from "./campaign-service.js";
import { createDb } from "./db.js";
import { processPendingDeliveries } from "./delivery-service.js";

const POLL_INTERVAL_MS = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 2000);

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" }).child({
  service: "flagsmith-worker",
});

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('Required env var "DATABASE_URL" is not set');
  }

  const db = createDb(databaseUrl);

  // Cache is optional — if Redis isn't configured, campaigns still execute;
  // stale reads just persist for up to the per-entry TTL (30s).
  const redisUrl = process.env.REDIS_URL;
  const cache = redisUrl ? createCache(redisUrl) : null;

  logger.info({ pollInterval: POLL_INTERVAL_MS, cacheEnabled: cache !== null }, "Worker started");

  // Graceful shutdown
  let running = true;

  const shutdown = () => {
    logger.info("Shutting down worker...");
    running = false;
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  while (running) {
    // Deliveries and campaigns are independent — a failure in one shouldn't
    // stop the other. Wrapping each in its own try/catch is more resilient
    // than a single top-level catch that abandons the tick on first error.
    try {
      const processed = await processPendingDeliveries(db, logger);

      if (processed > 0) {
        logger.info({ processed }, "Delivery batch completed");
      }
    } catch (err) {
      logger.error({ err }, "Delivery poll cycle failed");
    }

    try {
      const processed = await processDueCampaigns(db, cache, logger);

      if (processed > 0) {
        logger.info({ processed }, "Campaign batch completed");
      }
    } catch (err) {
      logger.error({ err }, "Campaign poll cycle failed");
    }

    // Wait before the next poll
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  logger.info("Worker stopped");
  process.exit(0);
}

main().catch((err) => {
  logger.fatal({ err }, "Worker failed to start");
  process.exit(1);
});

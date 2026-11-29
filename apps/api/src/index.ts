import fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createDb, DB_POOL_MAX, type Db } from "./db.js";
import { createCache, type Cache } from "./cache.js";
import { resolveErrorResponse } from "./error-handler.js";
import { authPlugin } from "./plugins/auth.js";
import { healthRoute } from "./routes/health.js";
import { flagsRoutes } from "./routes/flags.js";
import { evaluateRoutes } from "./routes/evaluate.js";
import { overridesRoutes } from "./routes/overrides.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import { adminRoutes } from "./routes/admin.js";
import { experimentsRoutes } from "./routes/experiments.js";
import { campaignsRoutes } from "./routes/campaigns.js";
import {
  registry,
  httpRequestDuration,
  httpRequestTotal,
  dbPoolMaxConnections,
} from "./metrics.js";

const isProd = process.env.NODE_ENV === "production";

export interface BuildServerOptions {
  db: Db;
  cache: Cache | null;
  apiKey: string;
  rateLimit?: boolean;
}

export async function buildServer(opts: BuildServerOptions) {
  const server = fastify({
    logger: { level: isProd ? "info" : "debug" },
    // Behind a load balancer every client shares the proxy's IP, so the
    // per-IP rate limit would throttle everyone together. Trust
    // X-Forwarded-For only when explicitly enabled — otherwise any client
    // could spoof it to dodge the limit.
    trustProxy: process.env.TRUST_PROXY === "true",
    // Accept caller-supplied ID only if it looks like a safe identifier (UUID or
    // alphanumeric slug ≤ 64 chars). Arbitrary values are rejected to prevent log
    // injection — newlines or ANSI codes in IDs can forge entries in aggregators.
    genReqId: (req) => {
      const id = req.headers["x-request-id"];

      if (typeof id === "string" && /^[\w-]{1,64}$/.test(id)) {
        return id;
      }

      return randomUUID();
    },
  });

  // Add a service name to every log line
  server.log = server.log.child({ service: "flagsmith-api" });

  // Propagate correlationId across the entire request lifecycle.
  // Callers can supply X-Correlation-Id to trace a flow end-to-end;
  // otherwise a fresh UUID is generated.
  server.addHook("onRequest", (request, _reply, done) => {
    const incoming = request.headers["x-correlation-id"];
    const correlationId =
      typeof incoming === "string" && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();

    // Store on request for route handlers and downstream services
    request.correlationId = correlationId;

    // Replace the request logger with a child that includes correlationId
    request.log = request.log.child({ correlationId, service: "flagsmith-api" });

    done();
  });

  server.addHook("onSend", async (request, reply) => {
    void reply.header("x-request-id", request.id);
    void reply.header("x-correlation-id", request.correlationId);
  });

  const corsOrigin = process.env.CORS_ORIGIN ?? "http://localhost:5173";

  if (corsOrigin === "*") {
    throw new Error("CORS_ORIGIN=* is not permitted — set a specific origin");
  }

  await server.register(cors, { origin: corsOrigin });

  // crossOriginResourcePolicy defaults to "same-origin" (secure).
  // The CORS plugin already adds Access-Control-Allow-Origin for allowed origins;
  // there is no need to weaken CORP to "cross-origin" for a JSON API.
  await server.register(helmet);

  if (opts.rateLimit !== false) {
    await server.register(rateLimit, {
      max: 100,
      timeWindow: "1 minute",
      errorResponseBuilder: (_req, context) => ({
        code: "RATE_LIMIT_EXCEEDED",
        message: `Rate limit exceeded — retry after ${Math.ceil(context.ttl / 1000)}s`,
      }),
    });
  }

  // Decorate with db and cache so route plugins can access them
  server.decorate("db", opts.db);
  server.decorate("cache", opts.cache);

  server.setErrorHandler((error, request, reply) => {
    const { statusCode, code, message } = resolveErrorResponse(error);

    if (statusCode >= 500) {
      request.log.error({ err: error }, "Unhandled server error");
    } else {
      request.log.warn({ err: error }, "Client error");
    }

    void reply.status(statusCode).send({
      code,
      message,
      requestId: request.id,
    });
  });

  // Record request metrics on every response (golden signals: latency + traffic)
  server.addHook("onResponse", (request, reply, done) => {
    const route = request.routeOptions?.url || "unknown";
    const labels = { method: request.method, route, status: String(reply.statusCode) };

    httpRequestDuration.observe(labels, reply.elapsedTime / 1000);
    httpRequestTotal.inc(labels);

    done();
  });

  // Prometheus metrics endpoint — unprotected (infra, not business API)
  server.get("/metrics", async (_request, reply) => {
    void reply.header("Content-Type", registry.contentType);

    return registry.metrics();
  });

  // Health check — unversioned (infrastructure, not business API)
  await server.register(healthRoute);

  // API v1 — all business routes under /api/v1/
  await server.register(
    async (v1) => {
      // Public routes — no auth required
      await v1.register(evaluateRoutes, { prefix: "/evaluate" });

      // Protected routes — require an API key
      await v1.register(async (authed) => {
        await authed.register(authPlugin, { apiKey: opts.apiKey });
        await authed.register(flagsRoutes, { prefix: "/flags" });
        await authed.register(overridesRoutes, { prefix: "/flags/:key/overrides" });
        await authed.register(webhooksRoutes, { prefix: "/webhooks" });
        await authed.register(adminRoutes, { prefix: "/admin" });
        await authed.register(experimentsRoutes, { prefix: "/experiments" });
        await authed.register(campaignsRoutes, { prefix: "/campaigns" });
      });
    },
    { prefix: "/api/v1" },
  );

  return server;
}

async function start() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('Required env var "DATABASE_URL" is not set');
  }

  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    throw new Error('Required env var "API_KEY" is not set');
  }

  if (isProd && apiKey === "change-me-in-production") {
    throw new Error(
      "API_KEY must be changed from the default example value before running in production",
    );
  }

  const redisUrl = process.env.REDIS_URL;
  const cache = redisUrl ? createCache(redisUrl) : null;

  const db = createDb(databaseUrl);

  // Expose pool size as Prometheus metric (Incident 001 action item)
  dbPoolMaxConnections.set(DB_POOL_MAX);

  const server = await buildServer({ db, cache, apiKey });
  const port = Number(process.env.PORT ?? 3000);

  // Graceful shutdown: on SIGTERM (every deploy / pod eviction) stop accepting
  // connections, let in-flight requests finish, then close the pools. Without
  // this the process dies mid-request and callers see connection resets.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.log.info({ signal }, "Shutting down API");

    try {
      await server.close();
      await db.close();
      cache?.disconnect();
      process.exit(0);
    } catch (err) {
      server.log.error({ err }, "Error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  try {
    await server.listen({ port, host: "0.0.0.0" });
  } catch (error) {
    server.log.error({ err: error }, "Failed to start server");
    process.exit(1);
  }
}

// Only start when this file is the entry point (not when imported by tests)
const isMain = resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  void start();
}

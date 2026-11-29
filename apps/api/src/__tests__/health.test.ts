import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../index.js";
import { createDb, type Db } from "../db.js";
import { createCache, type Cache } from "../cache.js";
import { API_VERSION } from "@project/shared";

const db = createDb(process.env.DATABASE_URL!);
let server: Awaited<ReturnType<typeof buildServer>>;

beforeAll(async () => {
  server = await buildServer({ db, cache: null, apiKey: "test-api-key", rateLimit: false });
});

afterAll(() => server.close());

describe("GET /health", () => {
  it("returns 200 with correct payload shape", async () => {
    const res = await server.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.version).toBe(API_VERSION);
    expect(typeof body.timestamp).toBe("string");
  });

  it("reports the database as ok and the unconfigured cache as skipped", async () => {
    const res = await server.inject({ method: "GET", url: "/health" });
    expect(res.json().checks).toEqual({ database: "ok", cache: "skipped" });
  });

  it("returns 503 when the database is unreachable", async () => {
    const brokenDb = {
      execute: () => Promise.reject(new Error("connection refused")),
    } as unknown as Db;
    const s = await buildServer({ db: brokenDb, cache: null, apiKey: "k", rateLimit: false });

    const res = await s.inject({ method: "GET", url: "/health" });
    await s.close();

    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe("unavailable");
    expect(res.json().checks.database).toBe("down");
  });

  it("returns 503 when a configured cache is unreachable", async () => {
    const brokenCache = {
      ping: () => Promise.reject(new Error("ECONNREFUSED")),
    } as unknown as Cache;
    const s = await buildServer({ db, cache: brokenCache, apiKey: "k", rateLimit: false });

    const res = await s.inject({ method: "GET", url: "/health" });
    await s.close();

    expect(res.statusCode).toBe(503);
    expect(res.json().checks).toEqual({ database: "ok", cache: "down" });
  });

  it("reports a real, lazily connected Redis as ok on the very first probe", async () => {
    const cache = createCache(process.env.REDIS_URL!);
    const s = await buildServer({ db, cache, apiKey: "k", rateLimit: false });

    const res = await s.inject({ method: "GET", url: "/health" });
    await s.close();
    cache.disconnect();

    expect(res.json().checks.cache).toBe("ok");
    expect(res.statusCode).toBe(200);
  });

  it("returns x-request-id header", async () => {
    const res = await server.inject({ method: "GET", url: "/health" });
    expect(res.headers["x-request-id"]).toBeDefined();
  });

  it("reflects x-request-id from request", async () => {
    const id = "my-trace-id-123";
    const res = await server.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": id },
    });
    expect(res.headers["x-request-id"]).toBe(id);
  });

  it("sets security headers via helmet", async () => {
    const res = await server.inject({ method: "GET", url: "/health" });
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

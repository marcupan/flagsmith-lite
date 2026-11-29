import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Db = ReturnType<typeof createDb>;

/** Handle passed into a `db.transaction(async (tx) => …)` callback. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Anything that can run queries: the pool or an open transaction. Functions
 * that write rows which must commit together with the caller's change (e.g.
 * webhook deliveries) take this, so the caller decides the transaction scope.
 */
export type DbExecutor = Db | Tx;

/** Pool size per process. Exported so the pool-size gauge reports the real value. */
export const DB_POOL_MAX = 10;

export function createDb(url: string) {
  // SSL matrix:
  //   *.railway.internal  — private network, no SSL needed  → false
  //   *.rlwy.net          — Railway public proxy, SSL required → { rejectUnauthorized: false }
  //   localhost / db:port — local dev / CI, no SSL           → false
  const ssl = url.includes(".rlwy.net") ? { rejectUnauthorized: false } : false;

  const client = postgres(url, {
    ssl,
    max: DB_POOL_MAX,
    idle_timeout: 20,
    connect_timeout: 10,
  });

  return Object.assign(drizzle(client, { schema }), {
    /** Close the pool — used by graceful shutdown so in-flight queries finish. */
    close: () => client.end({ timeout: 5 }),
  });
}

/**
 * True when a Postgres error is a unique-constraint violation (SQLSTATE 23505).
 * Drizzle wraps driver errors, so the code may sit on the error or its `cause`.
 */
export function isUniqueViolation(err: unknown): boolean {
  const codeOf = (e: unknown) =>
    e && typeof e === "object" && "code" in e ? (e as { code: unknown }).code : undefined;

  return (
    codeOf(err) === "23505" ||
    (err instanceof Error && codeOf((err as Error & { cause?: unknown }).cause) === "23505")
  );
}

# flagsmith-lite

A feature flag platform with percentage targeting, per-environment overrides, A/B experiments, scheduled campaigns,
webhook delivery, and a full observability stack — built as a realistic training ground for Senior → Staff Engineer
growth.

This is **not** a production system. It exists to practice architectural decision-making, reliability engineering, typed
API contracts, and technical communication — all in a monorepo that mirrors real-world patterns.

## Quick Start

```bash
pnpm install
pnpm doctor                          # verify environment (Node 22+, pnpm, Docker)
docker compose up -d db cache        # Postgres 16 + Redis 7
pnpm --filter @project/api migrate   # run Drizzle migrations
pnpm dev                             # start API (port 3000) + Web (port 5173)
curl http://localhost:3000/health    # verify API is running
```

## Architecture

```
┌──────────────────────────────────────────────────────┐
│                    pnpm monorepo                     │
│                                                      │
│  apps/                                               │
│  ├── api/        Fastify 5 REST API                  │
│  │               Flags, targeting, env overrides     │
│  │               Experiments, campaigns, audit log   │
│  │               Webhooks + admin, Redis cache       │
│  │               Auth via X-Api-Key, rate limiting   │
│  │               Prometheus /metrics                 │
│  │                                                   │
│  └── web/        React 19 + Vite dashboard           │
│                  List, toggle, create, delete flags  │
│                  PostHog product analytics           │
│                                                      │
│  packages/                                           │
│  ├── shared/     TypeScript contracts (Flag, errors) │
│  │               Branded types (FlagKey, Timestamp)  │
│  │               Delivery state machine              │
│  ├── sdk/        Typed client for evaluate endpoint  │
│  │               Fail-closed: isEnabled() → false    │
│  │               Injectable fetch, AbortController   │
│  ├── cli/        Internal platform CLI               │
│  │               new:adr, health, simulate, metrics  │
│  └── config-*/   Shared lint + TS configs            │
│                                                      │
│  infra/          Prometheus, Grafana, alert rules    │
│  workflows/      n8n automation (gradual rollout)    │
└──────────────────────┬───────────────────────────────┘
                       │
         ┌─────────────┼─────────────┐
         ▼             ▼             ▼
   ┌──────────┐  ┌──────────┐  ┌──────────────┐
   │ Postgres │  │  Redis   │  │ Hetzner CX22 │
   │    16    │  │    7     │  │ Compose+Caddy│
   └──────────┘  └──────────┘  └──────────────┘

Webhook delivery flow:

  Admin toggles flag ──→ PUT /flags/:key ──→ DB update
                                                │
                                                ▼
                                          enqueueDeliveries()
                                          (one per active subscription)
                                                │
                                                ▼
                                        ┌───────────────┐
                                        │    Worker     │
                                        │  polls every  │
                                        │    2 seconds  │
                                        └───────┬───────┘
                                                │
                                         POST consumer URL
                                         X-Webhook-Signature
                                                │
                                     ┌──────────┼──────────┐
                                     ▼          ▼          ▼
                                  delivered   retrying    dead
                                  (200 OK)    (5xx/net)  (max retries)
```

## Key Decisions

| Decision             | Choice                             | Record                                          |
| -------------------- | ---------------------------------- | ----------------------------------------------- |
| API style            | REST + Fastify + shared TS types   | [ADR-001](docs/adr/001-api-style.md)            |
| DB schema            | Single `flags` table, boolean-only | [ADR-002](docs/adr/002-db-schema-strategy.md)   |
| Environment model    | Per-env overrides (implemented)    | [ADR-003](docs/adr/003-environment-model.md)    |
| Queue technology     | pg-boss — decided, not yet implemented | [ADR-004](docs/adr/004-queue-technology.md)     |
| Idempotency strategy | `SKIP LOCKED` via pg-boss — decided, not yet implemented | [ADR-005](docs/adr/005-idempotency-strategy.md) |

## API

Full endpoint reference with request/response examples: [docs/API.md](docs/API.md)

### Flags & evaluation

| Endpoint                                   | Auth    | Description                                           |
| ------------------------------------------ | ------- | ----------------------------------------------------- |
| `GET /health`                              | Public  | Health check (unversioned)                            |
| `GET /metrics`                             | Public  | Prometheus metrics (unversioned)                      |
| `GET /api/v1/flags`                        | API key | List all flags                                        |
| `POST /api/v1/flags`                       | API key | Create flag                                           |
| `GET /api/v1/flags/:key`                   | API key | Get single flag                                       |
| `PUT /api/v1/flags/:key`                   | API key | Update flag (toggles trigger webhooks)                |
| `DELETE /api/v1/flags/:key`                | API key | Delete flag                                           |
| `GET /api/v1/evaluate/:key`                | Public  | Evaluate flag (cached; `?userId=` targeting, `?env=`) |
| `GET /api/v1/flags/:key/overrides`         | API key | List per-environment overrides                        |
| `PUT /api/v1/flags/:key/overrides/:env`    | API key | Upsert override (dev/staging/prod)                    |
| `DELETE /api/v1/flags/:key/overrides/:env` | API key | Remove override                                       |

### Experiments & campaigns

| Endpoint                                | Auth    | Description                              |
| --------------------------------------- | ------- | ---------------------------------------- |
| `POST /api/v1/experiments`              | API key | Create A/B experiment (draft)            |
| `POST /api/v1/experiments/:id/start`    | API key | Start experiment (draft → running)       |
| `POST /api/v1/experiments/:id/conclude` | API key | Conclude with ship/rollback/inconclusive |
| `GET /api/v1/experiments/:id/results`   | API key | Cohort evaluation counts                 |
| `POST /api/v1/campaigns`                | API key | Schedule flag enable/disable at instants |
| `GET /api/v1/campaigns`                 | API key | List campaigns (`?flagKey=`, `?status=`) |
| `DELETE /api/v1/campaigns/:id`          | API key | Cancel campaign (does not touch flag)    |

### Webhooks & admin

| Endpoint                                       | Auth    | Description                         |
| ---------------------------------------------- | ------- | ----------------------------------- |
| `POST /api/v1/webhooks`                        | API key | Register consumer URL               |
| `GET /api/v1/webhooks`                         | API key | List subscriptions                  |
| `DELETE /api/v1/webhooks/:id`                  | API key | Remove subscription                 |
| `GET /api/v1/admin/delivery-stats`             | API key | Aggregate delivery counts by state  |
| `GET /api/v1/admin/deliveries/:id`             | API key | Single delivery detail              |
| `GET /api/v1/admin/deliveries/:id/transitions` | API key | State history for a delivery        |
| `POST /api/v1/admin/deliveries/:id/replay`     | API key | Re-enqueue a failed/dead delivery   |
| `GET /api/v1/admin/audit`                      | API key | Immutable audit log (who/what/when) |

## Development

```bash
pnpm verify          # format + lint + typecheck + build + docs link check
pnpm test            # all tests (requires Postgres on port 5433)
pnpm test:unit       # unit tests only (no Docker needed)
pnpm build           # turbo build (topological, cached)
pnpm typecheck       # turbo typecheck
pnpm format:write    # auto-format all files
pnpm clean           # remove all build artifacts and node_modules
```

### Running the worker

The worker is a separate process with two responsibilities, isolated from each other (a failure in one doesn't block
the other): webhook delivery (polls pending deliveries) and campaign execution (enables/disables flags whose schedule
is due).

```bash
# In a separate terminal (needs Postgres running)
cd apps/api
DATABASE_URL=postgres://flagr:password@localhost:5433/flagr pnpm exec tsx src/worker.ts
```

Or use Docker Compose, which starts everything together:

```bash
docker compose up --build -d    # API + worker + web + Postgres + Redis
```

### Webhook simulation

```bash
export API_KEY=change-me-in-production
export BASE=http://localhost:3000/api/v1

# 1. Create a flag
curl -s -X POST "$BASE/flags" \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -d '{"key":"dark-mode","name":"Dark Mode","enabled":false}' | jq .

# 2. Register a webhook consumer
curl -s -X POST "$BASE/webhooks" \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -d '{"url":"https://httpbin.org/post","events":["flag.toggled"],"secret":"my-secret-at-least-16-chars"}' | jq .

# 3. Toggle the flag (triggers webhook delivery)
curl -s -X PUT "$BASE/flags/dark-mode" \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -H "X-Correlation-Id: test-001" \
  -d '{"enabled":true}' | jq .

# 4. Check delivery status
curl -s "$BASE/admin/delivery-stats" -H "X-Api-Key: $API_KEY" | jq .
```

Build pipeline uses [Turborepo](https://turbo.build/) for caching and topological task ordering. Repeated `pnpm build`
or `pnpm typecheck` runs hit cache (~100 ms) when source hasn't changed.

## Tests

| Package   | Unit | Integration + E2E | Total    |
| --------- | ---- | ----------------- | -------- |
| shared    | 55   | —                 | 55       |
| sdk       | 16   | —                 | 16       |
| api       | 97   | ~135              | ~230     |
| **Total** |      |                   | **~300** |

Unit tests cover pure logic (targeting hash, cohort assignment, state machines, audit diffing, circuit breaker).
Integration tests run every route against real Postgres, including incident-replay scenarios for campaigns.

```bash
pnpm --filter @project/api test:unit         # fast, no Docker
pnpm --filter @project/api test:integration  # needs Postgres (flags, webhooks, experiments, campaigns, audit)
pnpm --filter @project/api test:e2e          # needs Postgres
pnpm --filter @project/shared test           # branded types, errors, state machine
pnpm --filter @project/sdk test              # SDK client with mock fetch
```

## Project Scope

This project is deliberately constrained. Full scope analysis: [docs/SCOPE.md](docs/SCOPE.md)

**In scope:** boolean flags with percentage targeting, per-environment overrides, A/B experiments, scheduled campaigns,
webhook delivery with retry and circuit breaker, immutable audit log, REST API, API key auth, Redis cache, Docker,
CI pipeline, typed SDK, state machines, admin endpoints, structured logging, Prometheus + Grafana observability.

**Explicitly excluded:** Kafka, multi-tenancy, real-time dashboard, OAuth subscription auth, payload templates, inbound
webhooks, typed flag values (string/number/JSON). Each exclusion has a documented "when to revisit" trigger.

**Effort/Impact analysis:** [docs/EFFORT-IMPACT.md](docs/EFFORT-IMPACT.md)

## Status

**Phase 1 — Foundation (completed):**

- REST API with full CRUD + evaluate endpoint, versioned under `/api/v1`
- Redis caching with graceful degradation
- Typed SDK with fail-closed defaults, branded types for compile-time safety
- Turborepo build pipeline with Docker multi-stage
- CI pipeline (verify → integration → Docker smoke)

**Phase 2 — Webhook Delivery (completed):**

- Subscription management, delivery state machine (pending → sending → delivered / retrying → dead)
- HMAC-SHA256 payload signing, retry with a 5-attempt cap (currently fixed ~2 s poll interval; exponential backoff ships with the queue work — see Next), per-domain circuit breaker
- Correlation ID propagation, structured JSON logging (pino)
- Admin endpoints (stats, detail, transitions, replay) + delivery audit trail

**Phase 3 — Delivery & Operations (completed):**

- CI/CD pipeline with deploy/rollback scripts and merge checklist
- Prometheus metrics, SLI/SLO definitions ([docs/SLO.md](docs/SLO.md)), Grafana dashboard, alert rules
- DX audit with measured fixes ([docs/DX-AUDIT.md](docs/DX-AUDIT.md)), setup script
- Internal platform: shared configs + CLI tool ([docs/PLATFORM.md](docs/PLATFORM.md))
- Incident simulations + postmortems ([docs/incidents/](docs/incidents/))
- k6 load testing ([docs/LOAD-TEST-REPORT.md](docs/LOAD-TEST-REPORT.md)), technical vision ([docs/VISION.md](docs/VISION.md))

**Phase 4 — Product & Growth (4.1–4.5 completed, 4.6 in progress):**

- Percentage targeting via deterministic SHA-256 hashing (`?userId=`)
- Per-environment overrides — [RFC-001](docs/rfcs/RFC-001-environment-model.md) implemented
- Immutable audit log with field-level diffs and actor identification
- Product analytics: per-flag Prometheus counters + PostHog events ([docs/ANALYTICS-DASHBOARD.md](docs/ANALYTICS-DASHBOARD.md))
- A/B experiment framework with sticky cohorts ([docs/EXPERIMENTATION.md](docs/EXPERIMENTATION.md))
- Campaign automation: scheduled flag toggles + n8n workflows ([docs/CAMPAIGNS.md](docs/CAMPAIGNS.md)) — _in flight_

**Deployment:** manual Docker Compose target. The Hetzner CX22 + Caddy runbook lives in the untracked `docs/curriculum-study/` notes — no server config is codified in this repo (Railway config archived in `railway.toml`). A cloud target with CI-driven delivery is Phase C of [docs/ROADMAP-2026-08.md](docs/ROADMAP-2026-08.md).

**Next:** the forward plan was revised on 2026-08-17 — see [docs/ROADMAP-2026-08.md](docs/ROADMAP-2026-08.md):

- **Phase A** — implement ADR-004/005 for real: pg-boss, exponential backoff, multi-worker safety, transactional enqueue
- **Phase B** — realtime operations dashboard: NestJS WebSocket gateway (`apps/realtime`) + live delivery feed
- **Phase C** — OpenTelemetry tracing + AWS deployment (ECS Fargate, RDS, ElastiCache) with a CI deploy job
- **Phase D** — auth hardening (the former "Phase 5 — Security & Scale" scope): scoped keys, JWT + RBAC, SSRF guard, secret encryption

## Known limitations

- **Auth is a single shared `X-Api-Key`** for every write endpoint today — no
  per-service scoping, JWT, or RBAC. That's the explicit target of Phase 5 above.
- **Webhook secrets are stored in plaintext** in Postgres (documented risk, see
  [SELF-REVIEW.md](docs/prs/SELF-REVIEW.md) blocker #2 and
  [docs/SCOPE.md](docs/SCOPE.md)). Encryption at rest is deferred until the project
  handles real customer data or a key-management strategy is in place.
- **Single-tenant by design** — multi-tenancy, quota enforcement, and billing are
  explicitly out of scope for v1 (see [docs/SCOPE.md](docs/SCOPE.md)).
- **Horizontal scaling is unvalidated.** [docs/VISION.md](docs/VISION.md) flags
  "horizontal scaling reveals hidden state" as an open risk; the plan is to load-test
  at 500 VU before declaring the worker safe to run as more than one instance.
- **The delivery/campaign poll has no row locking** — the `FOR UPDATE SKIP LOCKED`
  strategy from ADR-005 is not implemented, so a second worker instance would
  double-deliver. Retry backoff is likewise not exponential yet (`backoffDelay()`
  exists but is unused; there is no `next_attempt_at` column). Both are Phase A of
  [docs/ROADMAP-2026-08.md](docs/ROADMAP-2026-08.md).
- **`flag.created` / `flag.deleted` events are declared** (and documented in
  [docs/API.md](docs/API.md)) **but never enqueued** — only `flag.toggled` and the
  campaign events fire today. Scheduled for Phase A.
- Campaign automation (Phase 4.6) is the most recently landed slice and is still
  marked in-progress in the Status section above.

## License

`package.json` declares `ISC`, but no `LICENSE` file exists at the repo root yet —
add one that matches before treating this as reusable/redistributable code.

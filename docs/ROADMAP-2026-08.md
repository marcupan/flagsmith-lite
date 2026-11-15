# Roadmap 2026-08 — from feature-flag service to operated platform

> Revision of the forward plan ("Next / Phase 5" in README § Status), 2026-08-17.
> Product scope decisions in [SCOPE.md](SCOPE.md) are unchanged except where a
> documented revisit trigger has fired (realtime dashboard — Phase B).
>
> Driver: the highest-value gaps between this codebase and a production platform are
> (1) the queue/retry layer that ADR-004/005 designed but never landed, (2) any
> realtime channel to the dashboard, (3) distributed tracing, and (4) a cloud target
> with CI-driven delivery. Phases are ordered by that value; each closes a documented
> gap rather than adding surface.

## Phase 0 — honesty pass (prerequisite, ~1 day)

Close the gap between documentation claims and code before building on top.

- [ ] Commit and push the campaigns slice (currently local-only: 16 modified + 11 untracked files; GitHub HEAD predates it).
- [x] ADR-004 / ADR-005 status updated to "Accepted — implementation pending" (2026-08-17).
- [x] README/PORTFOLIO: stop claiming exponential backoff / Hetzner deploy until real (2026-08-17).
- [ ] Remove `flagsmith-lite-backup.sql` from the repo; add a `LICENSE` file (README already flags it).
- [ ] `test:integration` currently lists only 6 files — include the audit, overrides, experiments, campaigns suites so CI runs the full set.
- [ ] `/health` returns a static 200 — probe Postgres (and Redis when configured), return 503 on failure, matching what the runbook assumes.

**Done when:** GitHub HEAD matches README claims; CI runs the full integration suite.

## Phase A — implement ADR-004/005: real queue, real retries (~1 week)

The worker today is a hand-rolled 2 s poll: no locking (single instance only), no
`next_attempt_at` column, and `backoffDelay()` is written but never called. This
phase turns two "Accepted" ADRs into shipped code.

- pg-boss as the job transport (ADR-004 decision): transactional enqueue in the same
  Postgres transaction as the flag/campaign update — closes the enqueue/update
  atomicity gap (today they are separate statements).
- Exponential backoff with a cap via retry config; the delivery state machine in
  `webhook_deliveries` remains the source of truth (ADR-004 §Decision.4).
- Multi-worker safety via the single-consumer guarantee (`SKIP LOCKED` internally,
  per ADR-005); demo with 2 worker replicas in compose.
- Enqueue `flag.created` / `flag.deleted` (declared in `WEBHOOK_EVENT_TYPES` and
  documented in API.md, currently never fired anywhere).
- Metrics: queue-depth gauge moves from a table count to queue state; keep alert
  thresholds, note any semantic shift in SLO.md.

**Done when:** two workers run concurrently with zero duplicate deliveries under the
consumer-outage incident simulation; retry timestamps show exponential spacing;
ADR-004/005 statuses flip to "Accepted — implemented".

## Phase B — realtime operations dashboard (~1 week)

SCOPE.md excludes "real-time dashboard" with a revisit trigger — this phase is that
trigger firing: operating the delivery pipeline through refresh-on-mount is the pain.

- New service `apps/realtime`: a **NestJS WebSocket gateway**. Deliberately a
  separate process from the core API — long-lived connections have a different
  scaling/deploy/memory profile than request/response traffic. Core API stays
  Fastify (ADR-001 unchanged).
- Event source: Redis pub/sub, published from `transitionDelivery()` and the
  campaign service — the two choke points all state changes already flow through.
- Client: reconnect with backoff, snapshot-then-stream on connect, buffered updates.
  Move the dashboard data layer to TanStack Query while touching it.
- Live views: delivery feed, queue depth, campaign timeline; event history backed by
  timestamped queries (`delivery_transitions` is already the event log — reuse it).
- New ADR: **WebSocket vs SSE** — honest trade-off (SSE would suffice for a one-way
  feed; WS is chosen for bidirectional ops actions and the scaling discussion), plus
  the gateway-as-separate-process rationale.
- Auth on the WS handshake (API key for now; upgraded in Phase D).

**Done when:** toggling a flag shows the delivery lifecycle live in the dashboard
with no manual refresh; killing the gateway mid-stream recovers via reconnect; the
ADR is written.

## Phase C — tracing + cloud target (~1 week)

- OpenTelemetry SDK in all three processes (api, worker, realtime); accept W3C
  `traceparent`; map the existing `correlationId` chain onto trace/span ids (it
  already propagates API → DB row → worker logger → consumer header).
- Tempo (or Jaeger) service in compose + Grafana datasource: one delivery's full
  trace visible next to the existing metrics panels.
- AWS: ECR push job in CI, ECS Fargate services (api / worker / realtime), RDS
  Postgres + ElastiCache Redis (both are URL swaps — `db.ts` already branches SSL by
  URL pattern), secrets via SSM. A CI deploy job replaces the manual
  `scripts/deploy.sh` path for the cloud target.

**Done when:** a single webhook delivery traces end-to-end API → queue → worker →
consumer in Grafana; `main` deploys to a reachable AWS URL from CI.

## Phase D — auth hardening (the former "Phase 5" scope, ~3 days)

- Scoped API keys (server/client/service) with hashed storage; rotation.
- JWT + RBAC (viewer/editor/admin) for dashboard and admin endpoints; closes
  `TODO(auth)` in `routes/admin.ts`.
- Webhook URL validation: block private-IP/SSRF targets (current check is
  `^https?://` only).
- Webhook secret encryption at rest (KMS-backed once on AWS) — closes SELF-REVIEW
  blocker #2.

**Done when:** admin endpoints require a role, not just the shared key; an SSRF test
exists; secrets are no longer plaintext.

## Later / optional

- **Incident assistant** — LLM tool-calling over the Prometheus + audit-log APIs
  ("why did queue depth spike at 14:30?"); production-flavoured, built on existing
  metrics rather than a generic chatbot.
- Load-test rerun at 500 VU with ≥2 workers (VISION.md's horizontal-scaling risk).
- Typed flag values, payload templates — unchanged SCOPE exclusions; their revisit
  triggers have not fired.

## Explicit non-goals of this revision

Kafka (pg-boss + Redis pub/sub cover this project's throughput; ADR-004 already
documents the >1000 msg/s migration trigger) · multi-tenancy · Kubernetes ·
geospatial features (different project) · rewriting the Fastify API in NestJS.

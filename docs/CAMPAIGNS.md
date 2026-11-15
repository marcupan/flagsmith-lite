# Campaigns Guide

> How to schedule flag enable/disable actions so no one is paging themselves at
> midnight to flip a switch. Covers the campaigns API, the worker that executes
> them, the n8n workflows for gradual rollouts, and the Airtable integration
> pattern for non-engineering teams.

This service treats campaigns as **declarative, database-owned schedules**. You
tell the API "enable flag X at time A, disable it at time B", and a worker tick
flips the flag exactly once at each boundary. The state machine and audit log
sit at the center; n8n and Airtable are just triggers that call the same HTTP
API a human would.

---

## Mental model

```
flag       — the switch in product code
campaign   — a time-boxed schedule that flips a flag at known instants
worker     — a process that polls due campaigns and applies them
audit      — one row per transition, with before/after and actor
webhook    — a fire-and-forget notification fired after every transition
```

A campaign is attached to exactly one flag. The lifecycle is:

```
       ┌──────────────┐
       │  scheduled   │  (row inserted, worker hasn't reached enableAt yet)
       └──┬────────┬──┘
          │        │
 enable   │        │ (disableAt is null — enable-only campaign)
          ▼        ▼
    ┌────────┐   ┌───────────┐
    │ active │──▶│ completed │  (enable applied; waiting for disableAt
    └───┬────┘   └───────────┘   — or finished immediately if no window)
        │
 disable│
        ▼
    ┌───────────┐
    │ completed │
    └───────────┘

cancelled — terminal side-branch from scheduled or active
           (does NOT touch the flag; see "Cancelling a campaign" below)
```

`completed` and `cancelled` are **terminal**. The state machine is enforced by
`canTransitionCampaign` in `apps/api/src/campaigns.ts`; re-processing a terminal
row is a no-op.

### Why the lifecycle looks like this

- **`scheduled → completed` directly for enable-only campaigns.** If you set
  `enableAt` without `disableAt`, the campaign flips the flag once and is done.
  It never passes through `active` because there is no "waiting for auto-disable"
  state. This keeps the meaning of `active` precise: "flag is on **and** the
  worker still has work to do".
- **`cancelled` doesn't touch the flag.** Cancelling an `active` campaign removes
  the scheduled auto-disable but leaves the flag in whatever state it's in.
  Operators who _also_ want the flag off call `PUT /flags/:key { enabled: false }`
  explicitly. This keeps cancellation semantics clean in the audit log.
- **Idempotency is structural, not defensive.** The worker filters on
  `status IN ('scheduled', 'active')` and on `enableAt <= now`/`disableAt <= now`.
  After a successful transition, the row no longer matches, so re-running
  `processDueCampaigns` a second time naturally processes zero rows.

---

## Creating a campaign via API

`POST /api/v1/campaigns` requires an API key.

```bash
curl -sS -X POST http://localhost:3000/api/v1/campaigns \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -d '{
    "flagKey": "black-friday",
    "name": "Black Friday sale",
    "enableAt": "2026-11-27T00:00:00.000Z",
    "disableAt": "2026-11-30T23:59:00.000Z",
    "targetRolloutPercentage": 100,
    "notes": "Owned by growth. Slack: #launch-room"
  }'
```

Response (201 Created):

```json
{
  "id": 42,
  "flagKey": "black-friday",
  "name": "Black Friday sale",
  "status": "scheduled",
  "enableAt": "2026-11-27T00:00:00.000Z",
  "disableAt": "2026-11-30T23:59:00.000Z",
  "targetRolloutPercentage": 100,
  "executedEnableAt": null,
  "executedDisableAt": null,
  "lastError": null,
  "notes": "Owned by growth. Slack: #launch-room",
  "createdAt": "2026-04-10T12:34:56.000Z",
  "updatedAt": "2026-04-10T12:34:56.000Z"
}
```

### Field reference

| Field                     | Required | Notes                                                                                                                                   |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `flagKey`                 | yes      | Must reference an existing flag. 404 `FLAG_NOT_FOUND` if missing.                                                                       |
| `name`                    | yes      | Human-readable label for the audit log. 1–200 chars.                                                                                    |
| `enableAt`                | yes      | ISO 8601 timestamp. The flag is enabled at or after this instant.                                                                       |
| `disableAt`               | no       | ISO 8601 timestamp **strictly after** `enableAt`. Omit for an enable-only campaign. 400 `CAMPAIGN_INVALID_SCHEDULE` if equal or before. |
| `targetRolloutPercentage` | no       | 0–100. If set, the worker writes this to the flag when enabling. If omitted, the flag's existing rollout is preserved.                  |
| `notes`                   | no       | Free-form text, ≤ 4000 chars. Stored verbatim, shown in the UI.                                                                         |

### Listing and filtering

```bash
# All campaigns, newest first
curl -sS http://localhost:3000/api/v1/campaigns -H "X-Api-Key: $API_KEY" | jq

# Only scheduled campaigns for one flag
curl -sS "http://localhost:3000/api/v1/campaigns?status=scheduled&flagKey=black-friday" \
  -H "X-Api-Key: $API_KEY" | jq
```

Supported query params: `status` (one of `scheduled | active | completed | cancelled`)
and `flagKey` (exact match). Both are optional and AND-combined.

### Cancelling a campaign

```bash
curl -sS -X DELETE http://localhost:3000/api/v1/campaigns/42 \
  -H "X-Api-Key: $API_KEY"
```

- `scheduled` → `cancelled`: the worker will never touch the flag.
- `active` → `cancelled`: removes the scheduled auto-disable. The flag stays on.
- `completed` or already `cancelled`: 409 `CAMPAIGN_INVALID_STATE`.

Cancelling always records an audit event and enqueues a `campaign.cancelled`
webhook. It does **not** enqueue a flag change.

### Error codes

| HTTP | Code                        | When                                                                                   |
| ---- | --------------------------- | -------------------------------------------------------------------------------------- |
| 400  | `CAMPAIGN_INVALID_SCHEDULE` | `enableAt` invalid, or `disableAt` ≤ `enableAt`.                                       |
| 404  | `FLAG_NOT_FOUND`            | Referenced flag doesn't exist.                                                         |
| 404  | `CAMPAIGN_NOT_FOUND`        | `GET /:id` or `DELETE /:id` with an unknown id.                                        |
| 409  | `CAMPAIGN_INVALID_STATE`    | Attempted transition rejected by the state machine (e.g. cancel a completed campaign). |

---

## How the worker executes campaigns

`apps/api/src/worker.ts` runs as a separate process (same codebase, different
entry point). Each tick polls two kinds of work independently:

1. Pending webhook deliveries (Phase 2 infrastructure).
2. Due campaigns — via `processDueCampaigns(db, cache, log)` in `campaign-service.ts`.

The two are wrapped in separate try/catch blocks so that a failure in one
cannot block the other. This matters when a webhook consumer goes down: campaigns
still execute on time.

### One tick of the campaign loop

```ts
// Pseudocode — see apps/api/src/campaign-service.ts for the real code.
const now = new Date();
const rows = await db
  .select()
  .from(campaigns)
  .where(
    and(
      inArray(status, ["scheduled", "active"]),
      or(and(status == "scheduled", enableAt <= now), and(status == "active", disableAt <= now)),
    ),
  );

for (const campaign of rows) {
  const action = isCampaignDue(campaign, now); // "enable" | "disable" | null
  if (action === "enable") await executeEnable(db, cache, campaign, log);
  if (action === "disable") await executeDisable(db, cache, campaign, log);
}
```

Each `executeEnable` / `executeDisable` call is a linear, non-transactional
sequence:

1. **Flip the flag.** Write `enabled` (and `rolloutPercentage` if `targetRolloutPercentage`
   was set on the campaign).
2. **Transition the campaign.** `scheduled → active` if `disableAt` is set, else
   `scheduled → completed`. For disable: `active → completed`.
3. **Invalidate cache.** Drop per-environment cache entries for the flag.
4. **Audit.** One row in `audit_events` with `actor: "system:campaign-worker"`,
   before/after diff of the flag state, and `metadata.transition: "enable"` or
   `"disable"`.
5. **Webhook.** Fire-and-forget `campaign.activated`, `campaign.completed`, or
   `campaign.cancelled`, reusing the Phase 2 delivery pipeline.

Failures in any step are caught per-campaign, logged, and recorded in the
campaign's `lastError` column. The tick keeps going to the next row — one
failing campaign can't stall the queue.

### Cache, lateness, and drift

- **Polling cadence** is controlled by `WORKER_POLL_INTERVAL_MS` (default 2000ms).
  That sets the worst-case "late execution" drift: a campaign with `enableAt = T`
  fires at some instant in `[T, T + POLL_INTERVAL_MS]`.
- **Clock skew** between the API server, worker, and database uses the database's
  `now()` indirectly: the worker compares against `new Date()` on its own host.
  If you care about sub-second precision on campaign boundaries, this is the
  place to move the comparison into Postgres.
- **Cache invalidation** is important because evaluate routes read through the
  per-environment cache. Without it, a freshly-enabled flag would appear disabled
  to clients for up to the TTL (30s).

### Idempotency in three places

The system survives re-runs at three distinct levels, and it's useful to see
them stacked:

1. **DB query.** Terminal rows don't match `status IN ('scheduled', 'active')`.
   A second tick finds zero rows.
2. **State machine.** Even if a race re-selected a row, `canTransitionCampaign`
   would reject the second attempt.
3. **Webhook delivery pipeline.** Has its own dedup (Phase 2) — duplicate webhook
   fires are absorbed at the consumer.

This is Phase 4.6's hidden teaching point: "exactly-once" is unreachable in
distributed systems; **"at-least-once + idempotent consumers"** is the pattern
you actually ship. Every layer here is at-least-once plus an idempotency check.

---

## Audit log

Every campaign write produces exactly one `audit_events` row:

| Action    | Actor                    | When                                    |
| --------- | ------------------------ | --------------------------------------- |
| `created` | `hashActor(apiKey)`      | `POST /api/v1/campaigns`                |
| `updated` | `hashActor(apiKey)`      | `DELETE /api/v1/campaigns/:id` (cancel) |
| `updated` | `system:campaign-worker` | Worker enable/disable transition        |

Querying the history of one campaign:

```sql
SELECT action, actor, metadata, changes, created_at
FROM audit_events
WHERE entity_type = 'campaign' AND entity_key = '42'
ORDER BY created_at;
```

`metadata.transition` on worker rows is one of `"enable" | "disable"`, and on
cancel rows is `"cancel"`. This is the field to filter on if you want a per-flag
"campaign activity" timeline without conflating it with human-driven flag
toggles.

---

## Webhooks

Campaigns reuse the Phase 2 webhook infrastructure — no new pipeline. Subscribe
to any of these event types to receive fire-and-forget notifications:

| Event                | Fired when                                                                          |
| -------------------- | ----------------------------------------------------------------------------------- |
| `campaign.activated` | Worker completed `scheduled → active` (flag is now on, waiting for auto-disable).   |
| `campaign.completed` | Worker completed the final transition to `completed` (enable-only or auto-disable). |
| `campaign.cancelled` | Operator cancelled via `DELETE /:id`.                                               |

Subscribing is the same `POST /api/v1/webhooks` call as for flag events, with
these new types in the `eventTypes` array. See `docs/API.md` for the full
webhook subscription schema.

### Example: a Slack consumer

```json
{
  "url": "https://hooks.slack.com/services/...",
  "eventTypes": ["campaign.activated", "campaign.completed", "campaign.cancelled"],
  "headers": { "Content-Type": "application/json" }
}
```

A tiny n8n workflow sitting between this webhook and Slack lets non-engineers
customise message formatting without redeploying the API.

---

## Gradual rollout via n8n

Not every rollout is a two-point enable/disable. For ramp-ups like
`0% → 25% → 50% → 75% → 100%`, the cleanest pattern is:

- Enable the flag once via a campaign (or directly) at 0% rollout.
- Use an n8n cron workflow to bump `rolloutPercentage` on a schedule.

`workflows/gradual-rollout.json` is a ready-to-import example. Its structure:

```
Cron (every 2h)
  → GET /api/v1/flags/{FLAG_KEY}
  → IF rolloutPercentage < 100
      → Compute next = min(100, current + ROLLOUT_STEP)
      → PUT /api/v1/flags/{FLAG_KEY} { rolloutPercentage: next }
      → Notify Slack ("now at N%")
  → ELSE notify Slack ("rollout complete")
```

Required environment variables on the n8n HTTP nodes:

- `FLAG_KEY` — the flag to ramp.
- `API_KEY` — an API key with write access.
- `ROLLOUT_STEP` — integer percentage per bump (default 25).
- `SLACK_WEBHOOK_URL` — for progress notifications.

This intentionally lives outside the API service. The alternative would be
"gradual rollout campaigns" as a first-class type, but that pulls a lot of
scheduling-engine complexity back into the database. n8n is already a
scheduling engine; let it do its job.

---

## Timed campaigns via n8n + webhook (legacy pattern)

`workflows/flag-campaign.json` predates the campaigns API and shows the
**pre-Phase-4.6 pattern**: an n8n workflow with a manual webhook trigger that
flipped the flag, used `Wait` nodes to time the window, then flipped it back.

That pattern still works but has two drawbacks:

- **Timing lives in n8n.** If n8n is down when a Wait timer fires, the disable
  is missed and the flag stays on.
- **There's no audit-log correlation.** The flag change is recorded as a plain
  `updated` event, not a campaign transition.

The campaigns API fixes both: timing lives in the database, and every transition
writes a `metadata.transition` field on the audit entry. **Prefer the campaigns
API for anything with a disable boundary.** Keep the legacy n8n pattern around
only for ad-hoc, short-lived trials where the operator wants a visual timeline
in n8n.

---

## Marketing self-service via Airtable

For marketing / growth teams, the flow we recommend is:

```
Airtable "Campaigns" table
  → row status changes to "Schedule"
  → Airtable automation → webhook to n8n
  → n8n → POST /api/v1/campaigns
  → n8n → PATCH Airtable row (Status=Scheduled, CampaignId=<id>)
  → Slack notification
```

`workflows/marketing-campaign.json` is the companion n8n workflow. Structure:

```
Webhook (from Airtable)
  → IF required fields present
      → POST /api/v1/campaigns
      → Slack notify
      → PATCH Airtable row with CampaignId + Status
  → ELSE Slack warning "invalid input"
```

### Airtable base structure

**Table: Campaigns**

| Column           | Type      | Notes                                                  |
| ---------------- | --------- | ------------------------------------------------------ |
| Name             | Text      | Human label, copied to the campaign `name` field.      |
| Flag Key         | Text      | Must match an existing flag in flagsmith-lite.         |
| Start At         | DateTime  | Maps to `enableAt`. Airtable stores ISO 8601 directly. |
| End At           | DateTime  | Maps to `disableAt`. Optional (enable-only if blank).  |
| Target Rollout % | Number    | 0–100. Optional.                                       |
| Status           | Select    | Draft / Schedule / Scheduled / Completed / Cancelled.  |
| Campaign Id      | Number    | Written by n8n after `POST /campaigns` returns.        |
| Owner            | Person    | For accountability; not synced to the API.             |
| Notes            | Long text | Free-form; copied into the campaign's `notes` field.   |

### Airtable automation

Trigger: "When record matches conditions → Status = Schedule".

Action: "Run script" (or "Send webhook") with payload:

```json
{
  "flagKey": "{{Flag Key}}",
  "name": "{{Name}}",
  "startAt": "{{Start At}}",
  "endAt": "{{End At}}",
  "targetRolloutPercentage": {{Target Rollout %}},
  "notes": "{{Notes}}",
  "recordId": "{{RECORD_ID()}}"
}
```

n8n's `marketing-campaign.json` expects exactly this shape.

### Why Airtable and not a CMS inside flagsmith-lite

- **Built-in grid UI + permissioning.** Marketing already lives in Airtable.
- **Non-engineers don't need deploy access.** They edit a row.
- **Kept out of the hot path.** The API doesn't know Airtable exists; it only
  sees webhook-triggered campaigns. If Airtable is down, scheduled campaigns
  still execute; only new drafts are blocked.

---

## Typical patterns

### 1. Launch-date + sunset campaign

One row, both boundaries set. Worker flips the flag at `enableAt` and flips it
back at `disableAt`.

```json
{
  "flagKey": "summer-promo",
  "name": "Summer promo 2026",
  "enableAt": "2026-06-01T00:00:00Z",
  "disableAt": "2026-09-01T00:00:00Z",
  "targetRolloutPercentage": 100
}
```

### 2. Enable-only "go live"

No `disableAt`. Worker transitions `scheduled → completed` directly on the enable
instant.

```json
{
  "flagKey": "new-checkout",
  "name": "New checkout — GA",
  "enableAt": "2026-05-15T14:00:00Z",
  "targetRolloutPercentage": 100
}
```

### 3. Kill-switch via cancel

Something's wrong during the campaign window and you need the flag off _now_.
Two steps:

```bash
# 1. Kill the flag — immediate, doesn't wait for the worker
curl -X PUT localhost:3000/api/v1/flags/summer-promo \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{ "enabled": false }'

# 2. Cancel the campaign so the auto-disable doesn't re-disable an already-off flag
curl -X DELETE localhost:3000/api/v1/campaigns/42 -H "X-Api-Key: $API_KEY"
```

Order matters: kill the flag first, cancel the campaign second. If you cancel
first and the flag is still on, you've removed the scheduled auto-disable
without actually disabling anything.

### 4. Gradual rollout via n8n, not via campaigns

Don't try to encode `0% → 25% → 100%` as multiple campaigns. Use the
`gradual-rollout.json` workflow instead — it was built precisely for this.
Multi-step rollouts are a first-class concern of n8n, not the campaign state
machine.

---

## Verification checklist

```bash
# 1. Create a flag (campaigns need an existing flag)
curl -X POST localhost:3000/api/v1/flags \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"key":"promo-banner","name":"Promo","enabled":false,"rolloutPercentage":0}'

# 2. Schedule a campaign 30 seconds in the future
ENABLE_AT=$(date -u -v+30S +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -d "+30 seconds" +"%Y-%m-%dT%H:%M:%SZ")
DISABLE_AT=$(date -u -v+90S +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -d "+90 seconds" +"%Y-%m-%dT%H:%M:%SZ")

curl -X POST localhost:3000/api/v1/campaigns \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d "{\"flagKey\":\"promo-banner\",\"name\":\"Smoke\",\"enableAt\":\"$ENABLE_AT\",\"disableAt\":\"$DISABLE_AT\",\"targetRolloutPercentage\":100}"

# 3. Wait 30s, check flag is on
sleep 35
curl -s localhost:3000/api/v1/flags/promo-banner -H "X-Api-Key: $API_KEY" | jq '.enabled, .rolloutPercentage'
# → true, 100

# 4. Wait another 60s, check it's off
sleep 65
curl -s localhost:3000/api/v1/flags/promo-banner -H "X-Api-Key: $API_KEY" | jq '.enabled'
# → false

# 5. Check the campaign is completed
curl -s localhost:3000/api/v1/campaigns -H "X-Api-Key: $API_KEY" | jq '.[0] | {status, executedEnableAt, executedDisableAt}'
# → { "status": "completed", "executedEnableAt": "...", "executedDisableAt": "..." }
```

If any step fails, check the worker log (`docker compose logs worker -f`) and
the `campaigns.last_error` column — the worker writes the reason there on every
failure.

---

## See also

- `apps/api/src/campaigns.ts` — pure state-machine helpers, trivial to unit-test.
- `apps/api/src/campaign-service.ts` — worker-side execution (DB, cache, audit, webhook).
- `apps/api/src/routes/campaigns.ts` — CRUD endpoints.
- `apps/api/src/__tests__/campaigns.test.ts` — integration coverage for the full lifecycle.
- `docs/API.md` — full REST reference including the campaigns endpoints.
- `docs/EXPERIMENTATION.md` — for A/B tests on top of flags (a different abstraction).

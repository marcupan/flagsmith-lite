# API Reference

Base URL: `http://localhost:3000`

## Authentication

Protected endpoints require `X-Api-Key` header:

```
X-Api-Key: your-api-key
```

Missing or invalid key returns `401 UNAUTHORIZED`.

## Rate Limiting

| Scope                       | Limit        | Window   |
| --------------------------- | ------------ | -------- |
| Global (all endpoints)      | 100 requests | 1 minute |
| `GET /api/v1/evaluate/:key` | 60 requests  | 1 minute |

Exceeded limits return `429` with `RATE_LIMIT_EXCEEDED` code and `Retry-After` header.

---

## Endpoints

### Health Check

```
GET /health
```

Public. Not versioned — infrastructure endpoint.

```bash
curl -s http://localhost:3000/health | jq .
```

```json
{
  "status": "ok",
  "version": "1.0.0",
  "timestamp": "2026-03-21T12:00:00.000Z",
  "checks": { "database": "ok", "cache": "ok" }
}
```

Probes Postgres (`select 1`) and, when `REDIS_URL` is set, Redis (`PING`), each with a
2 s timeout. Any configured dependency down → **503** with `"status": "unavailable"` and
the failing check marked `"down"`. An unconfigured cache reports `"skipped"`.

---

### List Flags

```
GET /api/v1/flags
```

Auth: required. Returns all flags sorted by creation time (newest first).

```bash
curl -s http://localhost:3000/api/v1/flags \
  -H "X-Api-Key: $API_KEY" | jq .
```

```json
[
  {
    "id": 1,
    "key": "dark-mode",
    "name": "Dark Mode",
    "enabled": true,
    "description": null,
    "createdAt": "2026-03-21T12:00:00.000Z",
    "updatedAt": "2026-03-21T12:00:00.000Z"
  }
]
```

---

### Create Flag

```
POST /api/v1/flags
```

Auth: required.

| Field         | Type    | Required | Constraints                  |
| ------------- | ------- | -------- | ---------------------------- |
| `key`         | string  | Yes      | `^[a-z0-9_-]+$`, 1-128 chars |
| `name`        | string  | Yes      | 1-256 chars                  |
| `enabled`     | boolean | No       | Defaults to `false`          |
| `description` | string  | No       | Max 1024 chars               |

```bash
curl -s -X POST http://localhost:3000/api/v1/flags \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -d '{"key":"dark-mode","name":"Dark Mode"}' | jq .
```

Returns `201` with created flag. Returns `409 FLAG_KEY_EXISTS` if key is taken.

---

### Get Flag

```
GET /api/v1/flags/:key
```

Auth: required.

```bash
curl -s http://localhost:3000/api/v1/flags/dark-mode \
  -H "X-Api-Key: $API_KEY" | jq .
```

Returns `404 FLAG_NOT_FOUND` if key doesn't exist.

---

### Update Flag

```
PUT /api/v1/flags/:key
```

Auth: required. All fields optional. Invalidates cache on success.

| Field         | Type    | Constraints    |
| ------------- | ------- | -------------- |
| `name`        | string  | 1-256 chars    |
| `enabled`     | boolean | —              |
| `description` | string  | Max 1024 chars |

```bash
curl -s -X PUT http://localhost:3000/api/v1/flags/dark-mode \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: $API_KEY" \
  -d '{"enabled":true}' | jq .
```

Returns `404 FLAG_NOT_FOUND` if key doesn't exist.

---

### Delete Flag

```
DELETE /api/v1/flags/:key
```

Auth: required. Invalidates cache on success.

```bash
curl -s -X DELETE http://localhost:3000/api/v1/flags/dark-mode \
  -H "X-Api-Key: $API_KEY" | jq .
```

```json
{ "deleted": true }
```

Returns `404 FLAG_NOT_FOUND` if key doesn't exist.

---

### Evaluate Flag

```
GET /api/v1/evaluate/:key?userId=<id>&env=<environment>
```

Auth: **not required** (public endpoint for SDK consumers). Rate-limited to 60 req/min.

**Query parameters:**

| Param    | Required | Notes                                                                                       |
| -------- | -------- | ------------------------------------------------------------------------------------------- |
| `userId` | no       | Stable user identifier. Enables percentage targeting and experiment cohort assignment.      |
| `env`    | no       | `development` \| `staging` \| `production`. Applies per-environment override if one exists. |

**Cache behavior:** Redis cache with 30s TTL. Response `source` field indicates `"cache"` or `"database"`. Cache misses are populated automatically. If Redis is unavailable, falls back to database silently.

```bash
curl -s "http://localhost:3000/api/v1/evaluate/dark-mode?userId=alice&env=production" | jq .
```

```json
{
  "key": "dark-mode",
  "enabled": true,
  "reason": "rollout_match",
  "environment": "production",
  "valueSource": "override",
  "evaluatedAt": "2026-03-21T12:00:00.000Z",
  "source": "database"
}
```

- `reason` explains the decision: `flag_disabled`, `rollout_match`, `rollout_miss`, `no_user_id`, `rollout_full`, `experiment_variant`, `experiment_control`, `experiment_holdout`.
- `valueSource` is `"override"` when a per-environment override won, `"default"` otherwise.
- When a **running experiment** is attached to the flag and `userId` is provided, the response includes `"experiment": { "id": 1, "cohort": "variant" }` and the cohort decides `enabled`.

Returns `404 FLAG_NOT_FOUND` if key doesn't exist.

---

### Environment Overrides

Per-environment flag state (see [ADR-003](adr/003-environment-model.md), RFC-001). Override wins over the flag's default when `?env=` is evaluated.

| Endpoint                                   | Description                                |
| ------------------------------------------ | ------------------------------------------ |
| `GET /api/v1/flags/:key/overrides`         | List overrides for a flag                  |
| `PUT /api/v1/flags/:key/overrides/:env`    | Create or update an override (upsert)      |
| `DELETE /api/v1/flags/:key/overrides/:env` | Remove an override (falls back to default) |

Auth: required for all.

```bash
curl -s -X PUT http://localhost:3000/api/v1/flags/dark-mode/overrides/staging \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"enabled": true, "rolloutPercentage": 50}' | jq .
```

Errors: `404 FLAG_NOT_FOUND` (unknown flag), `400 INVALID_ENVIRONMENT` (env not in dev/staging/prod), `404 OVERRIDE_NOT_FOUND` (DELETE of non-existent override).

---

### Experiments

Time-boxed A/B tests layered over a flag (see [docs/EXPERIMENTATION.md](EXPERIMENTATION.md)). Lifecycle: `draft → running → concluded`. While running, cohort assignment (deterministic SHA-256 of `flagKey + userId`) overrides percentage rollout for evaluations with `userId`.

| Endpoint                                | Description                                        |
| --------------------------------------- | -------------------------------------------------- |
| `POST /api/v1/experiments`              | Create experiment (status `draft`)                 |
| `GET /api/v1/experiments`               | List experiments (`?status=`, `?flagKey=` filters) |
| `GET /api/v1/experiments/:id`           | Get single experiment                              |
| `PUT /api/v1/experiments/:id`           | Update experiment (draft only)                     |
| `POST /api/v1/experiments/:id/start`    | Transition `draft → running`                       |
| `POST /api/v1/experiments/:id/conclude` | Transition `running → concluded` with a decision   |
| `GET /api/v1/experiments/:id/results`   | Cohort evaluation counts + duration                |

Auth: required for all.

```bash
curl -s -X POST http://localhost:3000/api/v1/experiments \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{
    "flagKey": "checkout-redesign",
    "name": "Checkout v2 vs v1",
    "hypothesis": "New checkout lifts conversion by 3%",
    "primaryMetric": "checkout_completion_rate",
    "controlPercentage": 50,
    "variantPercentage": 50
  }' | jq '{id, status}'
```

Conclude requires `{"conclusion": "ship" | "rollback" | "inconclusive"}`.

Errors: `409 EXPERIMENT_INVALID_STATE` (illegal lifecycle transition), `409 EXPERIMENT_FLAG_CONFLICT` (flag already has a running experiment), `400 EXPERIMENT_INVALID_SPLIT` (control + variant > 100), `404 EXPERIMENT_NOT_FOUND`.

---

### Schedule Campaign

```
POST /api/v1/campaigns
```

Auth: required. Schedules an automatic flag enable/disable at wall-clock times. The worker (separate process) polls every 2 seconds and executes due campaigns.

**Request body:**

| Field                     | Required | Notes                                                                                 |
| ------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `flagKey`                 | yes      | Must reference an existing flag. `404 FLAG_NOT_FOUND` if missing.                     |
| `name`                    | yes      | Human-readable label (1–200 chars).                                                   |
| `enableAt`                | yes      | ISO 8601 timestamp. Flag is enabled at or after this instant.                         |
| `disableAt`               | no       | ISO 8601 timestamp, must be strictly after `enableAt`. Omit for enable-only campaign. |
| `targetRolloutPercentage` | no       | 0–100. Written to flag on enable. Omit to preserve flag's existing rollout.           |
| `notes`                   | no       | Free-form text, ≤ 4000 chars.                                                         |

```bash
curl -s -X POST http://localhost:3000/api/v1/campaigns \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{
    "flagKey": "black-friday",
    "name": "Black Friday sale",
    "enableAt": "2026-11-27T00:00:00.000Z",
    "disableAt": "2026-11-30T23:59:00.000Z",
    "targetRolloutPercentage": 100
  }' | jq .
```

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
  "notes": null,
  "createdAt": "2026-04-10T12:34:56.000Z",
  "updatedAt": "2026-04-10T12:34:56.000Z"
}
```

**State machine:** `scheduled → active → completed` (timed) or `scheduled → completed` (enable-only). Side-branch: `cancelled` from `scheduled` or `active`.

---

### List Campaigns

```
GET /api/v1/campaigns
```

Auth: required. Optional query params: `status` (`scheduled | active | completed | cancelled`) and `flagKey`. Both AND-combined.

```bash
curl -s "http://localhost:3000/api/v1/campaigns?status=scheduled&flagKey=black-friday" \
  -H "X-Api-Key: $API_KEY" | jq .
```

Returns array of campaign objects ordered newest-first.

---

### Get Campaign

```
GET /api/v1/campaigns/:id
```

Auth: required. Returns single campaign or `404 CAMPAIGN_NOT_FOUND`.

---

### Cancel Campaign

```
DELETE /api/v1/campaigns/:id
```

Auth: required. Cancels a `scheduled` or `active` campaign. **Does not touch the flag** — cancelling removes the auto-disable schedule only. To also disable the flag, call `PUT /flags/:key { "enabled": false }` separately.

```bash
curl -s -X DELETE http://localhost:3000/api/v1/campaigns/42 \
  -H "X-Api-Key: $API_KEY" | jq .
```

Returns `409 CAMPAIGN_INVALID_STATE` if campaign is already `completed` or `cancelled`.

---

### Webhooks

Consumers receive `POST` notifications when flags change. Payloads are signed with HMAC-SHA256 (`X-Webhook-Signature` header). Delivery is handled by the worker process with retry (5 attempts on the worker's poll interval; exponential backoff ships with Phase A), per-domain circuit breaker (an open circuit defers delivery without spending an attempt), and a dead-letter state.

**URL policy (SSRF guard):** only `http`/`https`, no credentials in the URL, and no
private or internal targets — loopback, RFC 1918, link-local (incl. `169.254.169.254`),
CGNAT, IPv6 local ranges, `localhost`, `*.internal`, `*.local` → `400 WEBHOOK_INVALID_URL`.
Local development opts out with `WEBHOOK_ALLOW_PRIVATE_URLS=true` (set in
`docker-compose.yml` for n8n). Hostnames that resolve to private IPs are not checked
yet (DNS rebinding — Phase D).

| Endpoint                                                  | Description                             |
| --------------------------------------------------------- | --------------------------------------- |
| `POST /api/v1/webhooks`                                   | Register consumer URL + events + secret |
| `GET /api/v1/webhooks`                                    | List subscriptions                      |
| `DELETE /api/v1/webhooks/:id`                             | Remove subscription                     |
| `GET /api/v1/webhooks/:id/deliveries`                     | Delivery history for a subscription     |
| `GET /api/v1/webhooks/deliveries/:deliveryId/transitions` | State transition audit for one delivery |

Auth: required for all.

Event types: `flag.toggled`, `flag.created`, `flag.deleted`, `campaign.activated`, `campaign.completed`, `campaign.cancelled`.

```bash
curl -s -X POST http://localhost:3000/api/v1/webhooks \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com/hooks/flags",
    "events": ["flag.toggled"],
    "secret": "my-secret-at-least-16-chars"
  }' | jq .
```

Errors: `400 WEBHOOK_INVALID_URL`, `400 WEBHOOK_INVALID_EVENTS`, `404 WEBHOOK_NOT_FOUND`.

---

### Admin

Operational endpoints for delivery management and the audit log.

| Endpoint                                       | Description                                          |
| ---------------------------------------------- | ---------------------------------------------------- |
| `GET /api/v1/admin/delivery-stats`             | Aggregate delivery counts by state                   |
| `GET /api/v1/admin/deliveries/:id`             | Single delivery detail                               |
| `GET /api/v1/admin/deliveries/:id/transitions` | State transition history for a delivery              |
| `POST /api/v1/admin/deliveries/:id/replay`     | Re-enqueue a `failed`/`dead` delivery                |
| `GET /api/v1/admin/audit`                      | Audit log (`?entityType=`, `?entityKey=`, `?limit=`) |

Auth: required for all.

```bash
# Who changed what: full audit trail for campaigns
curl -s "http://localhost:3000/api/v1/admin/audit?entityType=campaign" \
  -H "X-Api-Key: $API_KEY" | jq '.[] | {action, actor, entityKey, createdAt}'
```

Audit entries are immutable. `entityType` is one of `flag`, `override`, `subscription`, `experiment`, `campaign`. `actor` is either a hashed API key prefix (`hash:a1b2c3d4`) or a system identity (`system:campaign-worker`).

---

## Error Responses

All errors follow the same shape:

```json
{
  "code": "FLAG_NOT_FOUND",
  "message": "Flag \"dark-mode\" not found",
  "requestId": "550e8400-e29b-41d4-a716-446655440000"
}
```

| Code                        | Status | When                                                               |
| --------------------------- | ------ | ------------------------------------------------------------------ |
| `FLAG_NOT_FOUND`            | 404    | GET/PUT/DELETE with unknown flag key                               |
| `FLAG_KEY_EXISTS`           | 409    | POST flag with duplicate key                                       |
| `INVALID_ENVIRONMENT`       | 400    | `:env` not one of `development`/`staging`/`production`             |
| `OVERRIDE_NOT_FOUND`        | 404    | DELETE override that doesn't exist for that environment            |
| `WEBHOOK_NOT_FOUND`         | 404    | GET/DELETE webhook subscription with unknown id                    |
| `WEBHOOK_INVALID_URL`       | 400    | Webhook URL malformed or disallowed scheme                         |
| `WEBHOOK_INVALID_EVENTS`    | 400    | Unknown event type in `events` array                               |
| `EXPERIMENT_NOT_FOUND`      | 404    | Experiment id doesn't exist                                        |
| `EXPERIMENT_INVALID_STATE`  | 409    | Lifecycle transition rejected (e.g. conclude a draft)              |
| `EXPERIMENT_FLAG_CONFLICT`  | 409    | Flag already has another running experiment                        |
| `EXPERIMENT_INVALID_SPLIT`  | 400    | `controlPercentage + variantPercentage` outside 0–100              |
| `CAMPAIGN_NOT_FOUND`        | 404    | GET/DELETE campaign with unknown id                                |
| `CAMPAIGN_INVALID_SCHEDULE` | 400    | `enableAt` invalid, or `disableAt` ≤ `enableAt`                    |
| `CAMPAIGN_INVALID_STATE`    | 409    | Transition rejected by state machine (e.g. cancel a completed one) |
| `VALIDATION_ERROR`          | 400    | Invalid request body (schema violation)                            |
| `UNAUTHORIZED`              | 401    | Missing or invalid `X-Api-Key` header                              |
| `RATE_LIMIT_EXCEEDED`       | 429    | Too many requests                                                  |
| `INTERNAL_ERROR`            | 500    | Unhandled server error                                             |
| `SERVICE_UNAVAILABLE`       | 503    | Database unavailable                                               |

Every response includes `x-request-id` header for tracing. Pass your own via `X-Request-Id` request header (UUID or alphanumeric slug, max 64 chars).

---

## Type Definitions

All request/response types are defined in [`packages/shared/index.ts`](../packages/shared/index.ts) and shared between API, web UI, and SDK consumers.

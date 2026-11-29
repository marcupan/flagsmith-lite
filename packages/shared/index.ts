// ── Re-exports from submodules ──────────────────────────────────────────
export { type Brand, FlagKey, type FlagKey as FlagKeyType, Timestamp } from "./branded.js";
export type { Timestamp as TimestampType } from "./branded.js";
export { exhaustive } from "./exhaustive.js";
export { canTransition, transition, isTerminal, nextStates } from "./state-machine.js";

// ── Constants ───────────────────────────────────────────────────────────

/** Current API version, returned by `/health` endpoint. */
export const API_VERSION = "1.0.0";

// ── Environments ───────────────────────────────────────────────────────

/** Predefined environments — hardcoded union, no dynamic table. See ADR-003. */
export const ENVIRONMENTS = ["development", "staging", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** Runtime check: is a string a valid environment key? */
export function isEnvironment(value: string): value is Environment {
  return (ENVIRONMENTS as readonly string[]).includes(value);
}

// ── Branded type re-imports (used in interfaces below) ──────────────────
import type { FlagKey, Timestamp } from "./branded.js";

// ── Health ──────────────────────────────────────────────────────────────

/** Response shape for `GET /health`. */
/** Result of probing one dependency. `skipped` = not configured (e.g. no REDIS_URL). */
export type DependencyStatus = "ok" | "down" | "skipped";

export interface HealthResponse {
  /** `unavailable` (HTTP 503) when any configured dependency is down */
  status: "ok" | "unavailable";
  /** Semantic version from `API_VERSION` constant */
  version: string;
  /** ISO 8601 timestamp of response generation */
  timestamp: Timestamp;
  checks: {
    database: DependencyStatus;
    cache: DependencyStatus;
  };
}

// ── Flags ───────────────────────────────────────────────────────────────

/**
 * Feature flag as returned by the API.
 * All timestamps are branded ISO 8601 strings.
 */
export interface Flag {
  /** Auto-increment primary key */
  id: number;
  /** Unique flag identifier: lowercase alphanumeric, hyphens, underscores. 1-128 chars. */
  key: FlagKey;
  /** Human-readable name, 1-256 chars */
  name: string;
  /** Whether the flag is active */
  enabled: boolean;
  /** Optional description, max 1024 chars */
  description: string | null;
  /** Percentage of users who see this flag when enabled (0-100). Default 100 = all users. */
  rolloutPercentage: number;
  /** ISO 8601 timestamp */
  createdAt: Timestamp;
  /** ISO 8601 timestamp */
  updatedAt: Timestamp;
}

/** Request body for `POST /api/v1/flags`. */
export interface CreateFlagBody {
  /** Unique flag key: `^[a-z0-9_-]+$`, 1-128 chars */
  key: string;
  /** Human-readable name, 1-256 chars */
  name: string;
  /** Initial state, defaults to `false` */
  enabled?: boolean;
  /** Optional description, max 1024 chars */
  description?: string;
  /** Percentage of users who see this flag (0-100). Defaults to 100. */
  rolloutPercentage?: number;
}

/** Request body for `PUT /api/v1/flags/:key`. All fields optional. */
export interface UpdateFlagBody {
  /** Updated name, 1-256 chars */
  name?: string;
  /** Toggle flag state */
  enabled?: boolean;
  /** Updated description, max 1024 chars */
  description?: string;
  /** Percentage of users who see this flag (0-100). */
  rolloutPercentage?: number;
}

// ── Evaluate ────────────────────────────────────────────────────────────

/** Reason codes explaining why evaluate returned a given result. */
export type EvaluateReason =
  | "flag_disabled"
  | "rollout_match"
  | "rollout_miss"
  | "no_user_id"
  | "rollout_full"
  | "experiment_variant"
  | "experiment_control"
  | "experiment_holdout";

/** Whether the evaluate result came from a per-environment override or the flag default. */
export type EvaluateValueSource = "override" | "default";

/** Response shape for `GET /api/v1/evaluate/:key`. */
export interface EvaluateResponse {
  /** Flag key that was evaluated */
  key: FlagKey;
  /** Resolved flag state */
  enabled: boolean;
  /** Why the flag resolved to this state */
  reason: EvaluateReason;
  /** Which environment was evaluated (present when ?env= is provided) */
  environment?: Environment;
  /** Whether the value came from a per-env override or the flag default */
  valueSource: EvaluateValueSource;
  /** ISO 8601 timestamp of evaluation */
  evaluatedAt: Timestamp;
  /** Where the value was resolved from — `"cache"` (Redis, 30s TTL) or `"database"` */
  source: "cache" | "database";
  /** Cohort assignment when a running experiment is attached to this flag */
  experiment?: {
    id: number;
    cohort: ExperimentCohort;
  };
}

// ── Flag Overrides ─────────────────────────────────────────────────────

/** Per-environment override as returned by the API. */
export interface FlagOverride {
  environment: Environment;
  enabled: boolean;
  rolloutPercentage: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Request body for `PUT /api/v1/flags/:key/overrides/:env`. */
export interface SetOverrideBody {
  enabled: boolean;
  rolloutPercentage?: number;
}

// ── Audit ──────────────────────────────────────────────────────────────

/** Entity types tracked by the audit log. */
export type AuditEntityType = "flag" | "override" | "subscription" | "experiment" | "campaign";

/** Actions tracked by the audit log. */
export type AuditAction = "created" | "updated" | "deleted";

/** A single field change: before and after values. */
export interface FieldChange {
  from: unknown;
  to: unknown;
}

/** Audit event as returned by the query API. */
export interface AuditEvent {
  id: number;
  entityType: AuditEntityType;
  entityKey: string;
  action: AuditAction;
  /** SHA-256 prefix (8 chars) of the API key */
  actor: string;
  changes: Record<string, FieldChange>;
  metadata: Record<string, unknown>;
  createdAt: Timestamp;
}

// ── Experiments ────────────────────────────────────────────────────────

/** Experiment lifecycle state. */
export type ExperimentStatus = "draft" | "running" | "concluded";

/** Cohort a user was assigned to when a running experiment is active. */
export type ExperimentCohort = "control" | "variant" | "holdout";

/** Decision recorded when concluding an experiment. */
export type ExperimentConclusion = "ship" | "rollback" | "inconclusive";

/** Experiment as returned by the API. */
export interface Experiment {
  id: number;
  flagKey: FlagKey;
  name: string;
  hypothesis: string;
  status: ExperimentStatus;
  /** Percentage of users assigned to the control cohort (0-100) */
  controlPercentage: number;
  /** Percentage of users assigned to the variant cohort (0-100) */
  variantPercentage: number;
  primaryMetric: string;
  /** ISO 8601; set when status transitions to running */
  startDate: Timestamp | null;
  /** ISO 8601; set when status transitions to concluded */
  endDate: Timestamp | null;
  conclusion: ExperimentConclusion | null;
  notes: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Request body for `POST /api/v1/experiments`. */
export interface CreateExperimentBody {
  flagKey: string;
  name: string;
  hypothesis: string;
  primaryMetric: string;
  controlPercentage?: number;
  variantPercentage?: number;
  notes?: string;
}

/** Request body for `PUT /api/v1/experiments/:id` (draft only). */
export interface UpdateExperimentBody {
  name?: string;
  hypothesis?: string;
  primaryMetric?: string;
  controlPercentage?: number;
  variantPercentage?: number;
  notes?: string;
}

/** Request body for `POST /api/v1/experiments/:id/conclude`. */
export interface ConcludeExperimentBody {
  conclusion: ExperimentConclusion;
  notes?: string;
}

/** Aggregated cohort data returned by `GET /api/v1/experiments/:id/results`. */
export interface ExperimentCohortResults {
  /** Total evaluations that landed in this cohort (from Prometheus) */
  evaluations: number;
}

/** Response shape for `GET /api/v1/experiments/:id/results`. */
export interface ExperimentResultsResponse {
  experimentId: number;
  flagKey: FlagKey;
  status: ExperimentStatus;
  control: ExperimentCohortResults;
  variant: ExperimentCohortResults;
  holdout: ExperimentCohortResults;
  /** Running duration in hours; null when the experiment hasn't started yet */
  durationHours: number | null;
}

// ── Campaigns ──────────────────────────────────────────────────────────

/**
 * Campaign lifecycle state.
 *
 * - `scheduled`: waiting for `enableAt`
 * - `active`: enable action executed, waiting for `disableAt`
 *             (only when `disableAt` is set)
 * - `completed`: terminal — both enable and disable (if any) executed
 * - `cancelled`: terminal — manually cancelled via DELETE
 */
export type CampaignStatus = "scheduled" | "active" | "completed" | "cancelled";

/** Campaign as returned by the API. */
export interface Campaign {
  id: number;
  flagKey: FlagKey;
  name: string;
  status: CampaignStatus;
  /** ISO 8601; when the worker should enable the flag */
  enableAt: Timestamp | null;
  /** ISO 8601; when the worker should disable the flag (null = no auto-disable) */
  disableAt: Timestamp | null;
  /** Rollout percentage to set when the flag is enabled (null = leave unchanged) */
  targetRolloutPercentage: number | null;
  /** ISO 8601; set when the worker actually flipped the flag on */
  executedEnableAt: Timestamp | null;
  /** ISO 8601; set when the worker actually flipped the flag off */
  executedDisableAt: Timestamp | null;
  /** Last error message, populated only if the worker encountered a failure */
  lastError: string | null;
  notes: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Request body for `POST /api/v1/campaigns`. */
export interface CreateCampaignBody {
  flagKey: string;
  name: string;
  /** ISO 8601 timestamp — when to enable the flag (required) */
  enableAt: string;
  /** ISO 8601 timestamp — when to disable the flag (optional) */
  disableAt?: string;
  /** Rollout percentage to set on enable (0-100). Defaults to leaving the flag's current rollout unchanged. */
  targetRolloutPercentage?: number;
  notes?: string;
}

// ── Errors ──────────────────────────────────────────────────────────────

/**
 * Canonical error definitions. `as const satisfies` gives us:
 * 1. Literal types preserved (404, not `number`) via `as const`
 * 2. Shape validation (every entry has status and message) via `satisfies`
 */
export const ErrorCodes = {
  FLAG_NOT_FOUND: { status: 404, message: "Flag not found" },
  FLAG_KEY_EXISTS: { status: 409, message: "Flag with this key already exists" },
  VALIDATION_ERROR: { status: 400, message: "Validation error" },
  UNAUTHORIZED: { status: 401, message: "Invalid or missing API key" },
  INTERNAL_ERROR: { status: 500, message: "Internal server error" },
  SERVICE_UNAVAILABLE: { status: 503, message: "Service unavailable" },
  INVALID_ENVIRONMENT: { status: 400, message: "Invalid environment" },
  OVERRIDE_NOT_FOUND: { status: 404, message: "Override not found for this environment" },
  WEBHOOK_NOT_FOUND: { status: 404, message: "Webhook subscription not found" },
  WEBHOOK_INVALID_URL: { status: 400, message: "Invalid webhook URL" },
  WEBHOOK_INVALID_EVENTS: { status: 400, message: "Invalid webhook event types" },
  EXPERIMENT_NOT_FOUND: { status: 404, message: "Experiment not found" },
  EXPERIMENT_INVALID_STATE: {
    status: 409,
    message: "Experiment cannot transition from its current state",
  },
  EXPERIMENT_FLAG_CONFLICT: {
    status: 409,
    message: "Flag already has another running experiment",
  },
  EXPERIMENT_INVALID_SPLIT: {
    status: 400,
    message: "control_percentage + variant_percentage must be between 0 and 100",
  },
  CAMPAIGN_NOT_FOUND: { status: 404, message: "Campaign not found" },
  CAMPAIGN_INVALID_SCHEDULE: {
    status: 400,
    message: "Campaign schedule is invalid (disableAt must be after enableAt)",
  },
  CAMPAIGN_INVALID_STATE: {
    status: 409,
    message: "Campaign cannot transition from its current state",
  },
} as const satisfies Record<string, { status: number; message: string }>;

/** Machine-readable error codes returned by the API. */
export type ErrorCode = keyof typeof ErrorCodes;

/**
 * Create a structured error payload from an ErrorCode.
 * Used by both the shared layer and the API's AppError class.
 */
export function createError(code: ErrorCode, overrideMessage?: string) {
  const def = ErrorCodes[code];

  return {
    code,
    message: overrideMessage ?? def.message,
    status: def.status,
  };
}

/** Structured error response returned by all API error paths. */
export interface AppErrorResponse {
  /** Machine-readable error code */
  code: ErrorCode;
  /** Human-readable error description */
  message: string;
  /** Request correlation ID (UUID or caller-supplied slug) */
  requestId: string;
}

// ── Webhooks ─────────────────────────────────────────────────────────────

/** Event types that trigger webhook delivery to subscribed consumers. */
export type WebhookEventType =
  | "flag.toggled"
  | "flag.created"
  | "flag.deleted"
  | "campaign.activated"
  | "campaign.completed"
  | "campaign.cancelled";

/** All known webhook event types, for runtime validation. */
export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  "flag.toggled",
  "flag.created",
  "flag.deleted",
  "campaign.activated",
  "campaign.completed",
  "campaign.cancelled",
] as const;

/** Webhook subscription as returned by the API. */
export interface WebhookSubscription {
  id: number;
  /** Consumer URL that receives POST notifications */
  url: string;
  /** Which events this subscription listens for */
  events: WebhookEventType[];
  /** Whether this subscription is active */
  active: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Request body for `POST /api/v1/webhooks`. */
export interface CreateWebhookBody {
  /** Consumer endpoint URL (must be https in production, http allowed in dev) */
  url: string;
  /** Events to subscribe to */
  events: WebhookEventType[];
  /** Shared secret for HMAC-SHA256 signature verification */
  secret: string;
}

/** Delivery lifecycle states. Terminal states: delivered, dead. */
export type DeliveryState = "pending" | "sending" | "delivered" | "failed" | "retrying" | "dead";

/** Webhook delivery record as returned by the API. */
export interface WebhookDelivery {
  id: number;
  subscriptionId: number;
  flagKey: FlagKey;
  eventType: WebhookEventType;
  state: DeliveryState;
  attempts: number;
  lastError: string | null;
  /** End-to-end trace ID from the originating API request */
  correlationId: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Audit log entry for a delivery state change. */
export interface DeliveryTransition {
  deliveryId: number;
  from: DeliveryState | null;
  to: DeliveryState;
  reason: string;
  timestamp: Timestamp;
}

/** Payload shape sent to consumer webhook URLs. */
export interface WebhookPayload {
  event: WebhookEventType;
  key: string;
  enabled: boolean;
  timestamp: string;
  deliveryId: number;
}

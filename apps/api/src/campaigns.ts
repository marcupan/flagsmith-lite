/**
 * Campaign service — pure functions only.
 *
 * Campaigns schedule flag toggles at specific wall-clock times. The worker
 * (see `worker.ts`) polls for "due" campaigns and executes the enable/disable
 * action. Keeping this module pure (no I/O) makes the state machine, schedule
 * validation, and "due" predicate trivial to unit-test.
 *
 * Why schedule validation lives here (and not in JSON schema):
 *   - Ajv can check types and ISO 8601 format, but not cross-field constraints
 *     ("disableAt must be after enableAt"). That's a business rule, and
 *     business rules belong next to the rest of the service logic.
 */
import type { CampaignStatus } from "@project/shared";

/**
 * Campaign state machine.
 *
 * ```
 * scheduled ──► active ──► completed        (terminal)
 *          ↘         ↘
 *           └───── cancelled                 (terminal from either)
 * ```
 *
 * Notes:
 * - A campaign with `disableAt = null` transitions directly
 *   `scheduled → completed` on enable (there is no "active waiting for
 *   disable" phase). That transition is valid and covered below.
 * - `cancelled` is reachable from `scheduled` or `active` only —
 *   cancelling an already-completed campaign is a no-op at the route layer
 *   (returns 409).
 */
export function canTransitionCampaign(from: CampaignStatus, to: CampaignStatus): boolean {
  if (from === "scheduled" && to === "active") return true;
  if (from === "scheduled" && to === "completed") return true; // enable-only campaign
  if (from === "scheduled" && to === "cancelled") return true;
  if (from === "active" && to === "completed") return true;
  if (from === "active" && to === "cancelled") return true;

  return false;
}

/**
 * Campaign as the worker sees it — subset of fields needed to decide
 * whether an action is due. Keeping this narrow means the predicate
 * works for both DB rows and fixtures in tests.
 */
export interface CampaignScheduleSnapshot {
  status: CampaignStatus;
  enableAt: Date | null;
  disableAt: Date | null;
}

/** The action the worker should take on a due campaign, or null if nothing is due. */
export type CampaignAction = "enable" | "disable" | null;

/**
 * Decide whether a campaign is due for an action at the given wall-clock time.
 *
 * Rules:
 *   - `scheduled` + `enableAt <= now`            → "enable"
 *   - `active`    + `disableAt <= now`           → "disable"
 *   - anything else                              → null (no action)
 *
 * The worker calls this for every campaign in the polling batch. Keeping it
 * pure means the same predicate is reusable in tests without a clock service.
 */
export function isCampaignDue(campaign: CampaignScheduleSnapshot, now: Date): CampaignAction {
  if (campaign.status === "scheduled" && campaign.enableAt && campaign.enableAt <= now) {
    return "enable";
  }

  if (campaign.status === "active" && campaign.disableAt && campaign.disableAt <= now) {
    return "disable";
  }

  return null;
}

/**
 * After enabling, decide the next state.
 *   - If `disableAt` is set   → "active"    (wait for auto-disable)
 *   - If `disableAt` is null  → "completed" (enable-only campaign, done)
 *
 * Extracted so the route layer (which creates campaigns that can legitimately
 * be "enable-only") and the worker (which transitions at enableAt) agree on
 * the same rule.
 */
export function postEnableStatus(disableAt: Date | null): CampaignStatus {
  return disableAt ? "active" : "completed";
}

/**
 * Validate a schedule: `disableAt`, if provided, must be strictly after
 * `enableAt`. Returns null on success or an error reason string.
 *
 * Not returning a boolean so the caller can surface the exact reason in the
 * 400 response — "invalid schedule" by itself is unhelpfully vague.
 */
export function validateSchedule(
  enableAt: Date,
  disableAt: Date | null,
): { ok: true } | { ok: false; reason: string } {
  if (Number.isNaN(enableAt.getTime())) {
    return { ok: false, reason: "enableAt is not a valid ISO 8601 timestamp" };
  }

  if (disableAt === null) {
    return { ok: true };
  }

  if (Number.isNaN(disableAt.getTime())) {
    return { ok: false, reason: "disableAt is not a valid ISO 8601 timestamp" };
  }

  if (disableAt.getTime() <= enableAt.getTime()) {
    return { ok: false, reason: "disableAt must be strictly after enableAt" };
  }

  return { ok: true };
}

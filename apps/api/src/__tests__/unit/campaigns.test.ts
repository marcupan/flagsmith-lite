import { describe, expect, it } from "vitest";

import {
  canTransitionCampaign,
  isCampaignDue,
  postEnableStatus,
  validateSchedule,
} from "../../campaigns.js";

describe("canTransitionCampaign", () => {
  it("allows scheduled → active (normal path with disableAt)", () => {
    expect(canTransitionCampaign("scheduled", "active")).toBe(true);
  });

  it("allows scheduled → completed (enable-only campaign)", () => {
    expect(canTransitionCampaign("scheduled", "completed")).toBe(true);
  });

  it("allows scheduled → cancelled", () => {
    expect(canTransitionCampaign("scheduled", "cancelled")).toBe(true);
  });

  it("allows active → completed", () => {
    expect(canTransitionCampaign("active", "completed")).toBe(true);
  });

  it("allows active → cancelled", () => {
    expect(canTransitionCampaign("active", "cancelled")).toBe(true);
  });

  it("rejects active → scheduled (no going back)", () => {
    expect(canTransitionCampaign("active", "scheduled")).toBe(false);
  });

  it("rejects completed → anything (terminal)", () => {
    expect(canTransitionCampaign("completed", "active")).toBe(false);
    expect(canTransitionCampaign("completed", "scheduled")).toBe(false);
    expect(canTransitionCampaign("completed", "cancelled")).toBe(false);
  });

  it("rejects cancelled → anything (terminal)", () => {
    expect(canTransitionCampaign("cancelled", "scheduled")).toBe(false);
    expect(canTransitionCampaign("cancelled", "active")).toBe(false);
    expect(canTransitionCampaign("cancelled", "completed")).toBe(false);
  });
});

describe("isCampaignDue", () => {
  const now = new Date("2026-04-10T12:00:00Z");

  it("returns 'enable' when a scheduled campaign's enableAt is in the past", () => {
    expect(
      isCampaignDue(
        { status: "scheduled", enableAt: new Date("2026-04-10T11:59:00Z"), disableAt: null },
        now,
      ),
    ).toBe("enable");
  });

  it("returns 'enable' exactly at the wall-clock boundary (<=)", () => {
    expect(
      isCampaignDue(
        { status: "scheduled", enableAt: new Date("2026-04-10T12:00:00Z"), disableAt: null },
        now,
      ),
    ).toBe("enable");
  });

  it("returns null for a scheduled campaign whose enableAt is in the future", () => {
    expect(
      isCampaignDue(
        { status: "scheduled", enableAt: new Date("2026-04-10T12:01:00Z"), disableAt: null },
        now,
      ),
    ).toBe(null);
  });

  it("returns 'disable' for an active campaign past its disableAt", () => {
    expect(
      isCampaignDue(
        {
          status: "active",
          enableAt: new Date("2026-04-10T10:00:00Z"),
          disableAt: new Date("2026-04-10T11:30:00Z"),
        },
        now,
      ),
    ).toBe("disable");
  });

  it("returns null for an active campaign whose disableAt is in the future", () => {
    expect(
      isCampaignDue(
        {
          status: "active",
          enableAt: new Date("2026-04-10T10:00:00Z"),
          disableAt: new Date("2026-04-10T13:00:00Z"),
        },
        now,
      ),
    ).toBe(null);
  });

  it("returns null for an active campaign with disableAt=null (no auto-disable)", () => {
    // Enable-only campaigns should have been transitioned to 'completed' on
    // enable, not 'active'. This is defensive — if we somehow reach an 'active'
    // row with no disableAt, we don't crash, we just skip.
    expect(
      isCampaignDue(
        { status: "active", enableAt: new Date("2026-04-09T12:00:00Z"), disableAt: null },
        now,
      ),
    ).toBe(null);
  });

  it("returns null for terminal states", () => {
    expect(
      isCampaignDue(
        {
          status: "completed",
          enableAt: new Date("2026-04-09T12:00:00Z"),
          disableAt: new Date("2026-04-10T11:00:00Z"),
        },
        now,
      ),
    ).toBe(null);

    expect(
      isCampaignDue(
        { status: "cancelled", enableAt: new Date("2026-04-09T12:00:00Z"), disableAt: null },
        now,
      ),
    ).toBe(null);
  });
});

describe("postEnableStatus", () => {
  it("returns 'active' when disableAt is set (waiting for auto-disable)", () => {
    expect(postEnableStatus(new Date("2026-04-11T00:00:00Z"))).toBe("active");
  });

  it("returns 'completed' when disableAt is null (enable-only campaign)", () => {
    expect(postEnableStatus(null)).toBe("completed");
  });
});

describe("validateSchedule", () => {
  const enable = new Date("2026-04-10T12:00:00Z");

  it("accepts an enableAt with no disableAt", () => {
    expect(validateSchedule(enable, null)).toEqual({ ok: true });
  });

  it("accepts a disableAt strictly after enableAt", () => {
    expect(validateSchedule(enable, new Date("2026-04-10T13:00:00Z"))).toEqual({ ok: true });
  });

  it("rejects disableAt equal to enableAt (zero-duration campaign makes no sense)", () => {
    const result = validateSchedule(enable, new Date("2026-04-10T12:00:00Z"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/strictly after/i);
    }
  });

  it("rejects disableAt before enableAt", () => {
    const result = validateSchedule(enable, new Date("2026-04-10T11:00:00Z"));
    expect(result.ok).toBe(false);
  });

  it("rejects an invalid enableAt (NaN)", () => {
    const result = validateSchedule(new Date("not-a-date"), null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/enableAt/);
    }
  });

  it("rejects an invalid disableAt (NaN)", () => {
    const result = validateSchedule(enable, new Date("nonsense"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/disableAt/);
    }
  });
});

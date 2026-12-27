import { describe, expect, it } from "vitest";
import {
  addCalendarDays, deriveEventBounds, eventSpanDays, formatDayInTimezone, isIsoDay, isValidTimezone,
  parseQueryTemporalWindow, subtractCalendarMonths, temporalSpanStrength, unionEventBounds, validateDateFilter,
} from "../src/helpers";

describe("calendar validation & timezone helpers", () => {
  it("validates ISO days including leap years and rejects impossible dates", () => {
    expect(isIsoDay("2024-02-29")).toBe(true);
    expect(isIsoDay("2025-02-29")).toBe(false);
    expect(isIsoDay("2026-02-30")).toBe(false);
    expect(isIsoDay("2026-04-31")).toBe(false);
    expect(isIsoDay("2026-13-01")).toBe(false);
    expect(isIsoDay("2026-00-00")).toBe(false);
    expect(isIsoDay("2026-10-1")).toBe(false);
  });

  it("validates IANA timezones and formats local calendar days across midnight/DST", () => {
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("America/Chicago")).toBe(true);
    expect(isValidTimezone("Asia/Kolkata")).toBe(true);
    expect(isValidTimezone("Not/A_Zone")).toBe(false);
    expect(isValidTimezone("")).toBe(false);

    // 2026-12-27T03:00:00Z is Dec 26 at 9pm in Chicago, Dec 27 in UTC & Tokyo
    const ts = Date.UTC(2026, 11, 27, 3, 0, 0);
    expect(formatDayInTimezone(ts, "UTC")).toBe("2026-12-27");
    expect(formatDayInTimezone(ts, "America/Chicago")).toBe("2026-12-26");
    expect(formatDayInTimezone(ts, "Asia/Tokyo")).toBe("2026-12-27");
  });

  it("performs DST-safe calendar arithmetic and end-of-month clamping", () => {
    expect(addCalendarDays("2026-12-29", 6)).toBe("2027-01-04");
    expect(subtractCalendarMonths("2026-03-31", 1)).toBe("2026-02-28");
    expect(subtractCalendarMonths("2024-03-31", 1)).toBe("2024-02-29");
    expect(subtractCalendarMonths("2026-01-15", 2)).toBe("2025-11-15");
  });

  it("validates explicit after/before date filters strictly", () => {
    expect(validateDateFilter("2026-10-01", "2026-10-31")).toEqual({ ok: true, after: "2026-10-01", before: "2026-10-31" });
    expect(validateDateFilter("2026-10-15", "2026-10-15")).toEqual({ ok: true, after: "2026-10-15", before: "2026-10-15" });
    expect(validateDateFilter("2026-11-01", "2026-10-01").ok).toBe(false);
    expect(validateDateFilter("2026-02-30", undefined).ok).toBe(false);
    expect(validateDateFilter("", undefined).ok).toBe(false);
  });
});

describe("deriveEventBounds", () => {
  it("prioritizes source_date over content dates, and falls back to content when source_date is unparseable", () => {
    expect(deriveEventBounds({
      source_date: "2026-10-12",
      content: "Originally started in 2024-05-01.",
      type: "decision",
      created_at: "2026-12-01T00:00:00Z",
    })).toEqual({ event_start: "2026-10-12", event_end: "2026-10-12" });

    expect(deriveEventBounds({
      source_date: "2026",
      content: "Annual goal",
      type: "fact",
    })).toEqual({ event_start: "2026-01-01", event_end: "2026-12-31" });

    expect(deriveEventBounds({
      source_date: "week of 2026-12-29",
      content: "Year-end sprint",
      type: "project",
    })).toEqual({ event_start: "2026-12-29", event_end: "2027-01-04" });

    expect(deriveEventBounds({
      source_date: "sometime ago",
      content: "Migrated on October 12, 2026.",
      type: "decision",
    })).toEqual({ event_start: "2026-10-12", event_end: "2026-10-12" });
  });

  it("extracts explicit calendar spans from content and takes earliest..latest", () => {
    expect(deriveEventBounds({
      content: "Used SQLite in 2024-03-01 and migrated to Postgres on 2026-10-15.",
      type: "decision",
    })).toEqual({ event_start: "2024-03-01", event_end: "2026-10-15" });

    expect(deriveEventBounds({
      content: "Planned Q3 2026 launch.",
      type: "project",
    })).toEqual({ event_start: "2026-07-01", event_end: "2026-09-30" });

    expect(deriveEventBounds({
      content: "Updated in October 2026.",
      type: "fact",
    })).toEqual({ event_start: "2026-10-01", event_end: "2026-10-31" });
  });

  it("does NOT degrade malformed ISO dates into valid prefixes and ignores tech false positives", () => {
    const falsePositives = [
      "Bad date 2026-02-30 should not match.",
      "Bad month 2026-13-01 should not match.",
      "Zero date 2026-00-00 should not match.",
      "Non-leap 2025-02-29 should not match.",
      "Node v20.26.10 and release v2026.10.12.",
      "Server listens on 192.168.20.26:2026 and port 2026.",
      "Max memory is 2000 chars and HTTP 2000-2100.",
      "Patched CVE-2026-12345 and follows RFC 2026.",
      "May I change the database? March through the deployment checklist.",
    ];
    for (const content of falsePositives) {
      expect(deriveEventBounds({ content, type: "fact" }), content).toEqual({ event_start: null, event_end: null });
    }
  });

  it("falls back to created_at ONLY for undated non-imported decision/project memories", () => {
    expect(deriveEventBounds({
      content: "Chose SQLite over Postgres.", type: "decision", batch_id: null, created_at: "2026-11-18T14:00:00Z",
    })).toEqual({ event_start: "2026-11-18", event_end: "2026-11-18" });

    expect(deriveEventBounds({
      content: "Frank is in beta.", type: "project", batch_id: null, created_at: "2026-11-18T14:00:00Z",
    })).toEqual({ event_start: "2026-11-18", event_end: "2026-11-18" });

    // Imported decision/project stays NULL!
    expect(deriveEventBounds({
      content: "Chose SQLite over Postgres.", type: "decision", batch_id: "batch_123", created_at: "2026-11-18T14:00:00Z",
    })).toEqual({ event_start: null, event_end: null });

    // Undated fact/preference/avoid/note/task stays NULL!
    for (const type of ["fact", "preference", "avoid", "note", "task"]) {
      expect(deriveEventBounds({
        content: "Sam prefers dark mode.", type, batch_id: null, created_at: "2026-11-18T14:00:00Z",
      })).toEqual({ event_start: null, event_end: null });
    }
  });

  it("unions event bounds and scores narrower spans higher than multi-year spans", () => {
    expect(unionEventBounds({ event_start: "2025-01-01", event_end: "2025-01-31" }, { event_start: "2026-10-12", event_end: "2026-10-12" }))
      .toEqual({ event_start: "2025-01-01", event_end: "2026-10-12" });
    expect(unionEventBounds({ event_start: null, event_end: null }, { event_start: "2026-10-12", event_end: "2026-10-12" }))
      .toEqual({ event_start: "2026-10-12", event_end: "2026-10-12" });
    expect(eventSpanDays("2026-10-12", "2026-10-12")).toBe(1);
    expect(temporalSpanStrength("2026-10-12", "2026-10-12")).toBeGreaterThan(temporalSpanStrength("2020-01-01", "2026-10-12"));
  });
});

describe("parseQueryTemporalWindow", () => {
  // 2026-12-27T03:00:00Z = Dec 26 21:00 America/Chicago
  const utcMidnightEdge = Date.UTC(2026, 11, 27, 3, 0, 0);

  it("pads today/yesterday ±1d when UTC/unset, and uses exact local day when IANA timezone is set", () => {
    const utcToday = parseQueryTemporalWindow("what did we decide today?", { nowMs: utcMidnightEdge });
    expect(utcToday).toMatchObject({ start: "2026-12-26", end: "2026-12-28", padded: true, hasTopicalTerms: false });

    const chiToday = parseQueryTemporalWindow("what did we decide today?", { nowMs: utcMidnightEdge, timezone: "America/Chicago" });
    expect(chiToday).toMatchObject({ start: "2026-12-26", end: "2026-12-26", padded: false, hasTopicalTerms: false });

    const chiYest = parseQueryTemporalWindow("what happened yesterday?", { nowMs: utcMidnightEdge, timezone: "America/Chicago" });
    expect(chiYest).toMatchObject({ start: "2026-12-25", end: "2026-12-25", padded: false, hasTopicalTerms: false });
  });

  it("handles relative weeks, months, rolling periods, since, and month rollovers", () => {
    const janAnchor = Date.UTC(2026, 0, 10, 12, 0, 0); // 2026-01-10 (Saturday)
    expect(parseQueryTemporalWindow("what changed last month?", { nowMs: janAnchor, timezone: "UTC" }))
      .toMatchObject({ start: "2025-12-01", end: "2025-12-31", hasTopicalTerms: false });

    expect(parseQueryTemporalWindow("what happened in October?", { nowMs: janAnchor, timezone: "UTC" }))
      .toMatchObject({ start: "2025-10-01", end: "2025-10-31", hasTopicalTerms: false });

    expect(parseQueryTemporalWindow("SQLite decisions since March 2025", { nowMs: janAnchor, timezone: "UTC" }))
      .toMatchObject({ start: "2025-03-01", end: "2026-01-10", hasTopicalTerms: true });

    expect(parseQueryTemporalWindow("router changes in the past 14 days", { nowMs: janAnchor, timezone: "UTC" }))
      .toMatchObject({ start: "2025-12-28", end: "2026-01-10", hasTopicalTerms: true });

    expect(parseQueryTemporalWindow("what happened last week?", { nowMs: janAnchor, timezone: "UTC" }))
      .toMatchObject({ start: "2025-12-29", end: "2026-01-04", hasTopicalTerms: false });
  });

  it("distinguishes date-only browsing from topical date queries and rejects invalid relative periods", () => {
    const anchor = Date.UTC(2026, 11, 26, 18, 0, 0);
    const browse = parseQueryTemporalWindow("What did we decide in October 2026?", { nowMs: anchor, timezone: "America/Chicago" });
    expect(browse?.hasTopicalTerms).toBe(false);
    expect(browse?.strippedQuery).not.toContain("2026");

    const topical = parseQueryTemporalWindow("What did we decide about buying a sailboat in October 2026?", { nowMs: anchor, timezone: "America/Chicago" });
    expect(topical?.hasTopicalTerms).toBe(true);
    expect(topical?.strippedQuery).toContain("sailboat");
    expect(topical?.strippedQuery).not.toContain("October");

    expect(parseQueryTemporalWindow("past 0 days", { nowMs: anchor })).toBeNull();
    expect(parseQueryTemporalWindow("past 999999 days", { nowMs: anchor })).toBeNull();
    expect(parseQueryTemporalWindow("May I change the database?", { nowMs: anchor })).toBeNull();
    expect(parseQueryTemporalWindow("what laptop does Sam use?", { nowMs: anchor })).toBeNull();
  });

  it("Codex P2 #17: parses full since expressions, rejects malformed calendar dates without degrading, and handles standalone query years", () => {
    const anchor = Date.UTC(2026, 11, 26, 18, 0, 0); // 2026-12-26

    const sinceFull = parseQueryTemporalWindow("changes since October 12, 2025", { nowMs: anchor, timezone: "UTC" });
    expect(sinceFull).toMatchObject({ start: "2025-10-12", end: "2026-12-26" });
    expect(sinceFull?.strippedQuery).not.toContain("2025");
    expect(sinceFull?.strippedQuery).not.toContain("12");

    const sinceQ = parseQueryTemporalWindow("releases since 2026-Q3", { nowMs: anchor, timezone: "UTC" });
    expect(sinceQ).toMatchObject({ start: "2026-07-01", end: "2026-12-26" });

    // Malformed calendar date must NOT degrade into a valid February window
    expect(parseQueryTemporalWindow("in February 30, 2026", { nowMs: anchor, timezone: "UTC" })).toBeNull();

    // Standalone query year works without breaking tech false-positive rejection
    expect(parseQueryTemporalWindow("2026", { nowMs: anchor, timezone: "UTC" }))
      .toMatchObject({ start: "2026-01-01", end: "2026-12-31", hasTopicalTerms: false });
    expect(parseQueryTemporalWindow("port 2026 config", { nowMs: anchor, timezone: "UTC" })).toBeNull();
  });
});

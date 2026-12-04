import { describe, expect, test } from "vitest";
import { isRunDue, nextRunTime } from "../workflowSchedule";
import type { WorkflowSchedule } from "../workflows";

// Local times, so the tests do not depend on the machine's time zone.
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes);
const iso = (date: Date) => date.toISOString();

const schedule = (overrides: Partial<WorkflowSchedule>): WorkflowSchedule => ({
  kind: "daily",
  time: "08:00",
  weekdays: [],
  intervalHours: 4,
  catchUp: true,
  changedAt: iso(at(1, 0)),
  ...overrides,
});

describe("daily schedules", () => {
  const daily = schedule({});

  test("due once the time has passed since the last start", () => {
    expect(isRunDue(daily, { lastStartedAt: iso(at(3, 8)) }, at(4, 7, 30))).toBe(false);
    expect(isRunDue(daily, { lastStartedAt: iso(at(3, 8)) }, at(4, 8))).toBe(true);
    // Missed while Thunderbird was closed: still due at the next start.
    expect(isRunDue(daily, { lastStartedAt: iso(at(1, 8)) }, at(4, 7))).toBe(true);
    expect(isRunDue(daily, { lastStartedAt: iso(at(4, 8, 1)) }, at(4, 12))).toBe(false);
  });

  test("a run started by an early alarm serves its slot", () => {
    const early = new Date(at(4, 8).getTime() - 30 * 1000);
    expect(isRunDue(daily, { lastStartedAt: iso(at(3, 8)) }, early)).toBe(true);
    // The alarm is rearmed for the next day, and the same slot is not due again once it passes.
    expect(nextRunTime(daily, { lastStartedAt: iso(early) }, early)).toEqual(at(5, 8));
    expect(isRunDue(daily, { lastStartedAt: iso(early) }, at(4, 8, 1))).toBe(false);
  });

  test("times before the schedule was edited are not missed", () => {
    expect(isRunDue({ ...daily, changedAt: iso(at(4, 9)) }, {}, at(4, 10))).toBe(false);
  });

  test("next run is the next slot on an allowed weekday", () => {
    expect(nextRunTime(daily, {}, at(4, 7))).toEqual(at(4, 8));
    expect(nextRunTime(daily, {}, at(4, 8))).toEqual(at(5, 8));
    // 2026-12-04 is a Friday; Mondays only -> 2026-12-07.
    expect(nextRunTime({ ...daily, weekdays: [1] }, {}, at(4, 9))).toEqual(at(7, 8));
  });

  test("weekdays restrict which slots count as missed", () => {
    // Monday-only, last run on Monday the 30th of November: nothing due on Friday the 4th.
    const mondays = { ...daily, weekdays: [1] };
    expect(isRunDue(mondays, { lastStartedAt: iso(new Date(2026, 10, 30, 8)) }, at(4, 9))).toBe(false);
    expect(isRunDue(mondays, { lastStartedAt: iso(new Date(2026, 10, 30, 8)) }, at(7, 8))).toBe(true);
  });
});

describe("interval schedules", () => {
  const interval = schedule({ kind: "interval", intervalHours: 4 });

  test("due an interval after the last start", () => {
    expect(isRunDue(interval, { lastStartedAt: iso(at(4, 8)) }, at(4, 11))).toBe(false);
    expect(isRunDue(interval, { lastStartedAt: iso(at(4, 8)) }, at(4, 12))).toBe(true);
    expect(nextRunTime(interval, { lastStartedAt: iso(at(4, 8)) }, at(4, 9))).toEqual(at(4, 12));
  });

  test("an overdue interval schedules a full interval from now", () => {
    expect(nextRunTime(interval, { lastStartedAt: iso(at(2, 8)) }, at(4, 9))).toEqual(at(4, 13));
  });
});

describe("startup schedules", () => {
  const startup = schedule({ kind: "startup" });

  test("due once per local day, without timed runs", () => {
    expect(isRunDue(startup, {}, at(4, 9))).toBe(true);
    expect(isRunDue(startup, { lastStartedAt: iso(at(4, 7)) }, at(4, 9))).toBe(false);
    expect(isRunDue(startup, { lastStartedAt: iso(at(3, 23)) }, at(4, 9))).toBe(true);
    expect(nextRunTime(startup, {}, at(4, 9))).toBeNull();
  });

  test("off is never due", () => {
    expect(isRunDue(schedule({ kind: "off" }), {}, at(4, 9))).toBe(false);
    expect(nextRunTime(schedule({ kind: "off" }), {}, at(4, 9))).toBeNull();
  });
});

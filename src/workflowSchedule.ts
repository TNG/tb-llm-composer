import type { WorkflowRunTimes, WorkflowSchedule } from "./workflows";

/**
 * Pure scheduling rules for workflows that run by themselves. The background turns these into one
 * `browser.alarms` alarm per scheduled workflow and re-checks {@link isRunDue} when it fires, so a
 * duplicate trigger (alarm + startup catch-up) can never run a workflow twice.
 */

const HOUR_MS = 60 * 60 * 1000;
// Alarms may fire a little early; a run this close to its slot counts as on time.
const EARLY_TOLERANCE_MS = 60 * 1000;
// Never look further back than this for a missed daily slot (covers every weekday selection).
const MAX_LOOKBACK_DAYS = 8;

/** The moment scheduled times are counted from: the later of the last start and the last schedule edit. */
function anchor(schedule: WorkflowSchedule, times: WorkflowRunTimes): number {
  const started = times.lastStartedAt ? Date.parse(times.lastStartedAt) : 0;
  const changed = Date.parse(schedule.changedAt) || 0;
  return Math.max(started || 0, changed);
}

function dailySlot(schedule: WorkflowSchedule, day: Date): Date | null {
  if (schedule.weekdays.length > 0 && !schedule.weekdays.includes(day.getDay())) return null;
  const [hours, minutes] = schedule.time.split(":").map(Number);
  const slot = new Date(day);
  slot.setHours(hours, minutes, 0, 0);
  return slot;
}

/** The latest daily slot at or before `now` (with tolerance), if any within the lookback. */
function latestDailySlot(schedule: WorkflowSchedule, now: Date): Date | null {
  for (let back = 0; back <= MAX_LOOKBACK_DAYS; back++) {
    const day = new Date(now);
    day.setDate(now.getDate() - back);
    const slot = dailySlot(schedule, day);
    if (slot && slot.getTime() <= now.getTime() + EARLY_TOLERANCE_MS) return slot;
  }
  return null;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * True when a scheduled time passed since the workflow last started (or the schedule was edited).
 * "startup" workflows are due once per local day.
 */
export function isRunDue(schedule: WorkflowSchedule, times: WorkflowRunTimes, now: Date): boolean {
  switch (schedule.kind) {
    case "off":
      return false;
    case "startup":
      return !times.lastStartedAt || !sameLocalDay(new Date(times.lastStartedAt), now);
    case "daily": {
      const slot = latestDailySlot(schedule, now);
      return slot !== null && slot.getTime() > anchor(schedule, times);
    }
    case "interval":
      return now.getTime() + EARLY_TOLERANCE_MS >= anchor(schedule, times) + schedule.intervalHours * HOUR_MS;
  }
}

/** The next scheduled time strictly after `now`, or null when the schedule has no timed runs. */
export function nextRunTime(schedule: WorkflowSchedule, times: WorkflowRunTimes, now: Date): Date | null {
  switch (schedule.kind) {
    case "off":
    case "startup":
      return null;
    case "daily":
      for (let ahead = 0; ahead <= MAX_LOOKBACK_DAYS; ahead++) {
        const day = new Date(now);
        day.setDate(now.getDate() + ahead);
        const slot = dailySlot(schedule, day);
        if (slot && slot.getTime() > now.getTime()) return slot;
      }
      return null;
    case "interval": {
      const intervalMs = schedule.intervalHours * HOUR_MS;
      const next = anchor(schedule, times) + intervalMs;
      // Overdue (e.g. a skipped catch-up): the next run is a full interval from now.
      return new Date(next > now.getTime() ? next : now.getTime() + intervalMs);
    }
  }
}

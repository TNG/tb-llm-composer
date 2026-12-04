import { HOUR_MS } from "./utils";
import type { WorkflowRunTimes, WorkflowSchedule } from "./workflows";

/**
 * Pure scheduling rules for workflows that run by themselves. The background turns these into one
 * `browser.alarms` alarm per scheduled workflow and re-checks {@link isRunDue} when it fires, so a
 * duplicate trigger (alarm + startup catch-up) can never run a workflow twice.
 */

// Alarms may fire a little early; a run this close to its slot counts as on time.
const EARLY_TOLERANCE_MS = 60 * 1000;
// Never walk further than this to find a daily slot (covers every weekday selection).
const MAX_SEARCH_DAYS = 8;

/** The moment scheduled times are counted from: the later of the last start and the last schedule edit. */
function anchor(schedule: WorkflowSchedule, times: WorkflowRunTimes): number {
  const started = times.lastStartedAt ? Date.parse(times.lastStartedAt) : 0;
  const changed = Date.parse(schedule.changedAt) || 0;
  return Math.max(started || 0, changed);
}

/**
 * True when the daily `slot` no longer counts: the schedule was edited after it, or the workflow started
 * after it or just before it — an early-firing alarm — so rearming for that slot cannot run it twice.
 */
function slotServed(slot: Date, schedule: WorkflowSchedule, times: WorkflowRunTimes): boolean {
  const started = times.lastStartedAt ? Date.parse(times.lastStartedAt) : Number.NaN;
  const changed = Date.parse(schedule.changedAt) || 0;
  return slot.getTime() <= changed || (!Number.isNaN(started) && slot.getTime() <= started + EARLY_TOLERANCE_MS);
}

function dailySlot(schedule: WorkflowSchedule, day: Date): Date | null {
  if (schedule.weekdays.length > 0 && !schedule.weekdays.includes(day.getDay())) return null;
  const [hours, minutes] = schedule.time.split(":").map(Number);
  const slot = new Date(day);
  slot.setHours(hours, minutes, 0, 0);
  return slot;
}

/** The first daily slot accepted by `accept`, walking day by day from `now` in `direction`. */
function findDailySlot(
  schedule: WorkflowSchedule,
  now: Date,
  direction: 1 | -1,
  accept: (slot: Date) => boolean,
): Date | null {
  for (let offset = 0; offset <= MAX_SEARCH_DAYS; offset++) {
    const day = new Date(now);
    day.setDate(now.getDate() + direction * offset);
    const slot = dailySlot(schedule, day);
    if (slot && accept(slot)) return slot;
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
      // The latest slot at or before now (alarms may fire a little early).
      const slot = findDailySlot(schedule, now, -1, (s) => s.getTime() <= now.getTime() + EARLY_TOLERANCE_MS);
      return slot !== null && !slotServed(slot, schedule, times);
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
      return findDailySlot(
        schedule,
        now,
        1,
        (slot) => slot.getTime() > now.getTime() && !slotServed(slot, schedule, times),
      );
    case "interval": {
      const intervalMs = schedule.intervalHours * HOUR_MS;
      const next = anchor(schedule, times) + intervalMs;
      // Overdue (e.g. a skipped catch-up): the next run is a full interval from now.
      return new Date(next > now.getTime() ? next : now.getTime() + intervalMs);
    }
  }
}

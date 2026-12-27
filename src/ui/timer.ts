/**
 * The focus timer's state machine, kept pure (times are passed in) so it can be tested and so
 * a reload, a sleeping phone or a background tab can't make it drift: everything is computed
 * from timestamps, never from counting ticks.
 *
 * Focus → (time's up) → break, which starts by itself → (time's up) → idle, waiting for the next
 * Start. The next focus never starts by itself.
 * When a focus session finishes, its minutes are logged to the chosen task (`logged`, so the UI
 * can offer Undo), or, with no task, kept in `pending` until the user logs them or lets them go.
 * Stopping a focus session early always asks first (`pending`), if at least a minute passed.
 * This is per-device state (localStorage). Only the logged time goes into the data.
 */
import { today, type Day } from "../core/dates";

export type Phase = "idle" | "focus" | "break";

export interface FocusState {
  phase: Phase;
  /** When the current stretch started (ms). Absent while paused or idle. */
  runningSince?: number;
  /** Time already counted before `runningSince`, from stretches before a pause (ms). */
  elapsed: number;
  /** Length of the current phase (ms). */
  length: number;
  /** The task the time goes to. Kept between sessions. */
  taskId?: string;
  /** Focus time waiting for a decision: log it to a task or let it go. */
  pending?: { minutes: number; day: Day; taskId?: string };
  /** The last session logged automatically, for Undo. */
  logged?: { minutes: number; day: Day; taskId: string };
  /** Focus sessions finished on this device on `day`. */
  count?: { day: Day; n: number };
  /** Set when the break ended, until the next start. */
  breakOver?: boolean;
}

export type FocusEvent =
  /** A focus session ran its full length. `log` is set when its time should be logged now. */
  | { type: "focusDone"; minutes: number; log?: { taskId: string; day: Day }; late: number }
  | { type: "breakDone"; late: number };

const MIN = 60000;

export function idleState(): FocusState {
  return { phase: "idle", elapsed: 0, length: 0 };
}

export function elapsedMs(s: FocusState, now: number): number {
  return Math.max(0, s.elapsed + (s.runningSince != null ? now - s.runningSince : 0));
}

export function remainingMs(s: FocusState, now: number): number {
  return s.phase === "idle" ? 0 : Math.max(0, s.length - elapsedMs(s, now));
}

export function isPaused(s: FocusState): boolean {
  return s.phase !== "idle" && s.runningSince == null;
}

export function sessionsToday(s: FocusState, day: Day): number {
  return s.count?.day === day ? s.count.n : 0;
}

/** "25:00", "4:05", "1:02:00" */
export function fmtClock(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export function startFocus(s: FocusState, now: number, minutes: number, taskId?: string): FocusState {
  return { ...s, phase: "focus", runningSince: now, elapsed: 0, length: minutes * MIN, taskId, logged: undefined, breakOver: undefined };
}

export function pause(s: FocusState, now: number): FocusState {
  if (s.phase === "idle" || s.runningSince == null) return s;
  return { ...s, elapsed: elapsedMs(s, now), runningSince: undefined };
}

export function resume(s: FocusState, now: number): FocusState {
  if (s.phase === "idle" || s.runningSince != null) return s;
  return { ...s, runningSince: now };
}

/**
 * Stop now. A focus session stopped after at least a minute asks whether to log the time so far
 * (`pending`); stopping a break just skips the rest of it.
 */
export function stop(s: FocusState, now: number, dayOf: (ms: number) => Day = dayAt): FocusState {
  const next: FocusState = { ...s, phase: "idle", runningSince: undefined, elapsed: 0, length: 0 };
  if (s.phase === "focus") {
    const spent = elapsedMs(s, now);
    if (spent >= MIN) next.pending = addPending(s.pending, { minutes: Math.round(spent / MIN), day: dayOf(now), ...(s.taskId ? { taskId: s.taskId } : {}) });
  }
  return next;
}

/**
 * Move past any phase whose time is up, as of `now`: a finished focus session is counted and
 * logged (or kept pending), then its break starts from the moment the focus ended; a finished
 * break returns to idle. Several steps can happen at once (e.g. the app was closed meanwhile).
 */
export function advance(
  s: FocusState,
  now: number,
  breakMinutes: number,
  canLog: (taskId: string) => boolean,
  dayOf: (ms: number) => Day = dayAt
): { state: FocusState; events: FocusEvent[] } {
  const events: FocusEvent[] = [];
  let cur = s;
  for (let i = 0; i < 2; i++) {
    if (cur.phase === "idle" || cur.runningSince == null) break;
    const endsAt = cur.runningSince + cur.length - cur.elapsed;
    if (now < endsAt) break;
    if (cur.phase === "focus") {
      const minutes = Math.round(cur.length / MIN);
      const day = dayOf(endsAt);
      const log = cur.taskId && canLog(cur.taskId) ? { taskId: cur.taskId, day } : undefined;
      events.push({ type: "focusDone", minutes, ...(log ? { log } : {}), late: now - endsAt });
      cur = {
        ...cur,
        phase: "break",
        runningSince: endsAt,
        elapsed: 0,
        length: breakMinutes * MIN,
        count: { day, n: (cur.count?.day === day ? cur.count.n : 0) + 1 },
        logged: log ? { minutes, ...log } : undefined,
        pending: log ? cur.pending : addPending(cur.pending, { minutes, day }),
      };
    } else {
      events.push({ type: "breakDone", late: now - endsAt });
      cur = { ...cur, phase: "idle", runningSince: undefined, elapsed: 0, length: 0, breakOver: true };
    }
  }
  return { state: cur, events };
}

/** Undecided time from the same day (and task) adds up rather than replacing what's there. */
function addPending(prev: FocusState["pending"], p: NonNullable<FocusState["pending"]>): FocusState["pending"] {
  return prev && prev.day === p.day && prev.taskId === p.taskId ? { ...p, minutes: prev.minutes + p.minutes } : p;
}

function dayAt(ms: number): Day {
  return today(new Date(ms));
}

import { describe, expect, it } from "vitest";
import { advance, fmtClock, idleState, isPaused, pause, remainingMs, resume, sessionsToday, startFocus, stop } from "./timer";

const MIN = 60000;
const T0 = new Date("2026-12-27T10:00:00").getTime();
const dayOf = (ms: number) => (ms < new Date("2026-12-28T00:00:00").getTime() ? "2026-12-27" : "2026-12-28");
const always = () => true;

describe("focus timer", () => {
  it("counts down from timestamps, with pause and resume", () => {
    let s = startFocus(idleState(), T0, 25, "t1");
    expect(remainingMs(s, T0 + 10 * MIN)).toBe(15 * MIN);
    s = pause(s, T0 + 10 * MIN);
    expect(isPaused(s)).toBe(true);
    expect(remainingMs(s, T0 + 60 * MIN)).toBe(15 * MIN); // paused time doesn't count
    s = resume(s, T0 + 60 * MIN);
    expect(remainingMs(s, T0 + 65 * MIN)).toBe(10 * MIN);
    expect(fmtClock(remainingMs(s, T0 + 65 * MIN))).toBe("10:00");
    expect(fmtClock(61_500)).toBe("1:02");
  });

  it("finishes focus into a break that starts by itself, logging to the task", () => {
    const s = startFocus(idleState(), T0, 25, "t1");
    expect(advance(s, T0 + 24 * MIN, 5, always, dayOf).events).toEqual([]);
    const r = advance(s, T0 + 25 * MIN + 2000, 5, always, dayOf);
    expect(r.events).toEqual([{ type: "focusDone", minutes: 25, log: { taskId: "t1", day: "2026-12-27" }, late: 2000 }]);
    expect(r.state).toMatchObject({ phase: "break", logged: { minutes: 25, taskId: "t1", day: "2026-12-27" } });
    expect(r.state.pending).toBeUndefined();
    expect(sessionsToday(r.state, "2026-12-27")).toBe(1);
    // The break runs from the moment focus ended
    expect(remainingMs(r.state, T0 + 27 * MIN)).toBe(3 * MIN);
    // Break over: back to idle; the next focus waits for Start
    const r2 = advance(r.state, T0 + 31 * MIN, 5, always, dayOf);
    expect(r2.events).toEqual([{ type: "breakDone", late: MIN }]);
    expect(r2.state).toMatchObject({ phase: "idle", breakOver: true, taskId: "t1" });
    // Handled once: advancing again does nothing
    expect(advance(r2.state, T0 + 40 * MIN, 5, always, dayOf).events).toEqual([]);
  });

  it("keeps the time pending without a task (or when the task is gone), adding up within a day", () => {
    let s = startFocus(idleState(), T0, 25);
    let r = advance(s, T0 + 25 * MIN, 5, always, dayOf);
    expect(r.events[0]).toEqual({ type: "focusDone", minutes: 25, late: 0 });
    expect(r.state.pending).toEqual({ minutes: 25, day: "2026-12-27" });
    s = startFocus(stop(r.state, T0 + 26 * MIN, dayOf), T0 + 30 * MIN, 10, "gone");
    r = advance(s, T0 + 40 * MIN, 5, () => false, dayOf);
    expect(r.state.pending).toEqual({ minutes: 35, day: "2026-12-27" });
  });

  it("catches up on everything that ended while the app was closed", () => {
    const s = startFocus(idleState(), T0, 25, "t1");
    const r = advance(s, T0 + 3 * 60 * MIN, 5, always, dayOf);
    expect(r.events.map((e) => e.type)).toEqual(["focusDone", "breakDone"]);
    expect(r.state.phase).toBe("idle");
  });

  it("asks before logging a focus session stopped early; a stopped break just ends", () => {
    let s = startFocus(idleState(), T0, 25, "t1");
    expect(stop(s, T0 + 30_000, dayOf).pending).toBeUndefined(); // under a minute
    s = stop(s, T0 + 12 * MIN + 20_000, dayOf);
    expect(s).toMatchObject({ phase: "idle", pending: { minutes: 12, day: "2026-12-27", taskId: "t1" } });
    const b = advance(startFocus(idleState(), T0, 25), T0 + 26 * MIN, 5, always, dayOf).state;
    expect(stop(b, T0 + 27 * MIN, dayOf)).toMatchObject({ phase: "idle", pending: { minutes: 25 } });
  });

  it("logs a session that ends after midnight on the day it ended", () => {
    const s = startFocus(idleState(), new Date("2026-12-27T23:50:00").getTime(), 25, "t1");
    const r = advance(s, new Date("2026-12-28T00:20:00").getTime(), 5, always, dayOf);
    expect(r.events[0]).toMatchObject({ log: { day: "2026-12-28" } });
  });
});

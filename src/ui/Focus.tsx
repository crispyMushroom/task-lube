import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ActionInput } from "../core/actions";
import { fmtDay } from "../core/dates";
import { DEFAULT_BREAK_MINUTES, DEFAULT_FOCUS_MINUTES, fmtMinutes, isOpen, parseDuration, type Data, type Task } from "../core/model";
import { loggedOn } from "../core/stats";
import { projectName, Section } from "./common";
import { go, useTaskLube } from "./context";
import {
  advance,
  fmtClock,
  idleState,
  isPaused,
  pause,
  remainingMs,
  resume,
  sessionsToday,
  startFocus,
  stop,
  type FocusEvent,
  type FocusState,
} from "./timer";

/*
 * Focus timer (pomodoro). The timer's state lives in this browser only (localStorage), so a reload
 * or another tab picks it up where it was. Time goes into the data only when it's logged to a
 * task (the `logTime` action). Lengths are settings, so they're the same on every device.
 */

const FOCUS_KEY = "tasklube.focus";
const FOCUS_CHOICES = [10, 15, 25, 45, 50];
const BREAK_CHOICES = [5, 10, 15];
/** Chime and notify only if the app noticed the end this soon (not when reopened much later). */
const ALERT_WITHIN = 60000;

function readState(): FocusState | null {
  try {
    const v = localStorage.getItem(FOCUS_KEY);
    return v ? (JSON.parse(v) as FocusState) : null;
  } catch {
    return null;
  }
}

class FocusStore {
  state: FocusState = readState() ?? idleState();
  private listeners = new Set<() => void>();
  constructor() {
    // Another tab started, paused or finished a session
    window.addEventListener("storage", (e) => {
      if (e.key !== FOCUS_KEY) return;
      this.state = readState() ?? idleState();
      this.listeners.forEach((l) => l());
    });
  }
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  get = () => this.state;
  /** Changes start from what's stored, so two open tabs don't both handle the same ending. */
  update(fn: (s: FocusState) => FocusState) {
    this.state = fn(readState() ?? this.state);
    try {
      localStorage.setItem(FOCUS_KEY, JSON.stringify(this.state));
    } catch {
      /* storage unavailable: the timer still works until the page closes */
    }
    this.listeners.forEach((l) => l());
  }
}

let store: FocusStore | null = null;
function focusStore(): FocusStore {
  return (store ??= new FocusStore());
}

export function useFocus(): FocusState {
  const s = focusStore();
  return useSyncExternalStore(s.subscribe, s.get);
}

/** Current time, ticking every second while `on`. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  return now;
}

export function focusLengths(data: Data): { focus: number; rest: number } {
  return { focus: data.settings.focusMinutes ?? DEFAULT_FOCUS_MINUTES, rest: data.settings.breakMinutes ?? DEFAULT_BREAK_MINUTES };
}

// ---------------------------------------------------------------- sound and notifications

let audio: AudioContext | null = null;

/** Create the audio context during a tap, so browsers allow the chime later. */
function primeAudio() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    audio ??= new Ctx();
    if (audio.state === "suspended") void audio.resume();
  } catch {
    /* no sound available */
  }
}

function chime() {
  try {
    if (audio) {
      const t0 = audio.currentTime;
      for (const [freq, at] of [
        [660, 0],
        [880, 0.22],
      ]) {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0 + at);
        gain.gain.exponentialRampToValueAtTime(0.2, t0 + at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.8);
        osc.connect(gain).connect(audio.destination);
        osc.start(t0 + at);
        osc.stop(t0 + at + 0.85);
      }
    }
  } catch {
    /* ignore */
  }
  navigator.vibrate?.([200, 100, 200]);
}

function notify(title: string, body: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted" || document.visibilityState === "visible") return;
  const opts = { body, tag: "tasklube-focus", icon: "./icon-192.png" };
  // Phones only show notifications through the service worker
  const viaWorker = navigator.serviceWorker?.getRegistration().then((r) => (r ? r.showNotification(title, opts).then(() => true) : false));
  void Promise.resolve(viaWorker)
    .catch(() => false)
    .then((shown) => {
      if (!shown) new Notification(title, opts);
    })
    .catch(() => {
      /* notifications unavailable */
    });
}

// ---------------------------------------------------------------- driver

/**
 * Runs the timer from the app shell, whatever tab is open: finishes phases when their time is up,
 * logs finished sessions to their task, chimes, and shows the time left in the tab title.
 */
export function useFocusDriver(data: Data, dispatch: (a: ActionInput) => void) {
  const s = useFocus();
  const dataRef = useRef(data);
  dataRef.current = data;
  const running = s.phase !== "idle" && s.runningSince != null;

  useEffect(() => {
    if (!running) return;
    const check = () => {
      let events: FocusEvent[] = [];
      const d = dataRef.current;
      focusStore().update((cur) => {
        const r = advance(cur, Date.now(), focusLengths(d).rest, (id) => d.tasks.some((t) => t.id === id));
        events = r.events;
        return r.state;
      });
      for (const e of events) {
        if (e.type === "focusDone") {
          if (e.log) dispatch({ type: "logTime", id: e.log.taskId, minutes: e.minutes, day: e.log.day });
          if (e.late < ALERT_WITHIN) {
            chime();
            notify("Focus session done", e.log ? `Logged ${fmtMinutes(e.minutes)}. Break: ${fmtMinutes(focusLengths(d).rest)}.` : `Break: ${fmtMinutes(focusLengths(d).rest)}.`);
          }
        } else if (e.late < ALERT_WITHIN) {
          chime();
          notify("Break's over", "Start the next focus session when you're ready.");
        }
      }
    };
    check();
    const id = window.setInterval(check, 1000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", check);
    };
  }, [running, dispatch]);

  const now = useNow(running);
  useEffect(() => {
    document.title = s.phase === "idle" ? "TaskLube" : `${fmtClock(remainingMs(s, now))} ${s.phase === "focus" ? "Focus" : "Break"}${isPaused(s) ? " (paused)" : ""} · TaskLube`;
  }, [s, now]);
}

/** Start a focus session on a task (from the task popup), or switch the running one to it. */
export function focusOn(task: Task, data: Data) {
  primeAudio();
  focusStore().update((s) => (s.phase === "idle" ? startFocus(s, Date.now(), focusLengths(data).focus, task.id) : { ...s, taskId: task.id }));
  go("focus");
}

// ---------------------------------------------------------------- header pill

/** Time left, shown in the header on other tabs while a session runs or time waits to be logged. */
export function FocusPill() {
  const s = useFocus();
  const now = useNow(s.phase !== "idle" && s.runningSince != null);
  if (s.phase === "idle" && !s.pending) return null;
  const text = s.phase === "idle" ? `Log ${fmtMinutes(s.pending!.minutes)}?` : `${s.phase === "focus" ? "Focus" : "Break"} ${fmtClock(remainingMs(s, now))}${isPaused(s) ? " ‖" : ""}`;
  return (
    <a className={`focus-pill phase-${s.phase}`} href="#/focus">
      {text}
    </a>
  );
}

// ---------------------------------------------------------------- screen

/** Open tasks to pick from: today's, carried over, then by project and the inbox. */
function taskGroups(data: Data, day: string, keep?: string): { label: string; tasks: Task[] }[] {
  const used = new Set<string>();
  const take = (ts: Task[]) => ts.filter((t) => !used.has(t.id) && (used.add(t.id), true));
  const active = new Set(data.projects.filter((p) => p.status === "active").map((p) => p.id));
  const open = data.tasks.filter((t) => (isOpen(t) && (!t.projectId || active.has(t.projectId))) || t.id === keep);
  const byOrder = (a: Task, b: Task) => a.order - b.order;
  const groups = [
    { label: "Planned for today", tasks: take(open.filter((t) => t.scheduled === day).sort(byOrder)) },
    { label: "Carried over", tasks: take(open.filter((t) => t.scheduled && t.scheduled < day).sort((a, b) => a.scheduled!.localeCompare(b.scheduled!))) },
    ...data.projects.map((p) => ({ label: p.name, tasks: take(open.filter((t) => t.projectId === p.id).sort(byOrder)) })),
    { label: "Inbox", tasks: take(open.filter((t) => !t.projectId).sort(byOrder)) },
  ];
  return groups.filter((g) => g.tasks.length);
}

function TaskPicker({ value, onChange, className }: { value?: string; onChange: (id: string | undefined) => void; className?: string }) {
  const { data, day } = useTaskLube();
  return (
    <select className={className} value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">No task (just the timer)</option>
      {taskGroups(data, day, value).map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.tasks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function LengthPicker({ label, value, choices, onChange, className }: { label: string; value: number; choices: number[]; onChange: (m: number) => void; className: string }) {
  const [text, setText] = useState(choices.includes(value) ? "" : fmtMinutes(value));
  return (
    <div className={`field ${className}`}>
      <span className="label">{label}</span>
      <div className="chips-row">
        {choices.map((m) => (
          <button key={m} className={value === m ? "pill is-on" : "pill"} onClick={() => (setText(""), onChange(m))}>
            {fmtMinutes(m)}
          </button>
        ))}
        <input
          className="pill-input"
          placeholder="other"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            const m = parseDuration(text);
            if (m && m <= 240) onChange(m);
          }}
        />
      </div>
    </div>
  );
}

export function Focus() {
  const { data, dispatch, day } = useTaskLube();
  const s = useFocus();
  const running = s.phase !== "idle" && s.runningSince != null;
  const now = useNow(running);
  const { focus, rest } = focusLengths(data);
  const [pendingTask, setPendingTask] = useState<string | undefined>();
  const update = (fn: (s: FocusState) => FocusState) => focusStore().update(fn);
  const title = (id: string) => data.tasks.find((t) => t.id === id)?.title ?? "(deleted task)";

  const left = s.phase === "idle" ? focus * 60000 : remainingMs(s, now);
  const frac = s.phase === "idle" || !s.length ? 0 : 1 - left / s.length;
  const R = 54;
  const C = 2 * Math.PI * R;
  const today = loggedOn(data, day);
  const todayTotal = today.reduce((a, x) => a + x.minutes, 0);
  const done = sessionsToday(s, day);
  const pending = s.pending;
  const pendingTo = pendingTask ?? pending?.taskId ?? s.taskId;

  return (
    <div className="page">
      <div className={`card focus-card phase-${s.phase}`}>
        <div className="focus-phase">{s.phase === "idle" ? (s.breakOver ? "Break's over" : "Ready") : s.phase === "focus" ? "Focus" : "Break"}{isPaused(s) ? " · paused" : ""}</div>
        <div className="focus-ring">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <circle className="ring-track" cx="60" cy="60" r={R} />
            <circle className="ring-fill" cx="60" cy="60" r={R} strokeDasharray={C} strokeDashoffset={C * (1 - frac)} transform="rotate(-90 60 60)" />
          </svg>
          <div className="focus-time" role="timer">
            {fmtClock(left)}
          </div>
        </div>

        <label className="field focus-task-field">
          <span className="label">Working on</span>
          <TaskPicker className="focus-task" value={s.taskId} onChange={(id) => update((cur) => ({ ...cur, taskId: id }))} />
        </label>

        <div className="focus-buttons">
          {s.phase === "idle" && (
            <button
              className="btn primary big"
              onClick={() => {
                primeAudio();
                update((cur) => startFocus(cur, Date.now(), focus, cur.taskId && data.tasks.some((t) => t.id === cur.taskId) ? cur.taskId : undefined));
              }}
            >
              Start focus · {fmtMinutes(focus)}
            </button>
          )}
          {s.phase !== "idle" &&
            (isPaused(s) ? (
              <button className="btn primary" onClick={() => update((cur) => resume(cur, Date.now()))}>
                Resume
              </button>
            ) : (
              <button className="btn" onClick={() => update((cur) => pause(cur, Date.now()))}>
                Pause
              </button>
            ))}
          {s.phase === "focus" && (
            <button className="btn" onClick={() => update((cur) => stop(cur, Date.now()))}>
              Stop
            </button>
          )}
          {s.phase === "break" && (
            <button className="btn" onClick={() => update((cur) => stop(cur, Date.now()))}>
              Skip break
            </button>
          )}
        </div>
        <p className="muted small focus-sub">
          {s.phase === "focus"
            ? `Break after: ${fmtMinutes(rest)}. Stopping early asks whether to log the time so far.`
            : s.phase === "break"
              ? "The next focus session starts when you press Start."
              : "Short sessions count too. You can stop anytime and keep the time."}
          {done ? ` · ${done} focus session${done === 1 ? "" : "s"} today` : ""}
        </p>
      </div>

      {s.logged && (
        <div className="card focus-note">
          <span>
            Logged {fmtMinutes(s.logged.minutes)} to <b>{title(s.logged.taskId)}</b>
            {s.logged.day !== day ? ` for ${fmtDay(s.logged.day)}` : ""}.
          </span>
          <button
            className="btn link"
            onClick={() => {
              const l = s.logged!;
              dispatch({ type: "logTime", id: l.taskId, minutes: -l.minutes, day: l.day });
              update((cur) => ({ ...cur, logged: undefined }));
            }}
          >
            Undo
          </button>
          <button className="icon-btn" aria-label="Dismiss" onClick={() => update((cur) => ({ ...cur, logged: undefined }))}>
            ×
          </button>
        </div>
      )}

      {pending && (
        <div className="card focus-pending">
          <div>
            {fmtMinutes(pending.minutes)} of focus{pending.day !== day ? ` on ${fmtDay(pending.day)}` : ""} not logged yet.
          </div>
          <label className="field">
            <span className="label">Log it to</span>
            <TaskPicker value={pendingTo} onChange={setPendingTask} />
          </label>
          <div className="row">
            <button
              className="btn primary"
              disabled={!pendingTo}
              onClick={() => {
                dispatch({ type: "logTime", id: pendingTo!, minutes: pending.minutes, day: pending.day });
                update((cur) => ({ ...cur, pending: undefined, logged: { minutes: pending.minutes, day: pending.day, taskId: pendingTo! } }));
                setPendingTask(undefined);
              }}
            >
              Log {fmtMinutes(pending.minutes)}
            </button>
            <button
              className="btn"
              onClick={() => {
                update((cur) => ({ ...cur, pending: undefined }));
                setPendingTask(undefined);
              }}
            >
              Don't log
            </button>
          </div>
        </div>
      )}

      <Section title="Lengths">
        <LengthPicker
          className="focus-len-focus"
          label="Focus"
          value={focus}
          choices={FOCUS_CHOICES}
          onChange={(m) => m !== focus && dispatch({ type: "updateSettings", patch: { focusMinutes: m } })}
        />
        <LengthPicker
          className="focus-len-break"
          label="Break"
          value={rest}
          choices={BREAK_CHOICES}
          onChange={(m) => m !== rest && dispatch({ type: "updateSettings", patch: { breakMinutes: m } })}
        />
        <p className="hint">Used from the next session, on all your devices.</p>
        {typeof Notification !== "undefined" && Notification.permission === "default" && (
          <div className="row">
            <button className="btn" onClick={() => void Notification.requestPermission()}>
              Notify me when a session ends
            </button>
            <span className="hint">For when TaskLube is in a background tab.</span>
          </div>
        )}
      </Section>

      <Section title="Logged today" right={todayTotal ? <span className="muted small">{fmtMinutes(todayTotal)}</span> : undefined}>
        {today.length ? (
          today.map(({ task, minutes }) => (
            <div key={task.id} className="line logged-line">
              <span>{task.title}</span>
              <span className="muted small"> · {projectName(data, task.projectId)} · {fmtMinutes(minutes)}</span>
            </div>
          ))
        ) : (
          <p className="empty">Nothing logged today.</p>
        )}
        <p className="hint">The timer is optional. To add time by hand, open a task and use Log time, or enter it when checking the task off.</p>
      </Section>
    </div>
  );
}

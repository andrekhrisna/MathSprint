# Mawari Math Sprint — Agent & Developer Guide

A single-file, offline-first math practice app (`index.html`, vanilla JS, no build step).
Student data lives in `localStorage` under `mawari_math_sprint_v1`. UI text is Indonesian.

## Run & test

- Open `index.html` in a browser. Append `?debug=1` to log every state transition to the console.
- Tests: `node tests/state-machines.test.js` (Playwright + Chromium; uses a fake clock, ~20 s).
  Run them after **any** change to the play loop, tabs, modals, or teacher panel.

## The state machines

All app flow is driven by a few small explicit state machines. Each one has **one owner function**;
never toggle the underlying variables or CSS classes directly.

The current state is mirrored as read-only attributes on `.app-shell`. Use these in tests, CSS, and agents
instead of inspecting DOM classes:

| Attribute         | Values                                                        |
|-------------------|---------------------------------------------------------------|
| `data-play-state` | `idle` · `answering` · `feedback` · `paused` · `stopped`      |
| `data-play-mode`  | `practice` · `exam`                                           |
| `data-tab`        | `tabPlay` · `tabShop` · `tabTeacher` · `tabSettings`          |
| `data-teacher`    | `locked` · `unlocked`                                         |
| `data-modal`      | `none` · `onboarding` · `claim` · `importBackup` · `examResult` |

### 1. Play session — `sendPlay(event)`

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> answering: START / RESTART / EXAM_START
  idle --> stopped: STOP
  answering --> feedback: GRADE (answer or timeout)
  answering --> paused: PAUSE
  answering --> stopped: STOP
  answering --> idle: SUSPEND (left tab)
  answering --> answering: RESTART (tier change) / EXAM_START / EXAM_CANCEL
  feedback --> answering: ADVANCE
  feedback --> idle: SUSPEND (left tab / screen off)
  feedback --> stopped: STOP (or exam finished)
  feedback --> answering: RESTART / EXAM_START / EXAM_CANCEL
  paused --> answering: RESUME / EXAM_START / EXAM_CANCEL
  paused --> stopped: STOP
  stopped --> answering: RESUME / EXAM_START
```

- The transition table is `PLAY_TRANSITIONS`. An event that is not listed for the current state is **ignored**.
  That is the guard, so callers don't need `if (isPaused …)` checks.
- Entry and exit actions (`enterPlayState` / `exitPlayState`) own the side effects:
  - leaving `answering` stops the question timer;
  - leaving `feedback` cancels the scheduled "next question";
  - entering or leaving `paused`/`stopped` shows or hides the overlay and numpad.

  Because of this, a stale timeout can never revive a session that was stopped or left.
- Business rules live in the `request*` commands (`requestPause` checks the 3/day quota, then sends `PAUSE`).
- `canPresentQuestion()` decides if a question may start: Latihan tab active, page visible, profile exists,
  onboarding closed. `resumeQuestionFlow()` is the only way to leave `idle`.
- **Exam mode** (teacher's 5-question verification test) is context (`examState.active`), not a separate state.
  `presentQuestion()` reads from `examState.questionPool`. After the 5th answer, `advanceAfterFeedback()` calls
  `finishVerificationExam()`, which opens the result modal and sends `STOP`.

Intentional behaviours (don't "fix" these without asking the product owner):
- Leaving Latihan and coming back loads a **new** question with no penalty. Re-tapping the active Latihan tab does nothing.
- The question timer keeps running while the phone screen is off (anti-cheat), but **at most one** timeout is
  recorded. The next question waits until the page is visible again.
- Pausing a practice question uses 1 of 3 daily pauses, and resuming loads a new question (combo kept).
  Pausing during an exam is free and reloads the same exam question.
- Changing tier while paused/stopped only saves the tier. It is applied on resume.

### 2. Modals: `openModal(name)` / `closeModal(name?)`

At most one modal is open (`activeModal`). The onboarding modal has two modes set by `openOnboardingModal(mode)`:
- `register` (first run): cannot be dismissed.
- `raiseGrade` (from "Naik Kelas"): has Batal, closes on Escape, and only allows raising the grade.

Closing `claim` clears `pendingClaimRewardId`. Closing `importBackup` clears `pendingImport`. While a modal is open, practice keyboard shortcuts are disabled.

### 3. Teacher panel: `setTeacherUnlocked(bool)`

`locked ⇄ unlocked`. It locks automatically whenever the user leaves the Menu Guru tab, including when the teacher
starts a verification test. Locking clears the PIN inputs.

### 4. Tabs: `switchTab(tabId, { autoStart })`

The only way to change tabs. It locks the teacher panel when leaving it, sends `SUSPEND` when leaving Latihan,
and calls `resumeQuestionFlow()` when entering it (unless `autoStart: false`, used when starting an exam).

### 5. Persisted data: `normalizeState(raw)`

The single place where raw JSON (from `localStorage` or a backup import) becomes a valid `state`. Put schema
defaults and migrations here. `checkDailyReset()` rolls `state.daily` over at local midnight.

**Teacher PIN rules (security):**
- The PIN is a per-device setting. It is stored only in `localStorage` and changed in Menu Guru.
- Backups (download, copy, text box) are built by `serializeBackup()`, which removes `teacherPin`.
  Never use `JSON.stringify(state)` for anything a user can see.
- Restoring a backup goes `requestImport()` → `importBackup` modal (summary + teacher PIN) → `confirmImport()`.
  `confirmImport()` always keeps the device's current PIN, even if the file contains one.

## Conventions

- Keep everything in `index.html`; no build tooling or dependencies at runtime.
- Escape any user/teacher-provided string with `escapeHtml()` before inserting it as HTML.
- New flow → add a state/event to `PLAY_TRANSITIONS`, handle effects in enter/exit, add a test.

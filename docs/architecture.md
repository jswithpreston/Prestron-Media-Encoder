# Architecture

## Three-tier design

The system is split into three tiers. The core library has no terminal dependency and holds
the planning, probing, verification and journal logic. The UI and CLI tiers are not entirely
thin: batch orchestration (the run loop, resume handling, option storage) currently lives in
`src/cli/` (`encode.ts`, `batchRunner.ts`, `resume.ts`) and `src/ui/hooks/useBatch.ts`. Moving
it into core is a refactoring goal, not the current state.

```
┌─────────────────────────────────────────────────────────┐
│  Tier 1: Entry point                                     │
│  src/bin/prestron.ts, src/bin/program.ts                 │
│  – Registers signal handlers                             │
│  – commander program: --version, --help, subcommands     │
│  – No subcommand: TTY → Ink UI (non-TTY → usage error)   │
│  – FFmpeg is detected where needed (exit 3 if missing),  │
│    not in every mode                                     │
└────────────────────┬────────────────────────────────────┘
                     │
        ┌────────────┴────────────┐
        ▼                         ▼
┌───────────────────┐   ┌──────────────────────┐
│  Tier 2a: UI      │   │  Tier 2b: CLI         │
│  src/ui/          │   │  src/cli/             │
│                   │   │                       │
│  Ink / React      │   │  commander sub-cmds   │
│  Presentation +   │   │  Option parsing +     │
│  some batch       │   │  batch orchestration  │
│  orchestration    │   │                       │
│  Screens, hooks,  │   │  scan, analyze,       │
│  components       │   │  encode, verify,      │
│                   │   │  resume, report,      │
│                   │   │  profiles             │
└───────┬───────────┘   └────────┬──────────────┘
        │                        │
        └───────────┬────────────┘
                    ▼
┌───────────────────────────────────────────────────────────┐
│  Tier 3: Core (src/core/)                                  │
│  UI-free; importable and testable without a terminal       │
│                                                            │
│  scanner    – Recursive file discovery, episode parsing    │
│  probe      – ffprobe execution → MediaInfo (zod)          │
│  classifier – movie | series | anime + confidence          │
│  policy     – Pure plan builder → EncodePlan               │
│  ffmpeg     – Capability detection, arg builder, runner    │
│  jobs       – SQLite journal, state machine, recovery      │
│  verify     – 10-step output verification before promote   │
│  naming     – Templates, sanitization, collision handling  │
│  report     – Savings calculation, JSON/CSV/text export    │
└───────────────────────────────────────────────────────────┘
                    │
         ┌──────────┴──────────┐
         ▼                     ▼
   src/platform/         SQLite (node:sqlite)
   XDG, signals,         WAL mode, synchronous=FULL
   terminal caps,        ~/.local/share/prestron/
   USB/TTY detection
```

## Key design principles

### Pure functions for planning and argument building

`src/core/policy/planBuilder.ts` and `src/core/ffmpeg/argBuilder.ts` are pure functions with
no side effects and no I/O. `--dry-run` simply calls these functions and prints their output
without running FFmpeg.

### Dependency injection

Process execution is injected through the `ProcessRunner` interface
(`src/core/ffmpeg/capabilities.ts`); the production implementation is
`src/platform/execaRunner.ts`. Other core modules use `node:fs` and the clock directly; there
are no `FileSystem` or `Clock` interfaces. The journal is abstracted behind `JournalStore`
(`src/core/jobs/journalStore.ts`), and tests use fakes or `:memory:` databases.

This makes the following testable without a real FFmpeg binary:

- FFmpeg capability detection
- Plan building and argument generation (pure functions)
- Job state machine transitions (via the in-memory journal)

### Atomic output

Every encode follows: `encode → .part file → verify (10 checks) → fsync → atomic rename`.
Under normal operation a file with the final name is complete and verified; the `.part`
file is deleted on failure or by startup recovery after a crash.

### Power-cut safe journal

SQLite WAL mode with `synchronous=FULL`. State transitions are committed **before** starting
work and **after** finishing it — a crash leaves the DB in a consistent before/after state,
never mid-transition. Recovery at startup marks interrupted jobs so they can be re-queued.

## Data flow for a single file

```
scan()
  └─ probe(file)            → MediaInfo
       └─ classify(info)    → ClassificationResult
            └─ buildPlan()  → EncodePlan (reasons[], warnings[])
                 └─ buildArgs(plan, caps) → string[]
                      └─ runner.run(args) → ProgressEvent stream
                           └─ verify(part, source) → VerificationResult
                                └─ rename(part → final)
                                     └─ record in DB
```

## Module boundaries

| Module           | May import                                     | Must not import                             |
| ---------------- | ---------------------------------------------- | ------------------------------------------- |
| `src/core/*`     | `node:*`, `zod`, `execa` (via interface)       | `src/ui/*`, `src/cli/*`, `ink`, `commander` |
| `src/cli/*`      | `src/core/*`, `src/platform/*`, `commander`    | `src/ui/*`, `ink`                           |
| `src/ui/*`       | `src/core/*`, `src/platform/*`, `ink`, `react` | `src/cli/*`, `commander`                    |
| `src/platform/*` | `node:*`, `env-paths`                          | `src/core/*`, `src/ui/*`, `src/cli/*`       |
| `src/bin/*`      | everything                                     | —                                           |

## SQLite note

v1 uses `node:sqlite` (built-in since Node 22.5, stable in Node 24+) instead of
`better-sqlite3`. Requires **Node ≥ 22.13** (`engines`).

- On Node 22.5–22.x, `node:sqlite` is behind the `--experimental-sqlite` launch flag
  and emits an `ExperimentalWarning` to stderr before the module loads.
  `src/platform/suppressExperimentalWarning.ts` intercepts exactly that one warning
  before any `import('node:sqlite')` call, preventing the raw text from corrupting
  the Ink UI's terminal output. All other warnings pass through unchanged.
- On Node 23.4+, `node:sqlite` is available without a flag (no warning).
- On Node 24+, it is fully stable (no warning, no flag).

The `JournalStore` interface (`src/core/jobs/journalStore.ts`) keeps the SQLite backend
swappable: tests use `:memory:` databases; a future backend could be swapped in without
touching the batch runners.

WAL mode (`PRAGMA journal_mode=WAL`) and `PRAGMA synchronous=FULL` are applied on every
database open. Both are verified by unit tests in `tests/unit/core/jobs/sqliteJournalStore.test.ts`.

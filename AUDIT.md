# Prestron Media Encoder: Full Project Audit

Date: 2026-12-27. Version audited: `0.1.0-alpha.5`, branch `main`.

## How this audit was done

Six read-only agents each audited one area by reading the code: core pipeline, journal/recovery/resume, CLI/TUI, security/supply chain, tests/docs, and media-type design.

- **Nothing was executed.** `node_modules` is not installed, so the test suite, coverage thresholds, CI and ffmpeg behaviour were never run. Every finding comes from reading code.
- Items marked *unverified* depend on runtime behaviour (Ink 5 internals, ffmpeg versions, CI) that nobody confirmed.
- Line numbers were accurate when the agents read the code. Re-check them before fixing.
- Several findings were reported independently by more than one agent. They are merged below and marked **(x2)** or **(x3)**.

---

## 1. Executive summary

The architecture is sound: pure `buildArgs`/`buildPlan`, argument-array process spawning (no shell injection), `.part` file then verify then fsync then rename, a SQLite journal with a state machine, and zod-validated probe output. Several things undercut the promises the README makes, especially **resume** and **crash safety**:

1. **Recovery can kill unrelated processes.** `pgrep ffmpeg` kills every ffmpeg the user owns, including Plex/Jellyfin and other Prestron instances. Journal PIDs are signalled with no identity check, so PID reuse is a risk too.
2. **The TUI takes no instance lock**, yet runs recovery. A second session can kill a live encode and delete its `.part` file.
3. **Resume does not really resume.** `prestron resume` is just `encode --yes` with default options, so the original profile/CRF/preset are lost. `optionsJson` and `planJson` are written but never read. An aborted TUI batch is saved as `done`. A fully encoded `.part` in `verifying` state is deleted and re-encoded.
4. **Ctrl-C and quit are unsafe.** The TUI Ctrl-C handler is probably dead code (*unverified*), a stray `q` quits mid-encode, SIGTERM exits 0, and abort races leave job state nondeterministic.
5. **Real inputs can break encodes.** Cover art is re-encoded as HEVC, `mov_text` subtitles fail in Matroska, Dolby Vision is mishandled, and long titles lose the `.mkv` extension.
6. **CI and release are probably broken.** There is only a `bun.lock`, but workflows run `npm ci`. `repository.url` is `"git+"`, which breaks npm provenance.
7. **There is no music or music-video support.** The tool is video-only at every layer (probe throws on no video stream, profile codec is `z.literal("libx265")`, audio is always `-c:a copy`). A design is in section 5.

### Top 12 priorities

| # | Action | Findings |
|---|---|---|
| 1 | Delete the `pgrep ffmpeg` mass-kill; verify PID identity (cmdline + start time) before any kill | SEC-H1/H2, JR-C1, JR-H3 |
| 2 | One shared `BatchRunner` used by CLI and TUI; take the instance lock before recovery everywhere; release in `finally` and on `exit` | JR-C2, JR-H1, JR-H7, UI-H9 |
| 3 | Fix signal handling: await ffmpeg exit before unlink/transition, deterministic `interrupted`, exit 130/143, two-stage Ctrl-C | JR-H4, UI-C1, UI-M2 |
| 4 | Make resume real: read `optionsJson`/`planJson`, detect source/plan changes, re-verify and promote an intact `.part`, retry cap, `status` command | JR-H5/H6/M4, UI-H1 |
| 5 | Stream-aware ffmpeg mapping: skip `attached_pic`, convert `mov_text`, drop unsupported streams | CORE-H1/H2 |
| 6 | HDR/Dolby Vision strategy: copy or refuse DV P5, inject `master-display`/`max-cll` | CORE-H3 |
| 7 | Fix naming: truncate the stem not the extension, detect output collisions, sanitise control chars and reserved names | CORE-H4, SEC-M1/M2 |
| 8 | Fix CI/release: commit `package-lock.json` (or move to bun), correct `repository.url`, least-privilege permissions, SHA-pin actions, npm Trusted Publishing | SEC-H3/H4/M6 |
| 9 | Add the media-kind picker and presets (anime, series, movies, music, music videos) | Section 5 |
| 10 | Harden the journal: `busy_timeout`, `BEGIN IMMEDIATE`, `foreign_keys=ON`, `user_version` migrations, verified WAL | JR-M1/M2/M3 |
| 11 | Make docs match code: `verify` command, `--quiet`/`--no-banner`/`--redact-paths`, Node version, CHANGELOG, roadmap | DOC-* |
| 12 | Test the orchestration (`encode.ts`, `resume.ts`, `bin/prestron.ts`, `useBatch.ts`), enable e2e and integration in CI | TEST-* |

---

## 2. Findings by area

Prefix key: **CORE** = encode pipeline, **JR** = journal/recovery/resume, **UI** = CLI/TUI, **SEC** = security/supply chain, **DOC/TEST** = tests and docs.

### 2.1 Critical

| ID | Location | Finding | Fix |
|---|---|---|---|
| JR-C1 **(x3)** | `src/core/jobs/recovery.ts:77-92,185-193` | Step 5 runs `pgrep ffmpeg` and SIGTERM/SIGKILLs every PID not recorded for this root: Plex/Jellyfin transcodes, HandBrake, a second Prestron instance on another folder, manual encodes. Runs on every `encode`, `resume`, and TUI scan (`useBatch.ts:159`). | Remove the scan. Kill only journal PIDs after confirming `/proc/<pid>/cmdline` contains this job's `.part` path and the start time matches. Optionally spawn ffmpeg in its own process group and record the pgid. |
| JR-C2 | `src/ui/hooks/useBatch.ts:147-175,286-373`; lock only at `src/cli/encode.ts:273` | The TUI never takes the instance lock, but calls `recoverFolder`. A second TUI/`resume`/`encode` treats the first instance's `encoding` jobs as crashed: SIGTERMs ffmpeg, unlinks `.part`, resets rows to pending. | Take the lock before recovery in every entry point. Never run recovery without it. |

### 2.2 High

| ID | Location | Finding | Fix |
|---|---|---|---|
| JR-H1 | `src/cli/encode.ts:282,379,625`; `src/platform/signals.ts:71-105` | Lock release is registered only for signal handlers. No `exit`/`beforeExit` handler, so `process.exit(4)`, `process.exit(1)` and normal returns leave the lock file behind. Stale-PID detection then decides (see JR-H2). | `try/finally { lock.release() }` plus a synchronous `process.on("exit")` handler. |
| JR-H2 | `src/core/jobs/instanceLock.ts:59-108` | PID reuse makes a stale lock look held forever. Two reclaimers can each unlink the other's fresh lock, so both hold it. The lock file is created empty and the PID written separately. Key is `resolve(path)`, not `realpath`, so symlinks and parent/child folders get different locks but share `Prestron-Encoded/`. Lives under `xdg.log`. | Use a lease (`root, pid, start_time, heartbeat_at`) taken with `BEGIN IMMEDIATE`, or a lockfile library with mtime heartbeat. Write the PID to a temp file then `link`/`rename`. Key on `realpath`. Mode `0700`/`0600`. |
| JR-H3 **(x2)** | `recovery.ts:32-70,107-121`; `sqliteJournalStore.ts:218-230`; `runner.ts:80` | Journal PIDs are signalled with no identity check. `resetJobToPending` never clears `ffmpeg_pid`. `knownPids` includes PIDs from `done` jobs. `onChildStart` can store pid `0`. `terminatePid` always returns true even if the process survives. | Verify cmdline + start time. Clear `ffmpeg_pid` on every transition out of `encoding`/`verifying`. Return the real outcome. |
| JR-H4 | `src/cli/encode.ts:446-463,510`; `src/core/ffmpeg/runner.ts:83-93`; `signals.ts:71-105` | The cleanup callback aborts, then unlinks `.part` while ffmpeg may still be writing, then `process.exit(130)` runs before the SIGKILL timer. The main loop's `encoding→failed` races the `encoding→interrupted` transition, so the final state is nondeterministic. The TUI registers no cleanup at all. | Make abort return a promise that resolves after the child exits. Cleanup awaits it, then unlinks and transitions. Add an `interrupted` flag so the loop does not mark the job failed. Share one runner between CLI and TUI. |
| JR-H5 | `encode.ts:393-404`; `useBatch.ts:331-342` | `findJobBySourcePath` is a global lookup by path only. `source_size`, `source_mtime_ms` and `plan_json` are write-only. A job marked `done` for a source that was later replaced is treated as encoded. A changed profile is ignored for existing jobs. Rows are not re-parented to the new batch. | Compare `(size, mtime)` and a plan fingerprint on lookup. On mismatch mark the old job `superseded`, create a new job, update `plan_json`. |
| JR-H6 **(x3)** | `src/cli/resume.ts:23-33`; `encode.ts:314` | `resume` is `encode <path> --yes` with only ffmpeg paths and `--verbose`. `batches.options_json` is stored but never read. Resuming a `--profile anime --crf 20` batch silently re-plans with `auto`. | Load the active batch (or batch id) and use its stored options. Warn and require an explicit flag on conflict. |
| JR-H7 | `src/cli/encode.ts:465-604`; `useBatch.ts:373,444` | The per-file loop is `try/finally` with no `catch`. A throw from `verifyOutput`, `mkdir`, `rename`, `stat` or `transitionJobState` leaves the job in `encoding`/`verifying`, the batch `active`, and the lock leaked. Contradicts "isolated failures" in `docs/recovery.md:11`. | Wrap each iteration in `try/catch` that records `failed`. Treat `StateTransitionError` as "someone else owns this job" and skip. |
| UI-C1 | `src/ui/index.ts:16`; `App.tsx:903-930`; `SessionInput.tsx:65` | Ink 5 defaults to `exitOnCtrlC: true`, so the two-stage Ctrl-C logic is probably dead code *(unverified)*. The UI can vanish while the encode loop and ffmpeg keep running. No handler reads the `y` key for the "Cancel? (y/N)" prompt (`App.tsx:957-968`). | `render(..., { exitOnCtrlC: false })`. Add a `useInput` y/N/Esc handler. Cancel path: abort, await loop, then quit. |
| UI-H1 | `useBatch.ts:527-534` | `finalFiles = state.files` is a stale closure, and `signal.aborted` is never checked. An aborted batch is saved as `done`. `getActiveBatch` returns only `active` batches, so `/resume` finds nothing. Failed batches are recorded as `done`, not `partial`. | Track results in a local array. Leave `active` on abort, `partial` on failure, `done` otherwise. |
| UI-H2 | `useBatch.ts:417-435,328,373,484` | Abort marks the in-flight job `failed` (CLI uses `interrupted`). Any throw skips `store.close()` and leaves the phase stuck at "encoding". | try/catch/finally per iteration. Close the store in `finally`. Distinguish abort from failure. |
| UI-H3 | `App.tsx:305,568` | `void startEncoding(...).then(...)` has no `.catch`. A rejection hits `unhandledRejection` (`signals.ts:100-106`) and the process exits 1 with no results. | Catch, set `phase="error"`, log, keep the session alive. |
| UI-H4 | `App.tsx:305-322` | The `.then` callback maps `batchState.files` captured at confirm time, so the post-encode Results table shows every file as pending/skipped with no sizes. | Read final state via a ref or return `BatchFile[]` from `startEncoding`. |
| UI-H5 | `App.tsx:1003-1009`; `useBatch.ts:250` | Settings `onSave` only calls `setSettings`. Plans are rebuilt only in `applyProfile`. The user sets CRF 18, sees "Settings updated", encodes with the old plan. | Call `applyProfile(currentProfile, ffmpegCaps)` after saving. |
| UI-H6 | `SessionInput.tsx:71-74`; `App.tsx:139,1086` | A bare `q` on empty input calls `onQuit` with no `isEncoding` check, and `quit()` never calls `abort()`. An accidental `q` during an encode closes the UI and orphans the encode. | Honour `q` only when idle. Make `quit()` abort and await. |
| UI-H7 | `src/bin/prestron.ts:88-98` | `prestron --help`/`-h` with no subcommand launches the TUI on a TTY. | Route `-h/--help` to commander. |
| UI-H8 **(x2)** | `prestron.ts:89-121` | `hasSubCommand` matches any arg, so a folder named `scan`/`report`/`encode` is misread. `pathArg` can pick up a flag value (`--ffmpeg-path /usr/bin/ffmpeg`). Only stdout TTY is checked, and Ink throws on non-TTY stdin *(unverified)*. `verify` is in `subCommands` but has no commander command. | Let commander parse everything with the TUI as the default command. Require stdin and stdout TTY. Register or drop `verify`. |
| UI-H9 | `encode.ts` vs `useBatch.ts` | The pipeline is duplicated and drifted. TUI loses episode info for naming (`parsedEpisode:null`), takes no lock, does no fsync before rename, checks disk per file before `findJob`. | Extract one `runBatch` core (the roadmap already names `src/core/jobs/batchRunner.ts`, which does not exist). |
| CORE-H1 | `src/core/ffmpeg/argBuilder.ts:34-37,52`; `probe/index.ts:348` | `-map 0` maps every video-type stream including `attached_pic` cover art. The global `-c:v libx265 -pix_fmt yuv420p10le` re-encodes a JPEG cover as a 10-bit HEVC stream or fails. The probe takes the first video stream, which can be the cover, so width/height/codec/bitrate come from the wrong stream. Verify checks only the first video stream, so it will not catch it. | Skip `disposition.attached_pic` in the probe. Map explicitly: `-map 0:V:0 -map 0:a -map 0:s? -map 0:t?`. `-c:v:0` for the encoder, `-c:v:N copy` for the rest. |
| CORE-H2 | `argBuilder.ts:45-47`; `probe/index.ts:157-166` | `-c:s copy` of `mov_text` (MP4) into Matroska fails at header write. TS `dvb_teletext`/`dvb_subtitle` fail the same way *(error text unverified)*. Whole MP4/TS libraries fail after the plan is accepted. | Per-stream codec choice: `mov_text` to `srt`/`ass`. Drop unsupported streams with a warning. Add a container-compatibility check at plan/dry-run time. |
| CORE-H3 | `policy/planBuilder.ts:143-148`; `argBuilder.ts:52-56`; `verify/index.ts:137` | Dolby Vision is detected but only warned about. libx265 drops the RPU. DV Profile 5 has no HDR10 base layer, so it re-encodes into a wrong-colour file. No `master-display`/`max-cll` x265 params from probed side data. HDR10+ not detected. The warning text claims colour signalling is preserved *(unverified for the user's ffmpeg)*. | Force `videoAction: "copy"` or refuse DV P5; loud warning for P7/P8. Parse the DOVI profile. Read mastering-display and content-light side data and emit `master-display`/`max-cll`/`hdr10-opt=1`. Detect HDR10+. Offer a tone-map option. |
| CORE-H4 **(x2)** | `naming/index.ts:200-222,337`; `encode.ts:570`; `useBatch.ts:484` | `sanitizeFilename` runs on the whole name including `.mkv` and cuts to 200 bytes, so long names lose the extension. `rename()` overwrites on POSIX. Two sources can map to the same output name (duplicate episodes, specials with `season=0` falling to a title tag), and the `.part` collides too. The exists check runs before the encode. | Truncate the stem, then append the extension. Detect duplicate `outputFile` across the batch and disambiguate. Check existence (or `link`+`unlink`) just before rename. |
| CORE-H5 | `verify/index.ts:60-163` | Verify checks only the first video stream. No attachment check (ASS fonts), no per-stream codec/language comparison (counts only), no output-larger-than-source guard. Rotated sources fail with `resolution-mismatch` because ffmpeg autorotate swaps dimensions while the probe stores the stored ones. | `-noautorotate` or compare with rotation applied. Add attachment count, per-stream language/codec checks, and a size-grew guard. |
| SEC-H1 **(x3)** | `recovery.ts:77-92,185-193` | Same as JR-C1. | See JR-C1. |
| SEC-H2 | `recovery.ts:119-120,32-70` | Same as JR-H3. | See JR-H3. |
| SEC-H3 **(x2)** | `.github/workflows/ci.yml:37-41,52,126`; `release.yml:149-162` | Only `bun.lock` is tracked. CI and release run `npm ci` and `cache: npm`, which need a `package-lock.json`. CI and release are probably broken *(unverified, not run)*. Non-reproducible installs are also a supply-chain risk. | Commit `package-lock.json`, or switch the workflows to `bun install --frozen-lockfile`. |
| SEC-H4 **(x2)** | `package.json:41-47` | `repository.url` is `"git+"`. `npm publish --provenance` (`release.yml:197-198`) checks it against the OIDC claim, so provenance will fail or be wrong. Owner name also differs across files (`jswithpreston` vs `Prestoncash`). | `git+https://github.com/<owner>/Prestron-Media-Encoder.git`. Pick one owner. |
| DOC-H1 | `README.md:175`; `src/bin/prestron.ts:89` | `prestron verify` is documented and listed in `subCommands` but not implemented. It falls through to "unknown command". | Implement it with `core/verify`, or remove it from the docs and list. |
| DOC-H2 | `README.md:199-205`; `src/cli/encode.ts:118` | Documented `--quiet`, `--no-banner`, `--redact-paths` do not exist. `--no-mouse` is only string-matched in `bin/prestron.ts`, so subcommands reject it. `--json` works only with `encode --dry-run`. `--profile`/`--crf`/`--preset` exist only on `encode`. | Implement or correct the table. Add a test that checks every documented flag against `--help`. |
| TEST-H1 | `tests/e2e/pty-terminal-restoration.test.ts`; `vitest.e2e.config.ts` | The e2e suite is effectively disabled. It imports `node-pty` (undeclared) inside try/catch and runs as `describe.skipIf(!pty)`. No `test:e2e` script, no CI job, and it needs `dist/`. Terminal restoration is a stated safety goal. | Declare `node-pty` as an optional devDependency, add a script, run it in CI after the build. |
| TEST-H2 | `tests/integration/pipeline.test.ts:151-160,198+` | Integration tests `return` inside each `it` when ffmpeg is missing, so they report green instead of skipped. One test asserts only `typeof skipAll === "boolean"`. | `describe.skipIf`/`it.skipIf`, and fail hard in CI via an env flag. |

### 2.3 Medium

| ID | Location | Finding | Fix |
|---|---|---|---|
| JR-M1 | `sqliteJournalStore.ts:111-112,241` | No `busy_timeout`. `BEGIN` is deferred, so a read-then-write upgrade can fail immediately with `SQLITE_BUSY`. The TUI opens several connections in one process. `REFERENCES` clauses are unenforced (`foreign_keys` off). | `PRAGMA busy_timeout=5000`, `BEGIN IMMEDIATE` for writes, `PRAGMA foreign_keys=ON`. |
| JR-M2 | `sqliteJournalStore.ts:37-101` | No schema versioning. Only `CREATE TABLE IF NOT EXISTS`, no `user_version`, and the state `CHECK` constraints cannot be altered in place. Adding `paused`/`superseded` or a column breaks existing DBs. | `user_version` plus ordered migrations in a transaction, with a backup of `journal.db`. |
| JR-M3 **(x3)** | `sqliteJournalStore.ts:38-39`; `bin/prestron.ts:8-10`; `package.json` | `PRAGMA journal_mode=WAL` result is unchecked. It silently falls back to `delete` on NFS/SMB/some FUSE mounts, so the "WAL + synchronous=FULL" claim may be false. `node:sqlite` is experimental and its warning is suppressed. `engines >=22` includes 22.0-22.4 (no `node:sqlite`) and, per the docs agent, probably 22.5-22.12 (needs a flag; *unverified*). | Assert pragma results at open. Set `engines` to `>=22.13` (verify the real baseline). Clear error if `node:sqlite` fails to load. Keep `JournalStore` as the escape hatch to `better-sqlite3`. |
| JR-M4 | `recovery.ts:171-181`; `sqliteJournalStore.ts:218-230` | `failed` is reset to `pending` with `attempts+1` on every startup. A deterministic failure is re-encoded at full cost on every launch. `attempts` is never compared to a limit. `resetJobToPending` is not state-guarded and can reset a live `encoding` row. | `max_attempts`, a `failed_permanent` state, `resume --retry-failed`, guarded transitions. |
| JR-M5 **(x2)** | `recovery.ts:115,195-238` | Deletes every `*.part` in any `Prestron-Encoded` dir under the root with no ownership check. `partPath = job.outputPath + ".part"` comes from the DB, so a tampered DB could unlink arbitrary `*.part` paths. | Delete only `.part` files belonging to non-running jobs of this root, verified to sit under that root. |
| JR-M6 | `encode.ts:406-420`; `useBatch.ts:344-362`; `recovery.ts:156-162` | Any non-empty file at the output path is marked `done` unverified. `docs/architecture.md:81-83` claims a file with the final name is always complete and verified. False for these paths. | Record `output_size` at promotion. On skip, check size against the journal and re-run a light ffprobe duration check. |
| JR-M7 | `useBatch.ts:484,493-520` vs `encode.ts:561-586` | The TUI promote path has no fsync (file or directory). History is recorded before `done`. | One shared `promote()` helper: fsync file, rename, fsync dir. Record a `promoting` marker. |
| JR-M8 | `encode.ts:607-612`; `useBatch.ts:530-538`; `sqliteJournalStore.ts:139-147` | Batch status is finalised only on the happy path. `partial` batches are never `active`, so the resume banner never appears for them. `getActiveBatch` returns only the newest active batch per root. `updateBatch` uses `COALESCE`, so values cannot be cleared. | Compute batch status from job rows at end of run and on recovery. |
| JR-M9 | `useBatch.ts:157-168` | The TUI scan phase calls `recoverFolder` (destructive) for every folder browsed, even if the user just opens it and quits. | Split read-only `inspect` from mutating `recover`. Mutate only after the user confirms. |
| UI-M1 | `bin/prestron.ts:77-86`; `encode.ts:125`; `analyze.ts:38`; `resume.ts:16` | `PRESTRON_FFMPEG ?? flag`: env beats flag. Subcommands ignore the env var and default to literal `"ffmpeg"`. | Resolve once: flag, env, config, default. |
| UI-M2 | `signals.ts:77-89` | SIGTERM and SIGHUP exit 0, so schedulers read a cancel as success. A second SIGINT during cleanup is ignored. | 143/129, and a force-quit on the second signal. |
| UI-M3 | `encode.ts:118,487,522` | `--json` only works with `--dry-run`. A real `--yes --json` run prints text mixed with `\r` progress. `scan` has no `--json`. No `--quiet`. | NDJSON events on stdout, logs on stderr. |
| UI-M4 | `encode.ts:485-488` | `\r` progress rewrites on every update even when piped or logged. | Non-TTY: one line per 5-10% or per file. |
| UI-M5 | `encode.ts:336-340,356,374,620` | Savings total includes skipped and failed files. Probe failures are logged but not counted, so the exit code can be 0. Disk check uses only the first plan's output dir. | Compute savings from files actually done. Count probe failures. Check each output dir. |
| UI-M7 | `App.tsx:580-644`; `SlashPalette.tsx:43` | `/verify` checks only `size > 0` and prints "Valid output". The palette says "Re-verify files". | Call `core/verify`, or rename the command. |
| UI-M8 | `App.tsx:876,334-759` | Unknown slash commands are silently ignored (cast, no `default`). | Validate and suggest. |
| UI-M9 | `App.tsx:153,1064`; `useMouse.ts:109-140` | `mouseActive` requires an open panel, but the palette renders only when no panel is open, so palette mouse never activates. Two effects enable/disable mouse mode and can race. | Single owner of mouse mode. |
| UI-M10 | `SettingsScreen.tsx:107-110,56` | CRF cycles from `null` to 22 and clamps at 0/51; it cannot return to auto. No persistence. | Wrap to `null`. Add a config file. |
| UI-M11 | `planBuilder.ts:28`; `argBuilder.ts:62-64` | Branding ("Encoded by PrestonCash") is on by default with no CLI opt-out, and `-metadata comment=` overwrites the source's comment and `encoding_tool`. | Add `--no-branding`. Set only if absent. |
| UI-M12 | `useBatch.ts:236-243`; `App.tsx:205` | Startup scan errors set `phase:"error"` but no render path shows `batchState.error`. | Render the error. |
| UI-M13 | `App.tsx` (`/scan`, `/calibrate`); `useBatch.ts:158-168` | No in-flight guard on `/scan`. `/calibrate` has no abort and leaves an orphan ffmpeg on quit. `recoveryStore` leaks if `recoverFolder` throws. | Guard, abort support, `try/finally`. |
| CORE-M1 | `probe/index.ts:296-311,368-398`; `verify/index.ts:144` | The `setTimeout` in `probeFile` is never cleared (holds the loop up to 30 s). A timeout does not kill ffprobe. No timeouts on the idet call or the verify decode. `ProcessRunner` implementations pass no timeout. | `clearTimeout` in `finally`. Pass `timeout`/`AbortSignal` to every call. |
| CORE-M2 | `argBuilder.ts:31`; `cli/encode.ts` | `-n` plus a stale `.part` makes ffmpeg exit immediately ("already exists"). Only recovery unlinks stale parts. | Unlink `.part` before each encode. |
| CORE-M3 | `ffmpeg/runner.ts:152-166` | If the signal is already aborted before `runEncode`, the listener never fires and the encode runs to completion. The SIGKILL timer is not cleared on exit and may signal a reused PID *(unverified)*. | Check `signal.aborted` first. Clear the timer. |
| CORE-M4 **(x2)** | `runner.ts:108-113,179-187`; `argBuilder.ts:28-31` | stderr tail bug: `total` is computed once before the `while`, so the loop drops all but the last chunk. No `-nostats`/`-loglevel`, so stderr is mostly `frame=...` lines and the CLI reports a stats line instead of the error. execa buffers fully on top of the manual handlers. | `-nostats -loglevel warning`, `buffer: false`, a correct tail buffer, `StringDecoder`. |
| CORE-M5 | `probe/index.ts:412-420,502-527` | MKV stream bitrates are usually missing. Video bitrate then equals container bitrate, which inflates bpp, shifts heuristic buckets, and makes `nonVideoSizeBytes` about 0, overstating savings. | Read `BPS`/`NUMBER_OF_BYTES` tags or sum packet sizes. Estimate audio from channel count. |
| CORE-M6 | `classifier/index.ts:81,117`; `scanner/episodeParser.ts` (`matchNxNN`) | `\d{1,2}x\d{1,4}` matches resolutions: "Movie.1920x1080" parses as S20E1080 and is named that way. | Word boundaries, 2-3 digit episode cap, a "not a resolution" guard, tests. |
| CORE-M7 | `classifier/index.ts:81-92,184-191` | Any Japanese-audio file gets +0.6 anime (live-action too). The anime-numbering bonus fires for any non-SxxExx/NxNN episode. The no-season-folder +0.2 movie bonus applies to every file outside season folders. Language compare is case-sensitive. | Lower-case languages, require extra anime signals, condition the movie bonus on `ep === null`. |
| CORE-M8 | `scanner/index.ts:397-416,447-450,497,508-528` | Directories named `specials`, `shorts`, `scenes`, `interviews`, `extras` are ignored silently. `.m2ts/.mpg/.mpeg/.flv/.vob/.ogm/.3gp` not scanned. Symlinked roots skipped. `.ts` collides with TypeScript. AppleDouble `._x.mkv` not excluded. `localeCompare` without `numeric:true` sorts E10 before E2. Duplicate key has no parent-dir scope. | Configurable ignore list and extensions, show skipped counts, numeric sort. |
| CORE-M9 | `planBuilder.ts:105-130`; `profiles.ts:213-222`; `argBuilder.ts:52-56` | `crfOverride` is not validated (NaN/negative/99 reach `-crf`). Preset list duplicated instead of using `PRESETS`. `pixFmt` hard-coded `yuv420p10le` (silently downsamples 4:2:2/4:4:4). Interlaced sources re-encoded progressive with no warning. No "skip if estimated ratio >= 1". | Re-parse with `ProfileSchema` after overrides. Use the source pix_fmt family. Add deinterlace and a skip rule. |
| CORE-M11 | `ffmpeg/diskSpace.ts:413-420` | `mkdir` outside the `try`, so a read-only source dir throws. It creates `Prestron-Encoded` even on a dry-run. Requires `source * 1.1`, ignoring queued jobs. | Wrap `mkdir`, use `statfs` on the nearest existing ancestor, size from the estimate. |
| CORE-M12 | `ffmpeg/capabilities.ts:337-349` | `parseVersion` rejects date-based git builds (`ffmpeg version 2024-05-01-git-...`). libx265 10-bit support is never checked. | Treat date-based git builds as modern. Check supported pix_fmts. |
| SEC-M1 **(x3)** | `naming/index.ts:36-61,168-170` | 200-byte truncation drops the `.mkv` extension (same as CORE-H4). | See CORE-H4. |
| SEC-M2 | `naming/index.ts:36-61,134-141`; `planBuilder.ts:159-165` | Sanitising strips `/ \ : * ? " < > |` (blocks `../`) but not NUL/control chars, Windows reserved names, trailing dots, or names that collapse to empty/`..`. Titles come from untrusted container tags. SECURITY.md says "Output paths are validated"; nothing validates them. | Strip `[\x00-\x1f]`, reject empty/`.`/`..`, handle reserved names, assert `resolve(outputDir, name)` stays inside `outputDir`. |
| SEC-M3 | `bin/prestron.ts:77-87`; `journalDb.ts:12`; `encode.ts:541` | `PRESTRON_FFMPEG`/`PRESTRON_FFPROBE` pick the executable and beat flags. `PRESTRON_DB_PATH` redirects the journal. `PRESTRON_INJECT_VERIFY_FAILURE` is a test hook shipped in production. | Flags override env. Gate the hook behind `NODE_ENV=test`. Validate the binary path. |
| SEC-M4 | `instanceLock.ts:59-108`; `platform/xdg.ts` | Same lock races as JR-H2. XDG data/lock dirs created with default permissions, and the journal holds users' media paths. | Dirs `0700`, DB `0600`. |
| SEC-M6 | `ci.yml`; `release.yml:192-200` | No top-level `permissions:` in `ci.yml`. Actions are tag-pinned, not SHA-pinned. Release uses a long-lived `NPM_TOKEN` although `id-token: write` is granted. No `environment:` protection and no check that the tag is on `main`/CI passed. `${{ github.ref_name }}` is interpolated into `run:` (low risk, tag-triggered only). `npm audit` is `continue-on-error`, so it never gates. | `permissions: contents: read`, SHA-pin plus Dependabot, npm Trusted Publishing, protected environment, `env:` for ref name, enforce audit. |
| SEC-M7 | `tests/e2e/pty-terminal-restoration.test.ts:24` | `node-pty` is imported but undeclared. | Optional devDependency only. Never a runtime dependency. |
| SEC-M8 | `package.json` | `@eslint/js` used by `eslint.config.ts` but undeclared. `ora`, `cli-progress`, `@inkjs/ui` (+ `@types/cli-progress`) are runtime dependencies but unused in `src`. `@changesets/cli` is configured but not installed and has no scripts. commitlint is configured but not enforced by any hook or CI. | Declare/remove. Add the changeset scripts and a commitlint check. |
| DOC-M1 | `argBuilder.ts:11` vs `README.md:48,308` | Branding casing differs: `PrestonCash` vs `Prestoncash`. | Pick one. |
| DOC-M3 | `CONTRIBUTING.md:9,16,64` | Says Node `>= 20` (wrong; the code needs Node 22+). Refers to `.nvmrc` and `.kiro/specs/prestron/tasks.md`, neither exists. Clones from `Prestoncash/...` while badges use `jswithpreston/...`. | Fix, add `.nvmrc`. |
| DOC-M4 | `CHANGELOG.md`; `README` banner | Changelog lists only three M0 bullets while the code has analyze, estimation, journal, sample runner and TUI. Claims Changesets but `.changeset/` has only `config.json`. README banner says `v0.1.0`; real version `0.1.0-alpha.5`. | Update. |
| DOC-M5 | `docs/roadmap.md` | Lists sample encodes and automatic CRF calibration as v2, but `sampleRunner.ts` and `estimation/calibration.ts` exist. References non-existent `batchRunner.ts`. | Update. |
| DOC-M6 | `docs/architecture.md` | Says logic lives only in core, but `useBatch.ts` (~550 lines) and `encode.ts` (~640 lines) hold orchestration. Lists `FileSystem` and `Clock` DI interfaces (not found). Says ffmpeg is detected in every mode (it is not). | Rewrite the affected sections. |
| DOC-M7 | `README.md` "Safety guarantees" | "Disk space is checked before every file": code does one aggregate check. "ffmpeg 4.4 or newer" vs `manual-testing.md` 6.1.1. The exit-code-3 install-hint claim is unverified. | Align. |
| TEST-M9 | `vitest.config.ts` | Includes only `tests/unit/**`. Coverage covers `src/core/**` only, so `cli/`, `platform/`, `ui/`, `bin/` are invisible. 85/85/75/85 thresholds never measured. `test:coverage` probably not run in CI *(unverified)*. | Widen coverage, enforce in CI. |

### 2.4 Low

- **JR-L1** `recovery.ts:119-150`: duplicate logic; refactor to one path.
- **JR-L4** `getCachedProbe` writes on a read path and swallows JSON errors. Cache rows are never pruned. The `probe_cache` index is redundant with the PK.
- **JR-L5** `docs/recovery.md`: "never corrupt" is only partly true. The `-nostdin -n -i` claim is unverified. Step 4 "Re-verify done outputs" only checks `size > 0`. Recovery does not run for `scan`/`analyze`/`report`. The startup screen shows a banner, not an offer to resume.
- **UI-L1** `-v` is global `--version`, colliding with the usual `--verbose`.
- **UI-L2** `process.exit()` is called from deep inside commands (`encode.ts:132,150,158,279,379,625`), skipping `finally` and flushes. Use typed errors mapped to exit codes in one place.
- **UI-L3** Exit codes only partly documented. Commander usage errors exit 1; "No batch found" exits 1.
- **UI-L4** `report --format` has no validation; invalid values silently become text. `--db` exists on `report` but not `encode`/`resume`.
- **UI-L5** `parentDir.split("/")` (`encode.ts:210,344`) is not Windows-safe. Windows is unsupported but undocumented.
- **UI-L6** Accessibility: hard-coded glyphs `█ ░ │ ▶ ✔ ✘ ⊘ ↑ ↓` with no ASCII fallback. `NO_COLOR` honoured by chalk but `hasColor` used only in the banner. Single blue/cyan selection marker.
- **UI-L7** Fixed 8-row panels. `padEnd(28).slice(0,28)` truncates without ellipsis and mis-measures CJK (the project already depends on `string-width`).
- **UI-L8** `SessionInput` claims cursor editing but has no left/right/home/end/word-delete. Backspace removes UTF-16 units, breaking emoji.
- **UI-L10** Probably dead UI: `GuidedFlow`, `EncodingScreen`, `ResultsScreen`, `StartupScreen`, `ProfilePicker`, `FileChecklist`, `PlanReview` are not imported by `App.tsx` (*unverified*). Wire in or delete.
- **UI-L12** `execaRunner` is copy-pasted in about six files (`prestron.ts`, `encode.ts`, `analyze.ts`, `getCapabilities.ts`, `App.tsx`, `useBatch.ts`) with no timeouts.
- **UI-L13** The TUI forces profile `series` and cannot select `auto`, though the CLI default is `auto`.
- **UI-L14** Missing flags: `--output-dir`, `--naming-template`, `--no-branding`, `--include/--exclude`, `--limit`, `--fail-fast`.
- **CORE-L1** Source duration 0/missing makes `duration-mismatch` always fail (`verify/index.ts:129-134`).
- **CORE-L2** Any non-empty decode stderr fails verify and discards a multi-hour encode (`verify/index.ts:158`). The full decode roughly doubles verify time.
- **CORE-L3** HDR check tests only `isHdr`, not primaries/matrix/bit depth.
- **CORE-L5** `{year}` comes only from container tags, never from "Title (2019)" in the filename. Container `title` tags are often release strings. Specials fall to the movie template.
- **CORE-L6** `progressParser` relies on `out_time_ms`; `percentDone` ignores start-time offsets.
- **CORE-L8** Probe cache keyed by path/size/mtime only, with no ffprobe-version/schema column.
- **CORE-L9** `calibration.ts`: `confidence` is `"learned"` even with 0 samples. History is not filtered by CRF/preset though the heuristic baseline assumes CRF 21.
- **CORE-L12 / SEC-L1** ffprobe/ffmpeg get the path as a positional argument. Resolve to absolute, use `file:`/`--`, and add `-protocol_whitelist file` to guard against disguised HLS/concat playlists *(exposure unverified)*.
- **SEC-L2** Symlinked root/output dir is followed. `rename` overwrites a file that appeared in between.
- **SEC-L3** Sample temp file lives in shared `os.tmpdir()` with `-y`. Use the app temp dir at `0700`.
- **SEC-L5** `engines >=22` vs `node:sqlite`; dependency majors behind (`commander`, `zod`, `ink`, `react`, vitest 2/vite 5 dev advisories).
- **SEC-L6** SECURITY.md: "paths validated" and "no network requests" overstate. Support table lists `0.x` while the package is an alpha.
- **SEC-L7** Source maps ship in `dist`. No CODEOWNERS/dependabot. `graphify-out/` untracked and not in `.gitignore`.
- **SEC-L8** LICENSE names "PrestonCash" while `author` is "Munu Preston". No note that ffmpeg/libx265 are invoked, not redistributed.
- **SEC-L9** `tsconfig` lacks `noUnusedLocals`/`noFallthroughCasesInSwitch`/`verbatimModuleSyntax`. `lint` omits `scripts/`. The `tsup` post-processing swallows errors when rewriting `"sqlite"` to `"node:sqlite"`.
- **DOC-L1** `src/server.ts` is a dev web server binding `0.0.0.0:3000` (`npm run dev`) that scans `process.cwd()`. Conflicts with the "no network" claim and has no tests. Delete or bind to localhost.
- **DOC-L2** `docs/manual-testing.md`: `report` default is `text` (`report.ts:22`), not JSON. Step 2 expects profile labels that do not exist.

---

## 3. Coverage gaps

| Module | Risk | Suggested tests |
|---|---|---|
| `src/cli/encode.ts` (~640 lines) | Very high | Run via commander with injected runner/store: exit codes 1/2/3/4, `--crf`/`--preset` validation, `--dry-run --json` schema, failed-file isolation, `partial` batch status |
| `src/cli/resume.ts` | High | Reuses stored `optionsJson`; resumes after a simulated kill |
| `src/bin/prestron.ts` | High | Spawn the built bin: `--version`, unknown command, folder named `scan`, missing ffmpeg gives exit 3 |
| `src/core/jobs/instanceLock.ts` | High | Stale PID reclaim, live PID rejection, double acquire, release on exit |
| `src/ui/hooks/useBatch.ts` (~550 lines) | High | Cancel, failure, disk-full via ink-testing-library or hook tests |
| Disk-full/permission errors (`runner`, `verify`) | High | Fake FS: ENOSPC mid-encode, `.part` cleanup, rename/fsync failure |
| Atomic promote and power-cut recovery | High | Crash injection at `.part` write and rename, then re-run and assert final state |
| `src/ui/screens/*`, most `components/*` | Medium | Render and keystroke tests (only Banner, FilesScreen, SettingsScreen, SlashPalette, ProgressBar covered) |
| `naming` sanitisation | Medium-high | Fuzz `..`, absolute paths, NUL, long names, Unicode/case collisions |
| `argBuilder` HDR/DV/10-bit/cover-art/mov_text variants | Medium-high | Golden-argv snapshots |
| `classifier`/`episodeParser` | Medium | "Movie.1920x1080", live-action Japanese audio |
| `report.ts`, `scan.ts`, `profiles.ts` | Medium | Text/json/csv snapshots, `--output`, `--db` |
| `src/platform/terminal.ts` | Medium | Escape-sequence unit tests, e2e once enabled |
| `src/server.ts` | Low-medium | Smoke test or delete |

Test-quality notes:
- 38 test files, all unit, plus one integration file and one skipped e2e file.
- `signals` and `suppressExperimentalWarning` tests patch `process.emit`/`process.exit`; check teardown.
- The e2e suite uses fixed sleeps and will flake once enabled.
- 12 probe fixtures are good coverage of probe edge cases.

---

## 4. What looks solid

- Pure `buildArgs`/`buildPlan`, and the `.part` then verify then fsync then rename flow (`encode.ts:555-585`).
- No shell execution anywhere; execa with argument arrays.
- Symlinks are not followed in scans; `/` and `\` are neutralised in `sanitizeFilename`, which blocks `../` traversal.
- Zod validation of ffprobe output; a bounded-concurrency batch probe with a cache.
- A compare-and-set `transitionJobState` in the journal.
- Strict TypeScript with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`; `strictTypeChecked` ESLint.

---

## 5. Feature design: media-kind picker and suggestions

### 5.1 Current state

The tool is video-only at every layer:

| Concern | Location |
|---|---|
| `MediaKind = "movie" \| "series" \| "anime" \| "unknown"` | `classifier/index.ts:24` |
| Profile `codec: z.literal("libx265")`, `pixFmt: z.literal("yuv420p10le")`; 4 hard-coded profiles | `policy/profiles.ts:32-87` |
| Kind-to-profile `kindMap` | `planBuilder.ts:172-187` |
| `EncodePlan` has no kind/audio/subtitle/filter/container fields | `planBuilder.ts:122-136` |
| Audio never transcoded: `-c:a copy` | `argBuilder.ts:295-337` |
| Probe throws on no video stream; `MediaInfo.video` required | `probe/index.ts:348-351,119` |
| `VIDEO_EXTENSIONS` hard-coded; episodes parsed from every file | `scanner/index.ts:59,132-144` |
| Naming: two templates, `{ext}` always `mkv` | `naming/index.ts:224-225,296-298,367` |
| Verify is video-centric | `verify/index.ts:85-100` |
| UI: hard-coded `ProfileChoice`; wizard `files → profile → plan` | `ProfilePicker.tsx:21,41-52`; `GuidedFlow.tsx:27,78,96-130` |
| TUI forces profile `series` | `App.tsx:100` |
| `paths.config` resolved but no config file is read | `platform/xdg.ts:17-18,48` |

### 5.2 User flow

1. **"What are you encoding?"** (arrow keys or number keys, `?` for details)

| Key | Kind | Default preset |
|---|---|---|
| 1 | Anime | HEVC 10-bit CRF 19 |
| 2 | TV series | CRF 22 |
| 3 | Movies | CRF 21 |
| 4 | Music | Opus 128k (or FLAC for archive) |
| 5 | Music videos | HEVC CRF 20 with high-quality audio |
| 6 | Home video / phone clips | HEVC CRF 22-23, keep metadata |
| 7 | Other / Custom | manual |

   Pre-selected from detection ("Detected: Anime (82%)") using the classifier and extension/stream sniffing: a mostly audio-only folder suggests Music; video plus `Artist - Title` naming suggests Music videos.
2. **Suggested options**: a Recommended / Smaller / Higher quality / Custom row with a live size estimate from `core/estimation`.
3. **Plan review** with the existing `PlanReview`/`FileChecklist` components (currently unused).
4. **Confirm and start.** The choice is saved in the batch `optionsJson` and each job's plan, so `resume` restores it.
5. **Remember** the choice per folder in the config file.

CLI equivalents: `prestron encode ./Music --kind music --preset music-opus --yes`, `prestron encode --suggest`, `prestron presets --kind music --json`. The picker is also available in the TUI as `/type` (alias `/kind`).

### 5.3 Data model

New `src/core/kinds/` module (zod-validated, same style as `profiles.ts`):

```ts
export const MEDIA_KINDS = ["anime","series","movie","music","musicvideo","other"] as const;
export type MediaClass = "video" | "audio";

interface KindDefinition {
  id; label; mediaClass; extensions; defaultPresetId;
  presets: PresetId[]; namingTemplate; outputDirName; verify: VerifyPolicy;
}
// Presets are a discriminated union
type VideoPreset = { kind: "video"; video: {codec, crf, preset, pixFmt, x265Params?, tune?,
                      hdr: "preserve"|"tonemap-sdr"|"warn-skip", deinterlace, filters[]},
                     audio: {policy, codec?, bitratePerChannelKbps?, keepLanguages?, dual},
                     subtitles: {policy, languages?}, container: "mkv"|"mp4" };
type AudioPreset = { kind: "audio"; codec: "flac"|"libopus"|"aac"|"libmp3lame"|"alac"|"copy";
                     rate: lossless | vbr(q) | cbr(kbps); sampleRate; bitDepth; channels;
                     loudness: "none"|"replaygain-tags"|"loudnorm-I-14";
                     metadata: {keepTags, keepCoverArt, maxCoverPx?}; gapless;
                     container; skipIfSourceLossy; skipIfBitrateBelowKbps? };
```

Music videos reuse `VideoPreset` with an audio block of `copy` or high-bitrate Opus/AAC. `ProfileName` stays as an alias map so existing `--profile` and stored `optionsJson` keep working. User presets load from `${paths.config}/presets.json` with `extends`. `suggestPresets(kind, mediaInfo)` returns ranked presets with reasons, for example: source already HEVC means "copy video"; 4K HDR promotes `movie-quality`; lossless audio source plus music recommends `music-lossless` with `music-opus` as the small alternative.

### 5.4 Suggested options per kind

The CRF/preset values are starting points inferred from the current profiles and common x265 practice. Tune them against real encodes.

| Kind | Preset | Video | Audio / subtitles |
|---|---|---|---|
| **Anime** | `anime-balanced` (default) | x265 CRF 19, medium, 10-bit, `aq-mode=3:psy-rd=1.0:deblock=1,1` | Copy all, keep dual audio; keep ASS subs and font attachments, chapters |
| | `anime-archival` | CRF 16, slow, `tune=animation` | Same |
| | `anime-small` | CRF 22 | Keep Japanese plus one dub; drop the rest (optional stereo Opus 160k) |
| **Series** | `series-balanced` (default) | CRF 22, medium | Copy audio, keep subs |
| | `series-quality` / `series-small` | CRF 20 slow / CRF 24 fast, `sao=0` | Small: lossless audio to Opus ~96 kbps per channel |
| **Movies** | `movie-balanced` (default) | CRF 21, medium, `aq-mode=3` | Copy |
| | `movie-quality` / `movie-grain` / `movie-small` | CRF 18 slow `psy-rd=2.0` / CRF 20 `tune=grain` / CRF 23 | HDR preserved (DV warning); small: lossless audio to Opus; PGS kept, "forced only" option |
| **Music** | `music-lossless` (default) | none | FLAC level 8, keep rate/depth, tags and cover kept |
| | `music-opus` | none | Opus VBR 128 kbps (96 small, 192 high) |
| | `music-aac` / `music-mp3` / `music-portable` | none | AAC ~256 kbps VBR in `.m4a` / LAME V0 or V2 / Opus 96 kbps, cover capped at 500px |
| **Music video** | `mv-balanced` (default) | x265 CRF 20 (or x264 CRF 20 for device compatibility) | Copy audio; never transcode lossy to lossless |
| | `mv-quality-audio` / `mv-small` | CRF 20 / CRF 23 | Lossless: copy or FLAC / Opus 192k |
| **Home video** | `home-balanced` | CRF 22-23, `yadif` auto-deinterlace | Normalise unusual audio to AAC 160k; keep creation date, GPS, rotation |
| **Other** | custom | manual knobs | Save as a named preset |

Common to all kinds: container choice, a "keep originals / trash / delete after verify" policy, a size estimate, and a per-kind verify checklist.

### 5.5 ffmpeg recipes (new)

Video additions:
- `-vf` from `video.filters` and deinterlace; x265 tune via `-x265-params tune=animation|grain` (`-tune animation` is x264 only).
- Audio policies need per-stream `-map`/`-c:a:N`. Dual-audio anime: `-map 0:a:m:language:jpn -map 0:a:m:language:eng`, with a fallback to `-map 0:a`.
- Subtitle filters: `-map 0:s:m:language:eng?`.
- HDR to SDR: `zscale ... tonemap=hable ...` chain, with a warning when `zscale` is missing.
- MP4 output: `-movflags +faststart`, subtitles as `mov_text`, drop attachments.

Audio:
```
common:  -map 0:a:0 -map 0:v:m:disposition:attached_pic? -map_metadata 0 -map_chapters 0
FLAC:    -c:a flac -compression_level 8 [-sample_fmt s16 -ar 44100]
Opus:    -c:a libopus -b:a 128k -vbr on -compression_level 10
AAC:     -c:a aac -q:a 1.6   (or libfdk_aac -vbr 4)
MP3:     -c:a libmp3lame -q:a 0   -id3v2_version 3 -write_id3v1 1
cover:   -c:v copy -disposition:v attached_pic   (or -c:v mjpeg -vf scale='min(500,iw)':-2)
loudness opt-in: -af loudnorm=I=-14:TP=-1.5:LRA=11 (two-pass); ReplayGain preferred (non-destructive)
gapless: no -ar change, no loudnorm, -write_xing 1 for MP3
```
Guard rails: a lossy source with a FLAC/ALAC preset becomes `copy` with a warning; source bitrate at or below target becomes `copy`; Opus above 2 channels gets a warning. Because `.part` hides the extension, audio outputs need an explicit `-f <format>` (as `-f matroska` does today).

### 5.6 Code changes required

- **Probe:** make `video` a discriminated union (`VideoMediaInfo | AudioMediaInfo`) so the compiler finds every consumer (`naming`, `planBuilder:221`, `verify:86-91`, estimation, UI, report). Exclude `attached_pic` streams and surface them as `coverArt`. Extend `AudioInfo` with `bitDepth`, `isLossless`, `profile`, and normalised tags (`artist`, `albumartist`, `album`, `track`, `disc`, `date`, `genre`). This is the riskiest part; gate it behind a flag until verify and naming are done.
- **Scanner:** `kind.extensions` replaces `VIDEO_EXTENSIONS`; audio set `.flac .wav .aiff .alac .m4a .mp3 .ogg .opus .wma .ape .wv .tta .dsf .dff`; skip `parseEpisode` for audio; group by album directory; capture sidecars (`.cue`, `.log`, `.m3u`, `cover.jpg`).
- **Classifier:** `detectMediaClass(info)`; music-video heuristics produce suggestions only (confidence capped at 0.7). An explicitly chosen kind bypasses the classifier.
- **Naming:** new tokens `{artist} {albumartist} {album} {track} {disc} {genre} {ext}`. Templates: `{albumartist}/{album} ({year})/{disc_prefix}{track:02} - {title}.{ext}` for music, `{artist} - {title} ({year}) [{height}p].{ext}` for music videos. `sanitizeFilename` currently replaces `/` and would destroy directory templates, so sanitise per path segment.
- **Verify:** per-kind `VerifyPolicy`. Audio: duration within 50 ms, codec/sample rate/channels match the plan, tag count at least the source's, cover present when the source had one, optional PCM `-f md5` comparison for lossless-to-lossless.
- **Capabilities:** replace `hasLibx265` with a `hasEncoder(name)` set parsed from `-encoders` (plus `zscale`, `loudnorm`). Fall back with a warning when an encoder is missing.
- **Journal:** `planVersion`, `kind`, `presetId`, and a full `presetSnapshot` in `planJson`; `kind`/`preset_id`/`media_class` columns via `user_version` migration; `encode_history` keyed on `preset_id` and `media_class` (its `bpp` column is NOT NULL, so audio rows need a default or a nullable column). Album-level post-processing (ReplayGain album gain, cover dedupe) becomes a final `album` pseudo-job.
- **Shared plan options:** `useBatch.ts`, `encode.ts` and `GuidedFlow.tsx` each call `buildPlan` separately. Extract one `resolvePlanOptions` so a kind picker cannot drift between them.

### 5.7 Implementation phases

| Phase | Scope | Effort |
|---|---|---|
| 0 | Bug fixes the feature depends on: dedupe `PRESETS`, shared `resolvePlanOptions`, resume uses stored `planJson`/`optionsJson`, journal migrations | S (1-2 days) |
| 1 | Kinds/presets registry for video, profiles as aliases, `--kind`/`--preset`, `suggestPresets`, `KindPicker`/`PresetPicker` UI | M (3-5 days) |
| 2 | Video policy extras: audio/subtitle policies, dual audio, filters, HDR tone-map option, MP4, encoder detection, music-video preset | M (3-4 days) |
| 3 | Audio support: probe union, audio scanner/plan/args/naming/verify, album grouping, cover art, history | L (1-1.5 weeks) |
| 4 | Audio extras: ReplayGain/loudnorm, album post-step job, cue splitting, multi-disc, cover resize, md5 verify | M (4-6 days) |
| 5 | Config file and user presets with `extends` | S-M (2-3 days) |

Effort figures are the design agent's estimates. Phases 0 and 1 deliver "pick the type and get suggestions" for video quickly and fix resume first.

---

## 6. Resume: gap analysis and proposal

### What exists
- SQLite journal with batch and job rows, a compare-and-set state machine (`pending, encoding, verifying, done, failed, skipped, interrupted`), and startup recovery that requeues crashed jobs, deletes stale `.part` files, and requeues `done` jobs whose output vanished.
- `prestron resume [path]`, which is only `encode --yes`.
- Whole-file granularity only. The `.part` is always deleted on interruption. Mid-file resume is on the roadmap for v2.
- No `status`/`list`/`pause`/`cancel`/`clean` commands, and no persisted per-file progress.

### Proposal (in order of value)
1. **Shared `BatchRunner`** owning lock, recover, plan, execute, promote and signal handling. CLI and TUI become thin front ends. This removes JR-C2, JR-H7, JR-M7 and UI-H9 at the root.
2. **Persisted plan and options.** Read `plan_json` and `options_json` on resume. Store a plan fingerprint and source `(size, mtime)` (optionally a head/tail hash). A changed source means `superseded`; a changed plan requires `--replan`. Refuse a different `--kind`/`--preset` on an active batch.
3. **Re-verify and promote an intact `.part`** in `verifying` state instead of deleting and re-encoding. Verification is idempotent, so this is the cheapest high-value win.
4. **Retry limits:** `max_attempts` (for example 3), `failed_permanent`, `resume --retry-failed`.
5. **Progress persistence:** `progress_pct`, `last_progress_at`, `encoded_secs`, `speed` on `jobs`, throttled to about 5 s, giving accurate `status` and ETA across restarts.
6. **State machine and lease:** add `paused`, `cancelled`, `superseded`, `failed_permanent`, plus a lease (`owner_pid`, `owner_start_time`, `heartbeat_at`). Recovery reclaims only jobs with a stale heartbeat.
7. **CLI UX:**
   - `prestron status [path]` shows the active batch, per-state counts, current file with percentage, ETA, attempts and last errors, with `--json` and `--watch`.
   - `prestron resume [path|batch-id]` takes `--retry-failed`, `--replan`, `--dry-run`, `--only <state>`. With no argument it lists unfinished batches across roots.
   - `prestron pause`/`stop`: finish the current file (or segment), then exit as `paused`. First Ctrl-C means "stop after the current checkpoint" and prints how to resume; second means abort now.
   - Exit codes: 130 SIGINT, 143 SIGTERM, a distinct "incomplete/paused" code so schedulers know to call `resume`.
   - `prestron clean` previews and removes orphan `.part` files and stale rows.
8. **Moved paths:** key jobs by a stable source identity (size + mtime + head/tail hash, or device+inode) and relocate on resume.
9. **Segment-based checkpointing** (`--resumable`, larger follow-up): split by keyframe-aligned ranges (5-10 min), journal a `job_segments` table, concatenate with the concat demuxer, then run the existing verify/promote. Audio, subtitles, chapters and HDR/DV metadata must be mapped once from the source rather than per segment. A cheaper interim step only gives progress/ETA, because an interrupted Matroska output is not safely appendable.
10. **Journal hardening:** `PRAGMA quick_check` with an automatic backup on startup, a "rebuild from output folders" fallback, and crash-injection tests at every transition (extend `PRESTRON_INJECT_VERIFY_FAILURE` into a harness).

---

## 7. Further feature ideas

1. **Config file** (`~/.config/prestron/config.toml`): default kind/preset per folder, binary paths, naming templates, ignore dirs. `prestron config get|set|edit`.
2. **Hardware encoders** (NVENC, QSV, VAAPI): detect via `-encoders` plus a one-frame test encode; map CRF to `-cq`/`-global_quality`; warn about lower quality per bit.
3. **VMAF-based CRF tuning:** `sampleRunner.ts` already encodes samples. Add `libvmaf` scoring and bisect on CRF to hit a target (for example 93-95), cached by `(source hash, preset)`.
4. **Queue management:** priorities, `queue list|move|remove|pause|resume`, concurrency limits, "pause after current file". SIGSTOP/SIGCONT on the stored `ffmpeg_pid` could implement pause.
5. **Watch-folder/daemon mode:** wait for file size to stabilise, then enqueue with the folder's kind and preset (the roadmap lists this for v2).
6. **Scheduling and resource limits:** run only in a time window, `nice`/`ionice`, thread caps, pause on battery.
7. **Notifications:** desktop notification, webhook, ntfy or Discord; `--notify-cmd`; `--shutdown-when-done`.
8. **Machine-readable output everywhere:** NDJSON progress events, stable exit codes, a documented versioned schema (`analyze` already has `schemaVersion: 1`).
9. **Metadata lookup:** TMDB/TVDB for video, MusicBrainz/AcoustID for audio, `--fix-tags` with a review step, and `.nfo` sidecars for Jellyfin/Plex.
10. **Housekeeping:** `prestron promote` (move verified outputs over originals with a trash/undo log, opt-in), `prestron clean`, duplicate detection that also covers audio fingerprints, and `prestron doctor` (ffmpeg/ffprobe, encoders, disk space, DB path and permissions).

Also worth adding: shell completion (`prestron completion bash|zsh|fish`), `--quiet`/`-q`, `--no-color`, `--ascii`/`PRESTRON_ASCII=1`, `--log-file`, `--dry-run` for `resume`, a library report (before/after savings by kind), and capped-CRF (`-maxrate`) for device-limited playback.

---

## 8. Suggested order of work

1. **Safety first (days):** JR-C1/C2, JR-H1, JR-H3, SEC-M5 (kill and delete only what we own; lock everywhere; release on exit).
2. **Correct output (days):** CORE-H1/H2/H4, SEC-M2 (stream mapping, `mov_text`, extension and collision handling, sanitisation).
3. **Pipeline and resume (1-2 weeks):** shared `BatchRunner`, signal handling, stored options/plan, `.part` reuse in `verifying`, `status` and `resume` UX, journal migrations and pragmas.
4. **Release health (days):** lockfile, `repository.url`, CI permissions, enforce coverage/audit/e2e/integration, `engines` and `.nvmrc`.
5. **Media kinds and presets (phases 0-2, about 1-2 weeks):** the picker, per-kind suggestions, audio and subtitle policies, HDR strategy.
6. **Audio and music videos (phases 3-4):** after the probe union lands.
7. **Docs and tests throughout:** make docs match code, test the orchestration, widen coverage.

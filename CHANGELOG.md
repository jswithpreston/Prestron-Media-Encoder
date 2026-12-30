# Changelog

All notable changes to this project will be documented in this file.

This project follows [Semantic Versioning](https://semver.org/). Release notes are written by
hand for now; the repository also has [Changesets](https://github.com/changesets/changesets)
configured (`npm run changeset`) so entries can be generated on release.

## Unreleased

## 1.0.0-rc.2

### Added

- "Encode anyway (force)" setting in `/settings` and a `/force` command in the TUI: re-encode
  files judged marginal or risky, and HEVC/AV1/VP9 video that is otherwise copied. The startup
  card now says so when nothing would be encoded.

### Fixed

- The `node:sqlite` ExperimentalWarning no longer prints over the TUI on Node 22.
- `encode --force` help text describes what it does (re-encode HEVC/AV1/VP9 instead of copying).

### Changed

- Dependencies: Ink 8 with React 19, commander 15, execa 10, string-width 9, env-paths 4.
- Development tools: Vitest 5, ESLint 10, TypeScript 6.0, tsup 9, Changesets 3, commitlint 21.

## 1.0.0-rc.1

### Fixed

- HDR10 mastering display and MaxCLL are kept when the source stores them only in the HEVC
  stream and ffprobe does not list them on the stream (seen with FFmpeg 6.1).
- Ctrl+C works while a panel (file list, encode confirmation, kind, profile, settings) is open.
- A file stopped with Ctrl+C is shown as interrupted, with how to resume it, instead of skipped.

### Added

- Config file `~/.config/prestron/config.toml` (`$XDG_CONFIG_HOME`, or `PRESTRON_CONFIG`):
  defaults per kind (profile, CRF, preset, audio recipe, naming template), binary paths and
  extra ignored folders, validated with zod. New `prestron config get|set|unset|edit|path|list`.
  See `docs/configuration.md`.
- Per-folder memory: the last kind and options chosen for a folder are restored by the CLI and
  TUI (`Using remembered kind <kind> for this folder`), stored in
  `~/.local/state/prestron/folders.json`.
- `--audio opus|flac|aac|mp3|copy` on `encode` and `resume`.
- `prestron completion bash|zsh|fish`, generated from the CLI definition.
- README: install notes for Fedora (RPM Fusion), Ubuntu and macOS, a quick start per media
  kind, a resume guide, configuration and more troubleshooting.
- Segment-based checkpointing: video longer than 20 minutes (or with `--resumable`) is
  encoded in keyframe-aligned five-minute segments journaled in a new `job_segments` table
  (journal migration 3), so an interrupted encode resumes mid-file. `--no-resumable` keeps
  the one-pass encode; `prestron status` shows segment progress and ETA
  (`docs/segment-resume.md`).
- Interactive Ink TUI (`prestron` / `pme`): startup screen, guided encode flow, slash commands,
  encoding progress and results screens, mouse support and terminal restoration on every exit path.
- Non-interactive subcommands: `scan`, `analyze`, `encode`, `resume`, `report`, `profiles`,
  with `--dry-run`, `--yes` and `--json` (on `encode --dry-run` and `analyze`).
- Library: recursive scanner and episode parser, ffprobe parsing validated with zod,
  movie/series/anime classifier with confidence and reasons, pure plan builder and ffmpeg
  argument builder (libx265, 10-bit MKV, streams copied).
- Output safety: encode to `.part`, 10-step verification (including a full decode test), fsync,
  then atomic rename. Originals are opened read-only.
- Job journal on `node:sqlite` (WAL, `synchronous=FULL`) with a job state machine, instance lock,
  ffmpeg PID tracking and startup recovery of orphaned `.part` files.
- Estimation and recommendation: size/time estimates, sample encodes (`sampleRunner`) and
  CRF calibration, analyze metrics with caching.
- Savings report from measured file sizes (text, JSON, CSV).
- Platform module: XDG paths, TTY/UTF-8/colour detection, signal handling, terminal control.
- CI: typecheck, lint, format check, unit tests with coverage, build, shebang and global-install
  smoke tests, integration job, pty end-to-end job, production dependency audit gate.

### Changed

- Audit wave 1: hardened crash recovery and resume (PID identity checks, state-guarded job
  reset), ffmpeg planning, CLI error handling and CI (see `docs/recovery.md`,
  `docs/architecture.md`).
- `runSampleEncode` (`/calibrate`) accepts an `AbortSignal` that kills the sample ffmpeg
  (SIGTERM, then SIGKILL after 2s) so quitting no longer leaves an orphan process.
- `JournalStore.updateBatchOptions(batchId, optionsJson): boolean` rewrites a batch's
  `options_json`; it only applies to `active` batches.
- Integration tests use `describe.skipIf` when ffmpeg/libx265 is missing; set
  `PRESTRON_REQUIRE_FFMPEG=1` to fail instead. The pty e2e test fails when node-pty is missing
  and `PRESTRON_REQUIRE_PTY=1` is set, and now typechecks with or without node-pty installed.
- Project-wide audit (see `AUDIT.md`) with fixes in progress: CI/release hardening (least-privilege
  permissions, SHA-pinned actions, Dependabot, tag-on-main and CI checks before publish),
  npm standardised as the package manager (`package-lock.json`), `engines.node` raised to
  `>=22.13`, corrected `repository` metadata, unused runtime dependencies removed, source maps
  no longer published to npm, and documentation corrected to match the code.

### Removed

- Unused runtime dependencies: `ora`, `cli-progress`, `@inkjs/ui`.
- `bun.lock` (npm is the supported package manager).

## 0.1.0-alpha.0 - 0.1.0-alpha.5

Pre-release iterations of the work above; see the git history for details.

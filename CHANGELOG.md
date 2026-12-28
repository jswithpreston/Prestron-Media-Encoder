# Changelog

All notable changes to this project will be documented in this file.

This project follows [Semantic Versioning](https://semver.org/). Release notes are written by
hand for now; the repository also has [Changesets](https://github.com/changesets/changesets)
configured (`npm run changeset`) so entries can be generated on release.

## Unreleased

### Added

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

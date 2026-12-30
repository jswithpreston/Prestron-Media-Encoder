# Crash and Power-Cut Recovery

Prestron Media Encoder is designed from the ground up to never corrupt state or leave unusable files
in the event of a sudden crash, terminal closure, SIGINT/SIGTERM, or complete system power loss (`kill -9`).

## Core Recovery Guarantees

1. **Originals are untouchable:** Sources are only ever opened in read-only mode (`-nostdin -n -i <src>`).
2. **Atomic promotion:** Encoding produces `<filename>.part`. Only after full post-encode verification passes is the `.part` file renamed via `fsync` and atomic `rename` to `<filename>`.
3. **SQLite WAL journal:** State transitions are committed to a SQLite database in Write-Ahead Log (WAL) mode with `synchronous=FULL`.
4. **Isolated failures:** A crash or encode error on file `N` will never abort or corrupt previous or subsequent jobs.

## Startup Recovery Lifecycle

When a run starts on a directory, the recovery module runs before encoding begins. The exact
steps are in `src/core/jobs/recovery.ts` and are being hardened (for example, how orphaned
ffmpeg processes are identified), so treat the outline below as the intent rather than a
guarantee:

```
  ┌────────────────────────────────────────────────────────┐
  │ 1. Open SQLite Journal in XDG Data Dir                 │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 2. Find jobs in 'encoding' or 'verifying' state        │
  │    (Indicating previous process was killed mid-run)    │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 3. Unlink stale .part files                            │
  │    Reset job state in journal to 'pending'             │
  │    Increment attempt counter                           │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 4. Re-verify 'done' outputs                            │
  │    If output was deleted from Prestron-Encoded,        │
  │    reset state to 'pending' so it will re-encode       │
  └──────────────────────────┬─────────────────────────────┘
                             │
                             ▼
  ┌────────────────────────────────────────────────────────┐
  │ 5. Clean orphaned .part files in Prestron-Encoded      │
  └────────────────────────────────────────────────────────┘
```

## Resuming Interrupted Batches

If an encode was stopped or aborted, re-queue it at any time with:

```bash
prestron resume /path/to/directory
```

`resume` reads the options stored with the latest batch for that folder (explicit flags
override them), re-queues interrupted or failed files and skips ones already done.

Video longer than 20 minutes (or any video with `--resumable`) is encoded in checkpointed
segments of about five minutes under `Prestron-Encoded/.prestron-segments/<job id>/`, so an
interrupted file resumes from the last verified segment instead of from zero; at most one
segment of work is lost. `--no-resumable` turns this off, and the choice is stored with the
batch. Shorter files, audio and stream copies are still re-encoded from the beginning. See
[segment-resume.md](segment-resume.md) for the design. Use
`prestron resume --dry-run` to see what would be re-queued without changing anything, and
`prestron status` for the journal state.

Options are resolved in this order: flags you pass, then the active batch's stored options,
then the folder's remembered options, then `config.toml`, then the kind preset (see
[configuration.md](configuration.md)). The kind of an active batch cannot be switched; finish
the batch first.

## Cleaning Up

`prestron clean [path]` previews what it would remove; `--yes` removes it:

- orphan `.part` files under `Prestron-Encoded/` (same safety rules as startup recovery);
- journal rows whose source file no longer exists;
- batch records of the folder left with no jobs once those rows are gone. The delete checks
  for jobs in the same SQL statement, so a batch that still has any job (for example one
  being encoded) is never removed.

Jobs left in `encoding` / `verifying` are never touched: `prestron resume` recovers them.
`--rebuild-journal` re-registers existing outputs as done jobs, and `--json` prints the
result (including `emptyBatches` and `removedBatches`). The folder lock is held for the run.

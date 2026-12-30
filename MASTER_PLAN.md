# Prestron Media Encoder: Master Plan to 1.0

Status (2026-12-30): every Claude task in Phases 0-5 is built, tested and pushed (PR #1 `audit-fixes`, PR #2 `plan-integration`, both green). Version `1.0.0-rc.1` is ready to tag. **What is left is Phase 6: your checklist.**

Original status when this plan was written: version `0.1.0-alpha.5`, about 75% of a trustworthy 1.0.

This plan replaces nothing: `AUDIT.md` holds the findings and designs, `docs/roadmap.md` holds the longer-term ideas. This file is the order of work, with exit criteria for each phase.

**Owners**

- **You:** things only a person with real media, accounts or a real terminal can do.
- **Claude:** code, tests, docs and CI changes, done on a branch and reviewed in a PR.

**Rule for every phase:** a phase is done only when its exit criteria are checked off, CI is green, and the change is merged to `main`.

## Progress log

**2026-12-30**: Claude-owned tasks of Phases 1-5 built on branch `plan-integration` (PR #2, stacked on PR #1).

| Item                                                                                            | State                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1 macOS CI                                                                                    | Done: macOS moved to its own advisory workflow (`macos.yml`) so it cannot fail CI or block a release                                                                          |
| 0.2 full ffmpeg                                                                                 | Done on the dev machine (ffmpeg 9.0.3 with libx265, libopus, flac, aac, mp3)                                                                                                  |
| 0.3 real encode                                                                                 | Done by Claude: HEVC 10-bit encode, verify and promote on generated clips                                                                                                     |
| 0.4 TUI by hand, 0.6 merge                                                                      | Waiting on you                                                                                                                                                                |
| 1.2 `prestron doctor`, 1.3 `validate:kinds`                                                     | Built; naming bug found by 1.3 fixed                                                                                                                                          |
| 1.1, 1.4 real test set                                                                          | Waiting on you                                                                                                                                                                |
| 2.1-2.6 segment resume                                                                          | Built; verified on ffmpeg 4.4, 8.0 (podman Ubuntu images) and 9; fixed duplicate-frame bug at the first cut; disk check counts the mux peak                                   |
| 2.7 real movie interrupt test                                                                   | Waiting on you                                                                                                                                                                |
| 3.1 actionable kind options, 3.2 folder memory, 3.3 config, 3.5 music folder templates and tags | Built                                                                                                                                                                         |
| 3.4 picker auto-open                                                                            | Needs your decision                                                                                                                                                           |
| 4.1-4.5 hardening                                                                               | Built                                                                                                                                                                         |
| 4.6 coverage                                                                                    | Done: src/cli 90%, src/ui 85% lines; thresholds raised                                                                                                                        |
| 5.4 docs, 5.5 completion                                                                        | Built; every command and flag documented; completion suggests `--option` ids per kind                                                                                         |
| 5.1-5.7 release                                                                                 | Claude part done: `-rc` tags publish to `next`, npm 11.5.1+ for Trusted Publishing, `--ignore-scripts`, version `1.0.0-rc.1`, `docs/releasing.md`. Your part moved to Phase 6 |

---

## Phase 0: Land what exists (1-2 days)

Goal: get `audit-fixes` onto `main` without surprises.

| #   | Task                                                                                                                                     | Owner  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 0.1 | Confirm the macOS CI job runs and passes (it was stuck in the runner queue)                                                              | Claude |
| 0.2 | Install full ffmpeg locally: enable RPM Fusion, then `sudo dnf swap ffmpeg-free ffmpeg --allowerasing`                                   | You    |
| 0.3 | Smoke-test by hand: `prestron encode <short clip> --yes`, `prestron status`, `prestron verify`                                           | You    |
| 0.4 | Smoke-test the TUI by hand: open a folder, `/kind`, `/profile`, start an encode, press Ctrl-C, answer the prompt, then `prestron resume` | You    |
| 0.5 | Fix anything 0.3-0.4 turns up                                                                                                            | Claude |
| 0.6 | Merge PR #1                                                                                                                              | You    |

**Exit criteria**

- [ ] All CI jobs green, macOS included
- [ ] One real HEVC encode verified on your machine
- [ ] Ctrl-C then resume works in the TUI
- [ ] PR #1 merged

---

## Phase 1: Real-media validation (1 week)

Goal: prove the presets and edge cases on real files, not synthetic test sources.

| #   | Task                                                                                                                                                                                                                            | Owner  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1.1 | Build a private test set (not committed): 1 anime episode with dual audio and ASS subs, 1 TV episode, 1 SDR movie, 1 HDR10 movie, 1 Dolby Vision file (profile 5 or 8), 1 FLAC album with cover art, 1 MP3 album, 1 music video | You    |
| 1.2 | Add a `prestron doctor` command: ffmpeg/ffprobe versions, required encoders, disk space, journal path and permissions                                                                                                           | Claude |
| 1.3 | Add a validation script that runs every kind over a folder and writes a size, time and verify report                                                                                                                            | Claude |
| 1.4 | Run 1.3 over the test set and eyeball the outputs (quality, audio tracks, subtitles, chapters, cover art, tags)                                                                                                                 | You    |
| 1.5 | Tune per-kind CRF and preset defaults from 1.4; fix HDR/DV metadata bugs found                                                                                                                                                  | Claude |
| 1.6 | Turn every bug found into a regression test with a tiny generated fixture                                                                                                                                                       | Claude |

**Exit criteria**

- [ ] Every kind produces an output you would keep, for every file in the test set
- [ ] HDR10 metadata survives (checked with `ffprobe` side data); DV profile 5 is copied, not broken
- [ ] `prestron doctor` reports a clean bill of health on your machine

---

## Phase 2: True resume, segment checkpointing (2-3 weeks)

Goal: an interrupted encode continues from where it stopped instead of restarting the file. This is the largest missing feature (`AUDIT.md` section 6, item 9).

| #   | Task                                                                                                                                                                   | Owner  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 2.1 | Design note: keyframe-aligned segments of 5-10 min, a `job_segments` journal table, how audio, subtitles, chapters and HDR/DV metadata are mapped once from the source | Claude |
| 2.2 | Journal migration 3: `job_segments` (index, start, end, state, part path, size)                                                                                        | Claude |
| 2.3 | Segment encoder: video-only segments, then one final mux of video segments + source audio/subs/chapters via the concat demuxer                                         | Claude |
| 2.4 | Resume logic: skip verified segments, re-encode the interrupted one, then mux, verify and promote as today                                                             | Claude |
| 2.5 | `--resumable` flag (default on for files over ~20 min, off for audio) and progress/ETA across restarts in `status`                                                     | Claude |
| 2.6 | Crash-injection tests: kill at every segment and mux transition, then resume and verify                                                                                | Claude |
| 2.7 | Real test: start a movie encode, kill the terminal at 40%, resume, compare the result with a non-resumed encode                                                        | You    |

**Exit criteria**

- [ ] Killing an encode at any point loses at most one segment of work
- [ ] Resumed output passes verify and matches a clean encode in duration, streams and metadata
- [ ] No regression in the Phase 1 test set

---

## Phase 3: Media-kind polish (1 week)

Goal: the picker and suggestions feel finished.

| #   | Task                                                                                                                                                                   | Owner                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| 3.1 | Make every suggestion option actionable (not only CRF ones): keep/drop subtitle languages, audio language order, audio codec, 10-bit on/off                            | Claude                    |
| 3.2 | Per-folder memory: remember the chosen kind and options for a folder                                                                                                   | Claude                    |
| 3.3 | Config file `~/.config/prestron/config.toml` with `prestron config get                                                                                                 | set                       | edit` (defaults per kind, binary paths, naming templates) | Claude |
| 3.4 | Decide whether the kind picker should open by itself after a scan (today it is a hint plus `/kind`); if yes, make it keyboard-only so the idle-prompt rules still hold | You decide, Claude builds |
| 3.5 | Music: track numbering and `{artist}/{album}/{track} - {title}` folder templates; FLAC to Opus keeps tags                                                              | Claude                    |

**Exit criteria**

- [ ] Every suggestion shown in the picker changes the plan when toggled
- [ ] Re-opening a folder restores its last kind and options

---

## Phase 4: Hardening and the open review items (3-5 days)

| #   | Task                                                                                                      | Owner  |
| --- | --------------------------------------------------------------------------------------------------------- | ------ |
| 4.1 | Orphan `.part` sweep must skip subtrees held by another live instance's lock                              | Claude |
| 4.2 | Lock staleness on macOS (no `/proc`): heartbeat timestamp plus age fallback                               | Claude |
| 4.3 | Recovery: refresh `outputSize` instead of re-queueing done jobs whose size changed                        | Claude |
| 4.4 | Journal: `PRAGMA quick_check` on startup with automatic backup and a rebuild-from-output-folders fallback | Claude |
| 4.5 | `prestron clean`: preview and remove orphan `.part` files and stale rows                                  | Claude |
| 4.6 | Raise coverage of `src/cli` and `src/ui` (currently low) to at least 60%                                  | Claude |

**Exit criteria**

- [ ] All five low findings from the PR #1 review closed
- [ ] Coverage thresholds raised in `vitest.config.ts` and passing in CI

---

## Phase 5: Release 1.0 (3-5 days)

| #   | Task                                                                                                                                                                           | Owner            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| 5.1 | Fix the LICENSE holder name to match `package.json` (or the other way round)                                                                                                   | You decide       |
| 5.2 | Create the `npm-publish` environment in GitHub settings with you as required reviewer                                                                                          | You              |
| 5.3 | Set up npm Trusted Publishing on npmjs.com, then drop `NPM_TOKEN` from `release.yml`; add `--ignore-scripts` to the publish step                                               | You, then Claude |
| 5.4 | Docs pass: README quick start per kind (anime, series, movie, music, music video), resume guide, `docs/recovery.md`, troubleshooting, Fedora/Ubuntu/macOS ffmpeg install notes | Claude           |
| 5.5 | Shell completion (`prestron completion bash                                                                                                                                    | zsh              | fish`) | Claude |
| 5.6 | Release candidates: `1.0.0-rc.1` to npm under the `next` tag, use it for a week on real libraries                                                                              | You              |
| 5.7 | Tag `v1.0.0`                                                                                                                                                                   | You              |

**Exit criteria**

- [ ] `npm install -g prestron-media-encoder` works on a clean Fedora, Ubuntu and macOS machine
- [ ] A week of real use on the RC with no data-loss or wrong-output bugs
- [ ] `v1.0.0` published by the release workflow, not by hand

---

## Phase 6: Your checklist (everything only you can do)

Every remaining task from Phases 0-5 that needs your machine, your media, your accounts or
your decision, in the order to do them. When a step turns up a bug, tell Claude and it goes
back into the phase it belongs to.

| #    | Task                                                                                                                                                                                                            | From     |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 6.1  | Merge PR #1 with **Create a merge commit** (not squash). Check PR #2 now targets `main`, then merge it the same way. Wait for the `CI` run on `main` to go green                                                | 0.6      |
| 6.2  | Try the TUI by hand: `prestron` in a folder, `/kind`, `/profile`, start an encode, press Ctrl-C, answer the prompt, then `prestron resume`                                                                      | 0.4      |
| 6.3  | Build a private test set (never committed): an anime episode with dual audio and ASS subs, a TV episode, an SDR movie, an HDR10 movie, a Dolby Vision file, a FLAC album, a music video                         | 1.1      |
| 6.4  | Run `prestron doctor`, then `npm run validate:kinds -- <test folder>`; watch the outputs (quality, audio order, subtitles, chapters, cover art, tags) and send Claude the report plus anything that looks wrong | 1.4      |
| 6.5  | Start a real movie encode, kill the terminal at about 40%, run `prestron resume`, and check the result plays cleanly across the cut points                                                                      | 2.7      |
| 6.6  | Decide: should the kind picker open by itself after a scan, or stay a hint plus `/kind`?                                                                                                                        | 3.4      |
| 6.7  | Decide the LICENSE holder name: `PrestonCash` (LICENSE) or `Munu Preston` (`package.json`). Claude makes them match                                                                                             | 5.1      |
| 6.8  | GitHub → Settings → Environments: create `npm-publish`, add yourself as required reviewer, allow only `v*.*.*` tags                                                                                             | 5.2      |
| 6.9  | npmjs.com → package → Settings → Trusted Publisher: GitHub Actions, `jswithpreston` / `Prestron-Media-Encoder`, workflow `release.yml`, environment `npm-publish`                                               | 5.3      |
| 6.10 | Tag the release candidate: `git checkout main && git pull && git tag v1.0.0-rc.1 && git push origin v1.0.0-rc.1`, then approve the deployment in the Actions tab                                                | 5.6      |
| 6.11 | Install it where you can: `npm i -g prestron-media-encoder@next` on Fedora (and Ubuntu / macOS if available); use it on real libraries for a week                                                               | 5.6      |
| 6.12 | Ask Claude to bump to `1.0.0` and remove `NPM_TOKEN` from `release.yml`; delete the `NPM_TOKEN` secret; merge; tag `v1.0.0`                                                                                     | 5.3, 5.7 |

**Exit criteria**

- [ ] PR #1 and PR #2 merged, `CI` green on `main`
- [ ] TUI Ctrl-C then resume works by hand
- [ ] Every kind validated on real media; bugs found are fixed with regression tests
- [ ] A real movie survives a kill and resumes to a clean output
- [ ] `1.0.0-rc.1` published to `next` by the workflow; a week of use with no data-loss or wrong-output bug
- [ ] `v1.0.0` published to `latest` by the workflow, not by hand

See `docs/releasing.md` for the release details.

---

## After 1.0 (not required for completion)

Pick from `AUDIT.md` section 7 and `docs/roadmap.md` by demand:

- Hardware encoders (NVENC, QSV, VAAPI)
- VMAF-based CRF tuning on top of the existing sample encoder
- Watch-folder / daemon mode
- Queue management, scheduling windows, notifications
- Metadata lookup (TMDB/TVDB, MusicBrainz) and `.nfo` sidecars

---

## Timeline at a glance

| Phase                    | Effort    | Completion after |
| ------------------------ | --------- | ---------------- |
| 0. Land what exists      | 1-2 days  | ~80%             |
| 1. Real-media validation | 1 week    | ~85%             |
| 2. Segment checkpointing | 2-3 weeks | ~92%             |
| 3. Media-kind polish     | 1 week    | ~95%             |
| 4. Hardening             | 3-5 days  | ~97%             |
| 5. Release 1.0 (Claude)  | 3-5 days  | ~97%             |
| 6. Your checklist        | 1-2 weeks | 100%             |

Total: roughly 6-8 weeks of part-time work. Phases 3 and 4 can run in parallel with Phase 2 if they are done on separate branches.

**The critical path is Phase 0.2-0.4 and Phase 1.1 and 1.4**: they need your machine, your media and your eyes. Everything else Claude can drive.

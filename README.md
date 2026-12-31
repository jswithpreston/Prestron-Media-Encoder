# Prestron Media Encoder

> Interactive CLI tool for batch-encoding movies, TV series, anime and music videos to HEVC
> (H.265), and music to Opus / FLAC / AAC / MP3, using FFmpeg — without ever touching your
> originals. Long encodes resume mid-file after a crash or Ctrl-C.
>
> **Status: release candidate (`1.0.0-rc.2`).** Install it with `@next` (see [Install](#install));
> the plain `npm install` still gives the older `0.1.0` alpha until 1.0.0 is released.
> Changes per release: [CHANGELOG](CHANGELOG.md) and
> [GitHub Releases](https://github.com/jswithpreston/Prestron-Media-Encoder/releases).

[![CI](https://github.com/jswithpreston/Prestron-Media-Encoder/actions/workflows/ci.yml/badge.svg)](https://github.com/jswithpreston/Prestron-Media-Encoder/actions/workflows/ci.yml)
[![npm next](https://img.shields.io/npm/v/prestron-media-encoder/next?label=npm%40next)](https://www.npmjs.com/package/prestron-media-encoder?activeTab=versions)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

```
██████╗ ██████╗ ███████╗███████╗████████╗██████╗  ██████╗ ███╗   ██╗
██╔══██╗██╔══██╗██╔════╝██╔════╝╚══██╔══╝██╔══██╗██╔═══██╗████╗  ██║
██████╔╝██████╔╝█████╗  ███████╗   ██║   ██████╔╝██║   ██║██╔██╗ ██║
██╔═══╝ ██╔══██╗██╔══╝  ╚════██║   ██║   ██╔══██╗██║   ██║██║╚██╗██║
██║     ██║  ██║███████╗███████║   ██║   ██║  ██║╚██████╔╝██║ ╚████║
╚═╝     ╚═╝  ╚═╝╚══════╝╚══════╝   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═══╝
                  Media Encoder  v1.0
```

---

## Table of contents

- [Features](#features)
- [Safety guarantees](#safety-guarantees)
- [Install](#install)
- [Quick start](#quick-start)
- [Quick start per media kind](#quick-start-per-media-kind)
- [Resuming an interrupted batch](#resuming-an-interrupted-batch)
- [Configuration](#configuration)
- [Shell completion](#shell-completion)
- [CLI reference](#cli-reference)
- [Profiles](#profiles)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)

---

## Features

- **Interactive TUI** — navigate with keyboard (or mouse) to pick files, choose a profile, and
  watch live progress.
- **Auto-classification** — detects movie / series / anime and picks a sensible CRF profile.
- **Media kinds** — `--kind anime|series|movie|music|musicVideo` (or `/kind` in the TUI) applies
  a tuned recipe: HEVC settings for video kinds, Opus/FLAC/AAC/MP3 for music.
- **Config file and folder memory** — set defaults per kind, binary paths, naming templates and
  extra ignored folders in `~/.config/prestron/config.toml`; the last kind and options you chose
  for a folder are remembered for next time.
- **Safe by default** — originals are never modified; outputs are encoded to a `.part` file,
  verified, then atomically promoted.
- **Verified outputs** — every output is checked for resolution, stream counts, chapters,
  duration, and a full decode test before being accepted.
- **Resumable batches** — progress is journaled in a local SQLite database. `prestron resume`
  re-queues interrupted or failed files, reusing the options stored with the batch. Video
  longer than 20 minutes (or with `--resumable`) is encoded in checkpointed segments, so an
  interrupted file resumes from its last verified segment
  ([design](docs/segment-resume.md)).
- **Ctrl-C is safe** — during an encode the TUI asks `Cancel? (y/N)`; on Y the current file is
  stopped cleanly, the journal records where you were, and `prestron resume` picks it up
  (segmented files restart from their last verified segment).
- **Health and housekeeping** — `prestron doctor` checks ffmpeg, encoders, the journal and disk
  space; `prestron clean` previews and removes leftover `.part` files and stale records.
- **Measured savings** — only reports space saved from real, verified file sizes.
- **Non-interactive mode** — scriptable with `--yes` and `--dry-run`; `--json` gives JSON
  from `analyze`, `status`, `verify`, `doctor`, `clean`, `kinds`, `profiles` and dry runs, and
  NDJSON progress events from `encode` / `resume` runs.
- **Branding** — adds `Encoded by PrestonCash` to output metadata (disable with `--no-branding` where supported).

---

## Safety guarantees

1. **Originals are never modified.** The tool opens source files read-only.
2. **Outputs are atomic.** Encoding goes to `<name>.part`; only a fully verified file is renamed.
3. **Failures are isolated.** One bad file never stops the batch.
4. **Recovery after a crash.** Stale `.part` files are deleted and interrupted jobs are marked
   for re-queueing; run `prestron resume` (or start a new encode) to finish them.
5. **Disk space is checked** once per run, before encoding starts: the combined size of the
   queued sources (plus headroom, plus room for the largest segmented file to be joined) is
   compared with free space on each output volume. It is not re-checked before every file.

---

## Install

You need **Node.js 22.13 or newer** and **FFmpeg 4.4 or newer built with libx265** (plus
`libopus` if you encode music to Opus). Then install Prestron with npm.

### 1. Node.js 22.13+

Prestron uses the built-in `node:sqlite` module, which first appeared in Node 22.5 and no longer
needs a flag from about 22.13 (`.nvmrc` pins major 22). Check with `node --version`.

| System           | Command                                                     |
| ---------------- | ----------------------------------------------------------- |
| Fedora 41+       | `sudo dnf install nodejs` (check the version; else use nvm) |
| Ubuntu / Pop!_OS | the `apt` package is usually too old: use nvm or NodeSource |
| macOS            | `brew install node@22`                                      |
| Any              | [nvm](https://github.com/nvm-sh/nvm): `nvm install 22`      |

nvm, on any system:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.0/install.sh | bash
source ~/.bashrc          # or restart your terminal
nvm install 22
nvm alias default 22
node --version            # v22.13.0 or newer
```

NodeSource on Ubuntu / Pop!_OS:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

To install global npm packages without sudo, set a user prefix:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

### 2. FFmpeg

**Fedora.** Fedora's own `ffmpeg-free` package is built without libx265, so Prestron cannot
encode HEVC with it. Enable [RPM Fusion](https://rpmfusion.org/Configuration) and swap in the
full build:

```bash
sudo dnf install \
  https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$(rpm -E %fedora).noarch.rpm
sudo dnf swap ffmpeg-free ffmpeg --allowerasing
```

**Ubuntu / Pop!\_OS / Debian.** The distribution package includes libx265 and libopus:

```bash
sudo apt install ffmpeg
```

**macOS (Homebrew).** The Homebrew formula includes libx265 and libopus:

```bash
brew install ffmpeg
```

Check the build on any system:

```bash
ffmpeg -version                               # 4.4 or newer
ffmpeg -hide_banner -encoders | grep -E 'libx265|libopus'
```

If ffmpeg lives somewhere unusual, point Prestron at it with `--ffmpeg-path` / `--ffprobe-path`,
the `PRESTRON_FFMPEG` / `PRESTRON_FFPROBE` environment variables, or `[binaries]` in the
[config file](#configuration).

### 3. Prestron Media Encoder

During the 1.0 release candidate, install from the `next` tag:

```bash
npm install -g prestron-media-encoder@next
prestron --version        # prestron-media-encoder v1.0.0-rc.2
prestron doctor           # checks ffmpeg, encoders, journal and disk space
```

After 1.0.0 is released, a plain `npm install -g prestron-media-encoder` is enough.

Or run without installing:

```bash
npx prestron-media-encoder@next --version
```

To update later, run the same install command again.

---

## Quick start

```bash
cd "Silicon Valley/Season 1"
prestron
# or use the alias:
pme
```

Prestron scans the folder and shows a startup card: the files found, their resolution and codec,
an analysis (how many to encode, skip or are marginal) and the estimated savings. Then you work
at the prompt — type `/` for the command list:

| Command      | What it does                                                      |
| ------------ | ----------------------------------------------------------------- |
| `/encode`    | Pick files (Space to toggle, Enter to confirm) and start encoding |
| `/kind`      | Pick a media kind: anime, series, movie, music, music video       |
| `/profile`   | Choose an encoding profile                                        |
| `/files`     | Browse every file with its estimate and recommendation            |
| `/info <n>`  | Inspect one file: streams, reasons and the exact settings         |
| `/analyze`   | Show the plan and reasons per file                                |
| `/calibrate` | Run a 20 s sample encode to measure the real compression ratio    |
| `/force`     | Toggle "Encode anyway" for marginal or already-efficient files    |
| `/settings`  | Quality (CRF), x265 preset, branding, mouse, "Encode anyway"      |
| `/status`    | Batch status and active jobs                                      |
| `/resume`    | Continue an interrupted batch                                     |
| `/verify`    | Re-verify the files in `Prestron-Encoded/`                        |
| `/report`    | Show or export results (JSON / CSV / text)                        |
| `/scan`      | Rescan this folder or another path                                |
| `/cancel`    | Abort the current encode safely                                   |
| `/help`      | Keybindings and commands                                          |
| `/quit`      | Exit                                                              |

While encoding you see a live progress bar per file and for the batch. Encoded files appear in
`Season 1/Prestron-Encoded/`; the originals are left as they are.

The startup screen suggests a kind from the file names and streams. If you picked a kind for this
folder before, it is restored and the log says `Using remembered kind <kind> for this folder`.

**"Marginal" is advice, not a block.** Files that are already at a low bitrate (for example 720p
H.264 around 1 Mbit/s) are counted as marginal because re-encoding saves little. `/encode` still
encodes H.264 and older codecs at any bitrate. HEVC/AV1/VP9 video is copied rather than
re-encoded unless you turn on `/force` (or "Encode anyway" in `/settings`), which also counts
marginal files as encodes in the analysis. Like `--force`, it is not remembered for the folder.

---

## Quick start per media kind

Every example previews first with `--dry-run` (nothing is written), then encodes with `--yes`.
Outputs go to `Prestron-Encoded/` next to each source file; originals are never changed.

**Anime** (10-bit HEVC, CRF 20, preset `slower`; keeps dual audio, ASS subtitles, fonts and
chapters):

```bash
prestron encode ~/Videos/Anime/Frieren --kind anime --dry-run
prestron encode ~/Videos/Anime/Frieren --kind anime --yes
```

**TV series** (CRF 22, preset `medium`; audio and subtitles copied):

```bash
prestron encode ~/Videos/TV/"The Expanse"/"Season 1" --kind series --yes
```

**Movies** (CRF 20, preset `slow`; HDR10 metadata kept, Dolby Vision profile 5 copied):

```bash
prestron encode ~/Videos/Movies --kind movie --yes
prestron encode ~/Videos/Movies --kind movie --crf 18 --yes   # grainy or dark films
```

**Music** (audio only; scans audio files; Opus 160 kbps by default, tags kept):

```bash
prestron scan ~/Music/Albums --kind music
prestron encode ~/Music/Albums --kind music --yes
prestron encode ~/Music/Albums --kind music --audio flac --yes   # lossless archive
```

`--audio` accepts `opus`, `flac`, `aac`, `mp3` or `copy`. Cover art is kept for FLAC, AAC and
MP3 outputs; ffmpeg cannot embed it in Opus.

**Music videos** (CRF 20, original audio copied untouched):

```bash
prestron encode ~/Videos/MusicVideos --kind musicVideo --yes
prestron encode ~/Videos/MusicVideos --kind musicVideo --audio aac --yes   # for older devices
```

**Kind options.** Each kind offers toggleable options; every one changes the plan. List them
with `prestron kinds` (or `prestron kinds --json`), pick them in the TUI picker with the number
keys, or pass them with `--option <id>` (repeatable). Options in one group replace each other
(e.g. two CRF choices). They are stored with the batch (so `resume` reuses them) and remembered
per folder.

```bash
prestron encode ~/Videos/Anime/Frieren --kind anime \
  --option subs-eng-jpn --option audio-jpn-first --option no-commentary --yes
prestron encode ~/Videos/Movies --kind movie --option crf-18 --option 8bit --yes
prestron encode ~/Music/Albums --kind music --option audio-flac --option folders --yes
```

| Option ids (examples)                       | Effect                                                     |
| ------------------------------------------- | ---------------------------------------------------------- |
| `crf-17`, `crf-22`, `crf-20-slow`, ...      | CRF (and preset) alternatives                              |
| `preset-medium`, `preset-slower`            | x265 preset                                                |
| `subs-eng`, `subs-eng-jpn`                  | Keep only these subtitle languages (untagged ones kept)    |
| `audio-jpn-first`, `audio-eng-first`        | Audio language order; the first track becomes the default  |
| `no-commentary`                             | Drop audio and subtitle tracks titled as commentary        |
| `audio-aac`, `audio-opus`, `audio-flac`,... | Audio codec                                                |
| `8bit`                                      | 8-bit output instead of 10-bit                             |
| `no-cover`                                  | Drop embedded cover art (music)                            |
| `folders`, `folders-disc`                   | Music: `{album_artist}/{album}/{track:02} - {title}.{ext}` |

Music folder templates create folders inside `Prestron-Encoded/`; every folder name is
sanitized, tag values can never climb out of the output folder, and an empty tag becomes
`Unknown`. Tags (title, artist, album, album_artist, track, disc, date, genre) are kept for
every audio codec, including Ogg sources whose tags live on the stream. Any `--naming-template`
may use `/` the same way. Plans that reorder or drop audio tracks are encoded in one pass (not
in resumable segments) for now.

Without `--kind`, the classifier picks a profile per file (movie, series, anime or
conservative). See `prestron profiles` and [docs/profiles.md](docs/profiles.md).

---

## Resuming an interrupted batch

Every run is journaled. If a run stops (Ctrl+C, closed terminal, crash, power cut), nothing that
was already verified is lost, and the original files are untouched.

```bash
prestron status ~/Videos/Anime/Frieren            # what the journal knows (read-only)
prestron resume ~/Videos/Anime/Frieren --dry-run  # what would be re-queued (read-only)
prestron resume ~/Videos/Anime/Frieren            # finish the batch
```

- `resume` reuses the options stored with the batch (kind, kind options, profile, CRF, preset,
  audio recipe, resumable, ...). It accepts the same encoding flags as `encode` (`--option`,
  `--audio`, `--resumable` / `--no-resumable`, `--crf`, ...); flags you pass override the
  stored ones, except that the kind of an active batch cannot be switched mid-batch.
- Done files are skipped. Interrupted or failed files are re-queued. Video longer than 20
  minutes (or any video with `--resumable`) is encoded in checkpointed segments of about five
  minutes, so a file cut off mid-encode continues from its last verified segment; the output
  then shows `note: <file>: resumed: reused N of M verified segment(s)`. Other files start
  again from the beginning. See [docs/segment-resume.md](docs/segment-resume.md).
- `prestron encode <path> --yes` on the same folder also continues the batch.
- In the TUI, a folder with unfinished jobs says so on startup; use `/resume`.
- Exit code 5 means the run was interrupted before every file finished: run `resume`.

Crash-recovery details are in [docs/recovery.md](docs/recovery.md).

---

## Configuration

Settings live in `$XDG_CONFIG_HOME/prestron/config.toml` (usually
`~/.config/prestron/config.toml`; the `PRESTRON_CONFIG` environment variable overrides the path).
Every key is optional.

```toml
[defaults]                 # apply to every kind
preset = "slow"
branding = false

[kinds.anime]              # per kind: anime, series, movie, music, musicVideo
crf = 19

[kinds.music]
audio = "flac"             # opus | flac | aac | mp3 | copy

[binaries]
ffmpeg = "/opt/ffmpeg/bin/ffmpeg"

[scan]
ignore_dirs = ["Bonus", "Commentary"]   # added to the built-in ignore list
```

```bash
prestron config path                       # where the file is
prestron config edit                       # open it in $VISUAL / $EDITOR (creates a template)
prestron config set kinds.anime.crf 19     # validated before writing
prestron config get kinds.anime.crf
prestron config unset kinds.anime.crf
prestron config list                       # what is set; --keys lists every key
```

**Precedence** (highest first): CLI flags > per-folder memory > `[kinds.<kind>]` >
`[defaults]` > the kind preset > built-in defaults. Binary paths: flag > environment variable >
`[binaries]` > `ffmpeg` / `ffprobe` on `PATH`.

**Per-folder memory.** The kind and options you choose for a folder (with `--kind`, `--crf`, ...
on `encode`, or `/kind`, `/profile`, `/settings` in the TUI) are remembered in
`$XDG_STATE_HOME/prestron/folders.json` (usually `~/.local/state/prestron/folders.json`), keyed
by the folder's real path. Next time, the CLI and TUI start from them and print
`Using remembered kind <kind> for this folder`. `--force` (`/force` in the TUI) and `--overwrite` are never remembered.
Delete the file to forget every folder.

A broken config file stops commands with exit code 2 and a message naming the bad key;
`prestron config edit` still works so you can fix it. Note that `config set` and `config unset`
rewrite the file, so comments are not kept. Full reference:
[docs/configuration.md](docs/configuration.md).

---

## Shell completion

```bash
# bash
prestron completion bash > ~/.local/share/bash-completion/completions/prestron
# zsh (any directory in $fpath), then restart zsh
prestron completion zsh > "${fpath[1]}/_prestron"
# fish
prestron completion fish > ~/.config/fish/completions/prestron.fish
```

The scripts are generated from the CLI itself: commands, flags, `--kind` / `--profile` /
`--preset` / `--audio` / `--format` values, `--option` kind option ids and config keys all
complete. In bash and zsh, `--option` offers only the ids of the kind given earlier on the
line (`--kind music --option <Tab>`); otherwise it lists every kind's ids. Regenerate the
scripts after upgrading.

---

## CLI reference

### Interactive (default)

```
prestron [path]
pme [path]
```

### Non-interactive

```bash
# Encode without prompts
prestron encode [path] --yes --profile anime --crf 19 --preset medium

# Preview what would run — no encoding
prestron encode [path] --dry-run

# Encode with a kind preset and kind options (see "prestron kinds")
prestron encode [path] --kind movie --option crf-18 --option subs-eng --yes

# Machine-readable progress: NDJSON events on stdout, logs on stderr
prestron encode [path] --yes --json

# Scan a folder (--kind music lists audio files instead of video)
prestron scan [path] [--kind music]

# Analyze files (show plan + reasons)
prestron analyze [path] --json

# Re-verify outputs in Prestron-Encoded/ against their sources (exit 1 if any fail)
prestron verify <path> [--json]

# Show the journal status for a folder (read-only; segment progress and ETA)
prestron status [path] [--json] [--db <path>]

# Resume an interrupted batch (uses the options stored with the batch; flags override)
prestron resume [path]
prestron resume [path] --dry-run                 # what would be re-queued
prestron resume [path] --no-resumable            # finish remaining files in one pass
prestron resume [path] --option no-commentary --audio aac   # override stored options

# Show a batch report
prestron report [path] --format json|csv|text [--output <file>]

# List built-in profiles
prestron profiles [--json]

# List media kinds, their defaults and the option ids accepted by --option
prestron kinds [--json]

# Check ffmpeg, encoders, journal, permissions and disk space (exit 1 on problems)
prestron doctor [--json] [--path <dir>]

# Preview (default) or remove orphan .part files, stale journal rows (source gone) and
# batch records left with no jobs; --yes deletes what the preview lists
prestron clean [path] [--yes] [--json] [--rebuild-journal] [--db <path>]

# Settings file (see Configuration)
prestron config get|set|unset|edit|path|list

# Shell completion script
prestron completion bash|zsh|fish
```

### Flags

| Flag                    | Description                                                |
| ----------------------- | ---------------------------------------------------------- |
| `--yes` / `-y`          | Skip all confirmation prompts                              |
| `--kind <kind>`         | `anime` \| `series` \| `movie` \| `music` \| `musicVideo`  |
| `--profile <name>`      | `auto` \| `movie` \| `series` \| `anime` \| `conservative` |
| `--crf <n>`             | Override CRF (0–51)                                        |
| `--preset <name>`       | Override x265 preset                                       |
| `--audio <recipe>`      | `opus` \| `flac` \| `aac` \| `mp3` \| `copy`               |
| `--option <id>`         | Kind option, repeatable (see `prestron kinds`)             |
| `--naming-template <t>` | Output file naming template                                |
| `--overwrite`           | Re-encode even if a verified output already exists         |
| `--force`               | Re-encode HEVC/AV1/VP9 video too (otherwise it is copied)  |
| `--dry-run`             | Preview only (`encode`, `resume`, `clean`)                 |
| `--json`                | JSON output; NDJSON events for `encode` / `resume` runs    |
| `--quiet`               | Only errors and the final summary (`encode`, `resume`)     |
| `--no-banner`           | Skip the start banner (`encode`, `resume`)                 |
| `--no-branding`         | Do not embed the "Encoded by PrestonCash" tag (`encode`)   |
| `--resumable`           | Segment checkpoints for mid-file resume (auto: >20 min)    |
| `--no-resumable`        | One-pass encode; an interrupted file restarts from zero    |
| `--detail` / `--deep`   | `analyze`: per-stream breakdown / interlace analysis       |
| `--db <path>`           | Custom journal DB (`status`, `clean`, `report`, `doctor`)  |
| `--path <dir>`          | `doctor`: folder whose free disk space is reported         |
| `--rebuild-journal`     | `clean`: re-register existing outputs as done jobs         |
| `--format <f>`          | `report`: `text` \| `json` \| `csv`                        |
| `--output <file>`       | `report`: write to a file instead of stdout                |
| `--no-mouse`            | Disable mouse support (interactive UI)                     |
| `--verbose`             | Debug output                                               |
| `--ffmpeg-path <path>`  | Override ffmpeg binary                                     |
| `--ffprobe-path <path>` | Override ffprobe binary                                    |
| `--redact-paths`        | _Planned, not implemented yet_: redact home dir in reports |
| `--version` / `-v`      | Print version and exit                                     |
| `--help`                | Print help and exit                                        |

Not every flag applies to every subcommand; run `prestron <command> --help` for the flags a
command accepts. Flags marked _Planned_ are documented for the roadmap and are not available yet.

### Exit codes

| Code | Meaning                                 |
| ---- | --------------------------------------- |
| 0    | Success                                 |
| 1    | Completed with one or more failed files |
| 2    | Usage or config error                   |
| 3    | Missing or incompatible FFmpeg          |
| 4    | Insufficient disk space                 |
| 5    | Interrupted before all files finished   |
| 129  | Terminated by SIGHUP                    |
| 130  | Interrupted by Ctrl+C                   |
| 143  | Terminated by SIGTERM                   |

---

## Profiles

| Profile        | CRF | Notes                                          |
| -------------- | --- | ---------------------------------------------- |
| `movie`        | 21  | Good balance for live-action films             |
| `series`       | 22  | Slightly more compression for episodic content |
| `anime`        | 19  | Lower CRF + psy-rd tuning for animation        |
| `conservative` | 20  | Used when classification confidence is low     |
| `auto`         | —   | Auto-selects one of the above                  |

All profiles output 10-bit MKV (`yuv420p10le`) to reduce banding. All streams (audio,
subtitles, attachments, chapters) are copied without re-encoding.

---

## FAQ

**What if ffmpeg is not installed?**

Commands that need FFmpeg print an error with install hints (apt/brew/winget). The
documented exit code for a missing or too-old FFmpeg is 3; this is the intended behaviour, so
report a bug if you see a different code.

**What happens if I interrupt an encode (Ctrl+C or close the terminal)?**

The job is marked interrupted in the journal; run `prestron resume [path]` to continue. For
video longer than 20 minutes (or with `--resumable`) the segments already encoded and verified
are kept and only the rest is encoded, so at most about five minutes of work is lost; other
files are re-encoded from the beginning. `prestron status` shows the segment progress and an
ETA. The original is always untouched.

**Can I re-run without re-encoding already-done files?**

Yes. Files whose outputs are already done are skipped. Pass `--overwrite` to force
re-encoding.

**Is the source directory modified?**

Never. The only thing created is `Prestron-Encoded/` (a new sub-folder) inside the folder
you ran the tool in.

**Does it support HDR / Dolby Vision?**

HDR10 sources are encoded in 10-bit with their colour signalling, and the HDR10 static
metadata (mastering display, MaxCLL) is re-injected when the source has it. HDR10+ dynamic
metadata is not preserved. Dolby Vision profile 5 sources are copied unchanged (re-encoding
would give wrong colours); other Dolby Vision profiles are re-encoded as their HDR10 base layer
only, with a warning.

**Can I use hardware encoding (NVENC, VAAPI, QSV)?**

Not in v1. Hardware encoders are on the roadmap.

---

## Troubleshooting

**"FFmpeg is missing the libx265 encoder" (exit code 3)**

Your ffmpeg cannot encode HEVC. On Fedora this is the default `ffmpeg-free` package: switch to
the RPM Fusion build (see [FFmpeg](#2-ffmpeg)). Check with
`ffmpeg -hide_banner -encoders | grep libx265`. If you have several ffmpeg builds, choose one
with `--ffmpeg-path`, `PRESTRON_FFMPEG` or `binaries.ffmpeg` in the config.

**Music encode fails or falls back to another codec**

Opus output needs an ffmpeg with `libopus` (`ffmpeg -hide_banner -encoders | grep libopus`).
Choose another recipe with `--audio flac|aac|mp3`.

**Exit code 2 with a config error**

The message names the file and the bad key. Fix it with `prestron config edit`, or run with
`PRESTRON_CONFIG=/dev/null` to ignore the file for one run.

**The wrong kind or CRF is used for a folder**

Prestron remembers the last kind and options per folder. Pass `--kind` / `--crf` to override
them (the new values are remembered), or delete `~/.local/state/prestron/folders.json`. Run
`prestron config list` to see config defaults that may apply.

**"another Prestron instance is already encoding this folder"**

Only one run per folder at a time. Wait for it, or if the other process is gone (for example
after a crash), run the command again: stale locks are detected and taken over.

**No video files found**

Folders named `Prestron-Encoded`, `Sample(s)`, `Extras`, `Featurettes`, `Trailers` and similar
are skipped, plus anything in `scan.ignore_dirs`. For music folders use `--kind music`, which
scans audio files.

**Banner is garbled in tmux / SSH**

Make sure your terminal and SSH session are both using a UTF-8 locale:

```bash
export LANG=en_US.UTF-8
export LC_ALL=en_US.UTF-8
```

**Mouse clicks don't work**

Mouse support requires a terminal that supports SGR 1006 mouse reporting (GNOME Terminal,
Alacritty, kitty, COSMIC Terminal, most modern terminals). Pass `--no-mouse` to disable it.
Inside tmux, make sure `set -g mouse on` is in your `~/.tmux.conf`.

**Terminal is stuck after a crash**

Run `reset` to restore your terminal to a clean state.

**Narrow terminal / layout broken**

At under 70 columns, the banner collapses to a single line. Some UI elements may be
compressed. Widen your terminal or use the non-interactive subcommands (e.g. `prestron encode --quiet`).

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Small PRs with a clear description are always welcome.

---

## License

MIT — see [LICENSE](LICENSE).

> Encoded by PrestonCash

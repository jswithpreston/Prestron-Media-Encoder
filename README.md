# Prestron Media Encoder

> Interactive CLI tool for batch-encoding movies, TV series and anime to HEVC (H.265) using
> FFmpeg — without ever touching your originals.
>
> **Status: alpha (`0.1.0-alpha.x`).** Interfaces and flags may change between releases.

[![CI](https://github.com/jswithpreston/Prestron-Media-Encoder/actions/workflows/ci.yml/badge.svg)](https://github.com/jswithpreston/Prestron-Media-Encoder/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/prestron-media-encoder)](https://www.npmjs.com/package/prestron-media-encoder)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

```
██████╗ ██████╗ ███████╗███████╗████████╗██████╗  ██████╗ ███╗   ██╗
██╔══██╗██╔══██╗██╔════╝██╔════╝╚══██╔══╝██╔══██╗██╔═══██╗████╗  ██║
██████╔╝██████╔╝█████╗  ███████╗   ██║   ██████╔╝██║   ██║██╔██╗ ██║
██╔═══╝ ██╔══██╗██╔══╝  ╚════██║   ██║   ██╔══██╗██║   ██║██║╚██╗██║
██║     ██║  ██║███████╗███████║   ██║   ██║  ██║╚██████╔╝██║ ╚████║
╚═╝     ╚═╝  ╚═╝╚══════╝╚══════╝   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═══╝
                  Media Encoder  (alpha)
```

---

## Table of contents

- [Features](#features)
- [Safety guarantees](#safety-guarantees)
- [Install on Pop!_OS / Ubuntu](#install-on-popos--ubuntu)
- [Quick start](#quick-start)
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
- **Safe by default** — originals are never modified; outputs are encoded to a `.part` file,
  verified, then atomically promoted.
- **Verified outputs** — every output is checked for resolution, stream counts, chapters,
  duration, and a full decode test before being accepted.
- **Resumable batches** — progress is journaled in a local SQLite database. `prestron resume`
  re-queues interrupted or failed files, reusing the options stored with the batch. Video
  longer than 20 minutes (or with `--resumable`) is encoded in checkpointed segments, so an
  interrupted file resumes from its last verified segment
  ([design](docs/segment-resume.md)).
- **Measured savings** — only reports space saved from real, verified file sizes.
- **Non-interactive mode** — scriptable with `--yes` and `--dry-run`; `--json` is available on
  `encode --dry-run` and `analyze`.
- **Branding** — adds `Encoded by PrestonCash` to output metadata (disable with `--no-branding` where supported).

---

## Safety guarantees

1. **Originals are never modified.** The tool opens source files read-only.
2. **Outputs are atomic.** Encoding goes to `<name>.part`; only a fully verified file is renamed.
3. **Failures are isolated.** One bad file never stops the batch.
4. **Recovery after a crash.** Stale `.part` files are deleted and interrupted jobs are marked
   for re-queueing; run `prestron resume` (or start a new encode) to finish them.
5. **Disk space is checked** once per run, before encoding starts: the combined size of the
   queued sources (plus headroom) is compared with free space on each output volume. It is not
   re-checked before every file.

---

## Install on Pop!_OS / Ubuntu

### 1. Install Node.js ≥ 22

Prestron requires Node.js **≥ 22.13** (it uses the built-in `node:sqlite` module, which first
appeared in Node 22.5 and no longer needs a flag from about 22.13; `.nvmrc` pins major 22). The Node version shipped by `apt` on Ubuntu/Pop!_OS is usually too old — use one
of the options below instead.

**Option A — nvm (recommended):**

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.0/install.sh | bash
source ~/.bashrc          # or restart your terminal
nvm install 22
nvm use 22
nvm alias default 22
node --version            # should print v22.x.x or higher
```

**Option B — fnm (faster):**

```bash
curl -fsSL https://fnm.vercel.app/install | bash
source ~/.bashrc
fnm install 22
fnm use 22
fnm default 22
```

**Option C — NodeSource apt repository:**

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. Set up a global npm prefix (no sudo needed)

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

### 3. Install FFmpeg

```bash
sudo apt install ffmpeg
ffmpeg -version   # must be 4.4 or newer, built with libx265
```

### 4. Install Prestron Media Encoder

```bash
npm install -g prestron-media-encoder
prestron --version
```

Or run without installing:

```bash
npx prestron-media-encoder --version
```

---

## Quick start

```bash
cd "Silicon Valley/Season 1"
prestron
# or use the alias:
pme
```

The interactive TUI will guide you through:

1. **File selection** — all video files are listed; toggle with Space, confirm with Enter.
2. **Profile** — auto-detected (movie / series / anime) with reasons shown. Override if needed.
3. **Plan review** — see the exact settings, any warnings, and a naming preview.
4. **Encoding** — live progress bar per file and for the whole batch.
5. **Results** — measured savings, failures, and the location of `Prestron-Encoded/`.

Encoded files appear in `Season 1/Prestron-Encoded/`.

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

# Scan a folder
prestron scan [path]

# Analyze files (show plan + reasons)
prestron analyze [path] --json

# Re-verify outputs in Prestron-Encoded/ against their sources
prestron verify [path]

# Show the journal status for a folder (read-only)
prestron status [path]

# Resume an interrupted batch (uses the options stored with the batch; flags override)
prestron resume [path]

# Show a batch report
prestron report [path] --format json|csv|text

# List built-in profiles
prestron profiles
```

### Flags

| Flag                    | Description                                                |
| ----------------------- | ---------------------------------------------------------- |
| `--yes` / `-y`          | Skip all confirmation prompts                              |
| `--profile <name>`      | `auto` \| `movie` \| `series` \| `anime` \| `conservative` |
| `--crf <n>`             | Override CRF (0–51)                                        |
| `--preset <name>`       | Override x265 preset                                       |
| `--overwrite`           | Re-encode even if a verified output already exists         |
| `--force`               | Encode even if source is already HEVC/AV1/VP9              |
| `--dry-run`             | Print plan and ffmpeg args without encoding                |
| `--json`                | Structured JSON output (`encode --dry-run`, `analyze`)     |
| `--quiet`               | Only errors and the final summary (`encode`, `resume`)     |
| `--no-banner`           | Skip the start banner (`encode`, `resume`)                 |
| `--no-branding`         | Do not embed the "Encoded by PrestonCash" tag (`encode`)   |
| `--resumable`           | Segment checkpoints for mid-file resume (auto: >20 min)    |
| `--no-resumable`        | One-pass encode; an interrupted file restarts from zero    |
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
| 130  | Interrupted by Ctrl+C                   |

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

HDR sources are encoded in 10-bit and all color signaling metadata is copied. However,
HDR10 static metadata and Dolby Vision RPU re-injection are out of scope for v1. A warning
is shown for HDR sources.

**Can I use hardware encoding (NVENC, VAAPI, QSV)?**

Not in v1. Hardware encoders are on the roadmap.

---

## Troubleshooting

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

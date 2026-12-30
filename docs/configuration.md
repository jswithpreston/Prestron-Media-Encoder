# Configuration

Prestron reads one optional TOML file before running any command (except `config` and
`completion`, which work even when the file is broken).

| What          | Path                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Config file   | `$PRESTRON_CONFIG`, else `$XDG_CONFIG_HOME/prestron/config.toml`, else `~/.config/prestron/config.toml`              |
| Folder memory | `$PRESTRON_FOLDER_MEMORY`, else `$XDG_STATE_HOME/prestron/folders.json`, else `~/.local/state/prestron/folders.json` |

The same paths are used on macOS. Relative `XDG_*` values are ignored, as the XDG spec requires.

## Precedence

For planning options (kind, profile, CRF, preset, audio recipe, naming template, branding),
highest first:

1. Flags on the command line (or what you choose in the TUI during this session)
2. The options stored with the folder's **active** batch (so `resume` never changes settings
   mid-batch, and its kind cannot be switched)
3. Per-folder memory: the last kind and options you chose for this folder
4. Options stored with an earlier, finished batch for this folder
5. Config `[kinds.<kind>]`
6. Config `[defaults]`
7. The kind preset (`prestron encode --kind anime --dry-run` shows what it implies)
8. Built-in defaults (classifier chooses the profile)

Layers 5 to 7 only fill values that are still unset. So `[defaults] crf = 22` applies to every
kind, including ones whose preset has its own CRF; use `[kinds.<kind>]` for per-kind values.

Binary paths: `--ffmpeg-path` / `--ffprobe-path` > `PRESTRON_FFMPEG` / `PRESTRON_FFPROBE` >
`[binaries]` > `ffmpeg` / `ffprobe` on `PATH`.

## Keys

All keys are optional. Unknown keys and invalid values are errors (exit code 2) so a typo never
silently does nothing. `prestron config list --keys` prints every key.

### `[defaults]` and `[kinds.<kind>]`

`<kind>` is one of `anime`, `series`, `movie`, `music`, `musicVideo`.

| Key               | Type    | Values                                                                                                                                                                            |
| ----------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profile`         | string  | `auto`, `movie`, `series`, `anime`, `conservative`                                                                                                                                |
| `crf`             | integer | 0 to 51 (lower is higher quality and larger)                                                                                                                                      |
| `preset`          | string  | x265 preset: `ultrafast` ... `medium` ... `veryslow`                                                                                                                              |
| `audio`           | string  | `opus`, `flac`, `aac`, `mp3`, `copy`                                                                                                                                              |
| `audio_bitrate`   | integer | 32 to 512 kbps, for `opus`, `aac` and `mp3`                                                                                                                                       |
| `naming_template` | string  | Output name template, e.g. `{title} - S{season:02}E{episode:02}.{ext}`; `/` creates folders inside `Prestron-Encoded/` (e.g. `{album_artist}/{album}/{track:02} - {title}.{ext}`) |

Only `[defaults]` also accepts:

| Key        | Type    | Meaning                                                               |
| ---------- | ------- | --------------------------------------------------------------------- |
| `kind`     | string  | Kind to use when none was given and none is remembered for the folder |
| `branding` | boolean | Embed the "Encoded by PrestonCash" metadata tag (default `true`)      |

### `[binaries]`

| Key       | Type   | Meaning         |
| --------- | ------ | --------------- |
| `ffmpeg`  | string | Path to ffmpeg  |
| `ffprobe` | string | Path to ffprobe |

### `[scan]`

| Key           | Type            | Meaning                                                                                                                                                                                                                                        |
| ------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ignore_dirs` | list of strings | Extra folder names to skip (case-insensitive exact match). They are added to the built-in list: `Prestron-Encoded`, `Sample(s)`, `Extras`, `Featurettes`, `Trailers`, `Behind the Scenes`, `Deleted Scenes`, `Interviews`, `Scenes`, `Shorts`. |

## Example

```toml
[defaults]
preset = "slow"
branding = false

[kinds.anime]
crf = 19
preset = "slower"

[kinds.movie]
crf = 19

[kinds.music]
audio = "aac"
audio_bitrate = 256

[binaries]
ffmpeg = "/opt/ffmpeg/bin/ffmpeg"
ffprobe = "/opt/ffmpeg/bin/ffprobe"

[scan]
ignore_dirs = ["Bonus", "Commentary"]
```

## `prestron config`

| Command                         | What it does                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prestron config path`          | Print the file path                                                                                                                                                          |
| `prestron config edit`          | Open the file in `$VISUAL`, else `$EDITOR`, else `vi`; creates a commented template first. The result is validated when the editor exits.                                    |
| `prestron config get <key>`     | Print a value (lists comma-separated); exit 1 if it is not set                                                                                                               |
| `prestron config set <key> <v>` | Set a value. Integers and booleans (`true/false`, `yes/no`, `on/off`) are converted; lists are comma-separated (`"Bonus,Commentary"`). Validated before the file is written. |
| `prestron config unset <key>`   | Remove a value                                                                                                                                                               |
| `prestron config list`          | Show what is set (`--json` for JSON, `--keys` for every key)                                                                                                                 |

`set` and `unset` rewrite the file, so comments in it are not kept. Use `edit` if you want to
keep a commented file.

## Per-folder memory

When you pick a kind or options for a folder, Prestron remembers them and starts from them the
next time you open that folder:

- CLI: a real `encode --yes` (or `resume`) remembers the kind it used and the planning flags
  you typed (`--kind`, `--option`, `--profile`, `--crf`, `--preset`, `--audio`,
  `--naming-template`, `--no-branding`). Kind options belong to their kind: switching kind
  without new `--option` flags starts with none. `--dry-run` reads memory but never writes it.
- TUI: `/kind` (including the options ticked in the picker), `/profile` and `/settings` are
  remembered as you change them. On startup, and
  when you `/scan` another folder, the log shows `Using remembered kind <kind> for this folder`.
- `--force` and `--overwrite` are never remembered.
- Values that came from the config file are not copied into memory, so later config edits still
  apply. A CRF that comes from a picker option is remembered as that option, not as a CRF.

Folders are keyed by their real path (symlinks resolve to the same entry). The file is plain
JSON; delete it to forget every folder. A damaged file is ignored and rewritten on the next
save. Memory is kept separate from the job journal: it never affects which files are done.

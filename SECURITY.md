# Security Policy

## Supported versions

| Version       | Supported                                       |
| ------------- | ----------------------------------------------- |
| 0.1.0-alpha.x | Latest alpha only; fixes land in the next alpha |
| older alphas  | Not supported                                   |

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report them privately via GitHub's
[Security Advisories](https://github.com/jswithpreston/Prestron-Media-Encoder/security/advisories/new).

You can expect an acknowledgement within 72 hours and a fix or mitigation plan within 14 days
for high-severity issues.

## Security design notes

- No shell execution: all subprocesses use argument arrays (`execa` without `shell: true`).
- Output file names are sanitised (path separators and other unsafe characters are stripped
  from names derived from filenames and container tags). Path containment checks are being
  tightened; treat media from untrusted sources with care.
- Source files are never written to: FFmpeg reads them and writes only to `.part` files in
  the output folder.
- Prestron itself makes no network requests. FFmpeg and ffprobe are invoked on your media
  files and handle whatever container features they support (including playlist or protocol
  references inside untrusted files); do not run the tool on untrusted media as a privileged
  user. The dev-only `npm run dev` server (`src/server.ts`) is not part of the published package.
- State (the job journal, which contains your media paths) is stored locally under XDG
  directories.
- The `PRESTRON_FFMPEG`, `PRESTRON_FFPROBE` and `PRESTRON_DB_PATH` environment variables choose
  which executables run and where the journal lives; only set them in a trusted environment.
- FFmpeg and libx265 are invoked as external programs and are not redistributed by this
  package; their own licences apply.

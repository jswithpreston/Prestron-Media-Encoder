# Segment-based checkpointing (true mid-file resume)

Status: implemented in Phase 2 of `MASTER_PLAN.md` (closes `AUDIT.md` section 6, item 9).

## Problem

Until now an interrupted encode always restarted the file from zero: the `.part` is a single
Matroska file and an interrupted Matroska output is not safely appendable (no cues, no final
cluster, no duration, possibly a torn block). On a two-hour movie at 0.5x realtime a Ctrl-C at
90% throws away almost four hours of CPU time.

## Approach in one paragraph

For a resumable job the primary video stream is encoded as a series of independent,
video-only segments of about five minutes each, cut on source keyframes. Every segment is its
own small Matroska file, written as `seg-NNNN.mkv.part`, checked, and then atomically renamed
to `seg-NNNN.mkv`. Each segment's state is journaled in a new `job_segments` table. When all
segments are verified, one final mux concatenates them with the concat demuxer and maps
audio, subtitles, attachments, chapters and global metadata **once from the source**, exactly
as the whole-file encode does. The result is the usual `<output>.part`, which then goes
through the existing verify and promote steps unchanged. An interruption loses at most the
segment that was being encoded.

## Segment planning

- Target length: 300 s (`segmentSecs`, overridable for tests with `PRESTRON_SEGMENT_SECS`).
  A file is only segmented when at least two segments result; otherwise the whole-file path
  is used.
- Boundaries are source keyframes. Probing the whole packet list of a movie would demux the
  entire file, so the planner asks ffprobe for a few packets around each target time instead:
  `ffprobe -select_streams <primary video index> -read_intervals T1%+#8,T2%+#8,...
-show_entries packet=pts,flags:stream=time_base:format=start_time`. ffprobe seeks to the
  keyframe at or before each target; the first keyframe packet read becomes a candidate.
- Times are handled as integer microseconds relative to the container `start_time`, because
  that is the timeline `-ss` uses. A keyframe time is floored to the microsecond
  (`floor(pts * tb * 1e6) - start_us`), so the cut point is never later than the keyframe
  itself and the previous frame (at least one frame interval earlier) is never included.
- `planSegments()` (pure) keeps candidates that are strictly increasing, at least half a
  segment apart, and at least half a segment before the end. If fewer than one boundary
  survives the job falls back to the whole-file encode with a plan warning.

## Segment encode

For segment `k` with boundaries `[S_k, S_k+1)`:

```
ffmpeg -hide_banner -nostdin -nostats -loglevel warning -n
  -protocol_whitelist file [-ss S_k] -i <source>          # no -ss for k = 0
  -map 0:<primary video index> -an -sn -dn -map_metadata -1 -map_chapters -1
  -c:v:0 libx265 -crf .. -preset .. -pix_fmt .. [-x265-params ..] [colour args]
  -fps_mode passthrough [-t S_k+1 - S_k]                  # no -t for the last segment
  -f matroska <dir>/seg-NNNN.mkv.part
```

- Input `-ss` makes ffmpeg seek to the keyframe at or before `S_k`, decode, and drop frames
  before `S_k`. Correctness therefore does not depend on the seek landing exactly on the
  boundary, only on the boundary being a frame time (it is: a keyframe). Open-GOP leading
  frames that display before `S_k` belong to segment `k-1`, which decodes through them.
- Output `-t` drops frames at or after the next boundary, so every source frame lands in
  exactly one segment. This was checked empirically on ffmpeg 9 with B-frames: the
  concatenated segments have the same frame count and the same PTS list as a whole-file
  encode of a source starting at zero.
- **Segment 0's cut** is not `-t S_1`. Without `-ss`, ffmpeg puts segment 0's frames on the
  encoder time base (1/fps) counted from the container start, so when the video starts a
  fraction of a frame after the container start (AAC priming in Matroska on ffmpeg 4.4-8,
  MPEG-TS start offsets on every version) all its timestamps are rounded, and the boundary
  keyframe can land just under `S_1` and be encoded in segments 0 and 1. The decode test
  then fails on the duplicated timestamp. Before encoding, `probeSegmentOrigin` measures
  the first video frame on the source (`videoStart`, ffprobe on the first packets) and
  where ffmpeg puts it in a `-frames:v 1 -f framecrc` pass with the same mapping and fps
  mode (`firstOut`). Segment 0 uses `-t firstOut + (S_1 - videoStart) - 1 ms`
  (`seg0DurationUs`), which is the boundary frame's own output time.
- **Frame-exact check**: every segment's packets are checked against its boundaries (first
  frame at `firstOut` for segment 0 and at 0 otherwise, last frame more than 2 ms before the
  next boundary). If a cut is off, or the origin cannot be measured, the job's segments are
  removed and the file is encoded whole-file with a `not resumable` warning instead of
  producing a file with a missing or duplicated frame.
- **HDR10**: the plan's `x265-params` (`hdr10=1`, `hdr10-opt=1`, `repeat-headers=1`,
  `master-display`, `max-cll`) and colour arguments (`-color_primaries`, `-color_trc`,
  `-colorspace`) are passed to every segment, so every segment carries the same SEI and VUI
  and the parameter sets are identical across segments (required for stream-copy concat).
  The existing `hdr-lost` verify check still runs on the final file.
- **Dolby Vision / copy plans**: segmenting only applies to `videoAction === "encode"`. DV
  profile 5 and already-efficient sources are copied, which is fast and stays whole-file.
  DV profile 7/8 re-encodes drop the RPU exactly as the whole-file encode does (plan warning).
- **Audio-only (music)** is never segmented.
- After ffmpeg exits 0, the segment is checked (size > 0, ffprobe sees one video stream,
  duration within `max(1 s, 2 %)` of the expected length), fsynced and renamed to its final
  name, and only then journaled as `verified` with its size. The full decode test stays on
  the final file, so it is not paid twice.

## Final mux

```
ffmpeg ... -protocol_whitelist file -itsoffset <v0> -f concat -i <dir>/list.ffconcat
           -protocol_whitelist file -i <source>
  -map 0:v:0 [-map 1:<cover art / extra video>] -map 1:a? (-map 1:<sub>... | -map 1:s?) -map 1:t?
  -map_chapters 1 -map_metadata 1
  (-c:a copy | audio recipe) -c:s.. -c:t copy -c:v:0 copy [-c:v:K copy -disposition ..]
  [branding] -f matroska <output>.part
```

- The list uses relative file names (safe mode stays on) and a `duration` directive per
  segment (`S_k+1 - S_k`, for segment 0 `S_1 - videoStart`), so the timeline is exact and does not
  depend on each segment's container duration.
- `v0` is the start time of segment 0 (the first video timestamp after ffmpeg's usual start
  offset handling). The concat demuxer rebases the first file to zero; `-itsoffset v0` puts
  the video back where the whole-file encode would have put it, so A/V sync matches.
- Everything that is not the primary video comes from input 1 (the source) with exactly the
  same mapping and codec rules as `buildArgs`: audio copy or the kind's audio recipe,
  per-stream subtitle copy/convert/drop, attachments, cover art and extra video copied,
  chapters, global metadata, branding. Verify therefore applies the same expectations.

## Journal (migration 3)

```
job_segments(job_id, idx, start_secs, end_secs, state, part_path, size_bytes,
             fingerprint, started_at, updated_at, PRIMARY KEY (job_id, idx))
state IN ('pending','encoding','verified','failed')
```

- The migration follows the existing pattern: `user_version` bump inside a transaction, with
  the `journal.db.bak-v2` backup taken first.
- `fingerprint` is a hash of everything that changes the segment bitstream (codec, CRF,
  preset, pixel format, x265 params, colour args, fps mode, segment length) plus the source
  size and mtime. A resume with different settings discards the old segments and replans.
- Store methods are state-guarded like `transitionJobState`: `createJobSegments` refuses to
  overwrite an existing plan, `transitionSegmentState(job, idx, from, to)` throws
  `SegmentStateError` on a mismatch, `resetActiveSegments` turns `encoding`/`failed` back
  into `pending`, `deleteJobSegments` drops the plan.

## Resume and recovery

- Segment directory: `<Prestron-Encoded>/.prestron-segments/<job id>/`.
- Runner: a `verified` segment whose file still exists with the journaled size is skipped;
  anything else is re-encoded. The job-level states are unchanged (`encoding` covers the
  segment and mux phases, `verifying` the final verify), so `status`, `resume --dry-run` and
  recovery keep working.
- Recovery keeps the segments of a job that can still resume (`encoding`, `verifying`,
  `interrupted`, `pending`), deletes the stale temporary `seg-NNNN.mkv.part` and resets an
  `encoding` segment to `pending`. It deletes the directory and the rows of `failed`,
  `skipped` (superseded) and `done` jobs, and of directories whose job id is unknown to the
  journal. A job whose ffmpeg survived termination is left untouched, segments included.
  The PID identity check also accepts an ffmpeg whose command line points into the job's
  segment directory.
- Abort (Ctrl-C) marks the job `interrupted` and keeps verified segments; a failure
  (ffmpeg error, verify failure) marks it `failed` and removes them, so a retry starts from a
  clean slate. After a successful promote the directory and rows are removed.

## CLI

- `--resumable` / `--no-resumable` on `encode` and `resume`, stored in `batches.options_json`
  (`resumable: true | false | null`). The default (`null`) is on for video longer than
  20 minutes and off otherwise; audio-only outputs and copy plans are never segmented.
- `prestron status` shows, for the current or interrupted job, `Segments: 4/12 verified`,
  the percentage across segments and an ETA computed from the media seconds per wall-clock
  second of the verified segments.
- When a resume reuses verified segments, `encode` / `resume` print an informational line
  `note: <file>: resumed: reused N of M verified segment(s)` (hidden by `--quiet`). With
  `--json` it is in the `notes` array of the `file_end` event, separate from `warnings`
  (additive; `schemaVersion` stays 1).

## Failure modes

| Failure                                                    | Effect                                                         |
| ---------------------------------------------------------- | -------------------------------------------------------------- |
| Kill during a segment encode                               | Temp `.part` deleted on recovery, that segment re-encoded      |
| Kill after a segment's rename but before the journal write | Segment still `encoding`, re-encoded (the file is overwritten) |
| Kill during the mux                                        | `<output>.part` deleted, mux re-run from verified segments     |
| Kill during final verify                                   | Verified `.part` kept and re-verified (existing behaviour)     |
| Segment file deleted or truncated while interrupted        | Size check fails, segment re-encoded                           |
| Source changed (size/mtime)                                | Job superseded, segments deleted, new job                      |
| Settings changed on resume                                 | Fingerprint mismatch, segments deleted and replanned           |
| Keyframe probe fails or finds no usable boundary           | Whole-file encode with a warning                               |
| Video start probe fails, or a segment is not frame-exact   | Segments removed, whole-file encode with a warning             |
| Final verify fails                                         | Job `failed`, segments removed, retry re-encodes everything    |

Disk: during the mux the segments and the final `.part` coexist, so a resumable job needs
roughly twice the output size of free space at the end. The pre-encode disk check
(`checkDiskPerOutputDir`) accounts for this: per output folder it requires the sum of the
sources plus the largest source that will be segmented.

## Not covered

- Exact bit-identity with a whole-file encode: rate control restarts at each segment, so
  sizes differ slightly. Frame count, duration and streams match.
- Sources whose first video frame is not at the container start can show a sub-frame
  timestamp difference at the first boundary compared with a whole-file encode (seen as
  8 ms on a synthetic offset file); this is far inside the verify tolerance.
- Per-stream tags of the source's primary video stream (a video `title` or `language`) are
  not carried over in the segmented path. Mapping them with `-map_metadata:s:v:0` turns off
  ffmpeg's automatic per-stream tag copy for every other stream, which drops attachment
  file names and makes the Matroska mux fail. Global tags, chapters and all audio,
  subtitle and attachment stream tags are kept.

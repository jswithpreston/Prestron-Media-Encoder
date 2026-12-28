/**
 * Typed CLI errors mapped to process exit codes in exactly one place
 * (src/bin/prestron.ts). Commands throw instead of calling process.exit so
 * `finally` blocks (lock release, store.close) always run.
 *
 * Exit codes:
 *   0    success
 *   1    one or more files failed / partial batch
 *   2    usage or configuration error (also: instance lock held)
 *   3    ffmpeg missing or incompatible
 *   4    insufficient disk space
 *   5    incomplete: the run was interrupted/aborted before all files finished
 *   129  SIGHUP, 130  SIGINT, 143  SIGTERM
 */

export const EXIT_OK = 0;
export const EXIT_FAILURES = 1;
export const EXIT_USAGE = 2;
export const EXIT_FFMPEG = 3;
export const EXIT_DISK = 4;
export const EXIT_INCOMPLETE = 5;

export class ExitError extends Error {
  constructor(
    public readonly exitCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ExitError";
  }
}

export const EXIT_CODES_HELP = `
Exit codes:
  0    success (all files encoded, verified or skipped)
  1    one or more files failed, or a partial batch
  2    usage / configuration error, or another instance holds the folder lock
  3    ffmpeg missing or incompatible
  4    insufficient disk space
  5    incomplete: run was interrupted before all files finished (use "prestron resume")
  129  terminated by SIGHUP
  130  terminated by SIGINT (Ctrl-C)
  143  terminated by SIGTERM
`;

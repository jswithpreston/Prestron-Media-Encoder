import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "../../../src/core/ffmpeg/capabilities.js";
import {
  MIN_NODE,
  ffmpegInstallHint,
  formatDoctor,
  hasEncoder,
  journalDbPathFor,
  nodeVersionOk,
  parseDistro,
  parseProbeVersion,
  resolveOnPath,
  runDoctor,
  type DoctorDeps,
} from "../../../src/cli/doctor.js";
import { buildProgram } from "../../../src/bin/program.js";

const FFMPEG_VERSION = "ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers\n";
const FFPROBE_VERSION = "ffprobe version 7.1 Copyright (c) 2007-2024 the FFmpeg developers\n";
const ALL_ENCODERS = `Encoders:
 V..... = Video
 ------
 V....D libx265              libx265 H.265 / HEVC (codec hevc)
 A....D aac                  AAC (Advanced Audio Coding)
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
 A....D libopus              libopus Opus (codec opus)
`;
const NO_X265 = ALL_ENCODERS.split("\n")
  .filter((l) => !l.includes("libx265"))
  .join("\n");

const FEDORA = 'NAME="Fedora Linux"\nID=fedora\nVERSION_ID=41\n';
const POPOS = 'NAME="Pop!_OS"\nID=pop\nID_LIKE="ubuntu debian"\n';

function mockRunner(opts: {
  ffmpeg?: string | Error;
  ffprobe?: string | Error;
  encoders?: string;
}): ProcessRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run(binary, args) {
      calls.push([binary, ...args]);
      const isProbe = binary.includes("ffprobe");
      if (args.includes("-encoders")) {
        return Promise.resolve({ stdout: opts.encoders ?? ALL_ENCODERS, stderr: "", exitCode: 0 });
      }
      const v = isProbe ? (opts.ffprobe ?? FFPROBE_VERSION) : (opts.ffmpeg ?? FFMPEG_VERSION);
      if (v instanceof Error) return Promise.reject(v);
      return Promise.resolve({ stdout: v, stderr: "", exitCode: 0 });
    },
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "prestron-doctor-"));
});
afterEach(async () => {
  await chmod(dir, 0o700).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    runner: mockRunner({}),
    bins: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" },
    env: { PATH: "" },
    platform: "linux",
    nodeVersion: "22.13.0",
    osRelease: FEDORA,
    journalDbPath: join(dir, "data", "journal.db"),
    stateDir: join(dir, "state"),
    dataDir: join(dir, "data"),
    diskPath: dir,
    ...over,
  };
}

describe("doctor helpers", () => {
  it("parses distro id and ID_LIKE", () => {
    expect(parseDistro(FEDORA)).toEqual({ id: "fedora", like: [] });
    expect(parseDistro(POPOS)).toEqual({ id: "pop", like: ["ubuntu", "debian"] });
    expect(parseDistro(null)).toEqual({ id: null, like: [] });
  });

  it("gives an OS-specific install hint", () => {
    expect(ffmpegInstallHint("linux", FEDORA)).toContain(
      "sudo dnf swap ffmpeg-free ffmpeg --allowerasing",
    );
    expect(ffmpegInstallHint("linux", FEDORA)).toContain("RPM Fusion");
    expect(ffmpegInstallHint("linux", POPOS)).toContain("apt install ffmpeg");
    expect(ffmpegInstallHint("darwin", null)).toBe("brew install ffmpeg");
    expect(ffmpegInstallHint("win32", null)).toContain("winget");
    expect(ffmpegInstallHint("linux", null)).toContain("libx265");
  });

  it("detects encoders by type and exact name", () => {
    expect(hasEncoder(ALL_ENCODERS, "V", "libx265")).toBe(true);
    expect(hasEncoder(ALL_ENCODERS, "A", "libx265")).toBe(false);
    expect(hasEncoder(ALL_ENCODERS, "A", "aac")).toBe(true);
    expect(hasEncoder(" A....D aac_at  AudioToolbox AAC\n", "A", "aac")).toBe(false);
  });

  it("parses ffprobe versions", () => {
    expect(parseProbeVersion(FFPROBE_VERSION)?.raw).toBe("7.1");
    expect(parseProbeVersion("garbage")).toBeNull();
  });

  it("compares node versions against engines", async () => {
    expect(nodeVersionOk("22.13.0")).toBe(true);
    expect(nodeVersionOk("v23.0.1")).toBe(true);
    expect(nodeVersionOk("22.12.9")).toBe(false);
    expect(nodeVersionOk("20.18.0")).toBe(false);
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      engines: { node: string };
    };
    expect(pkg.engines.node).toBe(`>=${String(MIN_NODE.major)}.${String(MIN_NODE.minor)}`);
  });

  it("computes the journal path with flag > env > XDG precedence", () => {
    expect(journalDbPathFor("/x/a.db", { PRESTRON_DB_PATH: "/y/b.db" }, "/d")).toBe("/x/a.db");
    expect(journalDbPathFor(undefined, { PRESTRON_DB_PATH: "/y/b.db" }, "/d")).toBe("/y/b.db");
    expect(journalDbPathFor(undefined, {}, "/d")).toBe(join("/d", "journal.db"));
  });

  it("resolves binaries on PATH and explicit paths", async () => {
    const bin = join(dir, "ffmpeg");
    await writeFile(bin, "#!/bin/sh\n");
    await chmod(bin, 0o755);
    expect(await resolveOnPath("ffmpeg", { PATH: dir }, "linux")).toBe(bin);
    expect(await resolveOnPath(bin, {}, "linux")).toBe(bin);
    expect(await resolveOnPath("ffmpeg", { PATH: join(dir, "nope") }, "linux")).toBeNull();
  });
});

describe("runDoctor", () => {
  it("is healthy when everything is present and reports details", async () => {
    const r = await runDoctor(deps());
    expect(r.healthy).toBe(true);
    expect(r.ffmpeg.version).toBe("7.1");
    expect(r.ffprobe.version).toBe("7.1");
    expect(r.encoders).toEqual({
      libx265: true,
      libopus: true,
      flac: true,
      aac: true,
      libmp3lame: true,
    });
    expect(r.distro).toBe("fedora");
    expect(r.freeBytes).toBeGreaterThan(0);
    expect(r.checks.find((c) => c.id === "journal")?.detail).toContain("not created yet");
    expect(formatDoctor(r)).toMatch(/Healthy/);
  });

  it("does not create the journal, state or data directories", async () => {
    await runDoctor(deps());
    await expect(readFile(join(dir, "data", "journal.db"))).rejects.toThrow();
    await expect(mkdir(join(dir, "state"))).resolves.toBeUndefined(); // did not exist
  });

  it("fails with the Fedora RPM Fusion hint when libx265 is missing", async () => {
    const r = await runDoctor(deps({ runner: mockRunner({ encoders: NO_X265 }) }));
    expect(r.healthy).toBe(false);
    expect(r.encoders["libx265"]).toBe(false);
    const c = r.checks.find((x) => x.id === "encoder:libx265");
    expect(c?.status).toBe("fail");
    expect(c?.hint).toContain("dnf swap ffmpeg-free ffmpeg --allowerasing");
    expect(formatDoctor(r)).toContain("1 problem(s) found");
  });

  it("fails when ffmpeg cannot be run and skips the encoder listing", async () => {
    const runner = mockRunner({ ffmpeg: new Error("command not found") });
    const r = await runDoctor(deps({ runner, osRelease: POPOS }));
    expect(r.healthy).toBe(false);
    expect(r.checks.find((c) => c.id === "ffmpeg")?.status).toBe("fail");
    expect(r.checks.find((c) => c.id === "ffmpeg")?.hint).toContain("apt install ffmpeg");
    expect(r.checks.find((c) => c.id === "encoders")?.status).toBe("fail");
    expect(runner.calls.some((c) => c.includes("-encoders"))).toBe(false);
  });

  it("fails on an ffmpeg older than the minimum", async () => {
    const r = await runDoctor(
      deps({ runner: mockRunner({ ffmpeg: "ffmpeg version 4.2.7 Copyright\n" }) }),
    );
    expect(r.checks.find((c) => c.id === "ffmpeg")?.status).toBe("fail");
    expect(r.healthy).toBe(false);
  });

  it("fails on an old Node version", async () => {
    const r = await runDoctor(deps({ nodeVersion: "20.11.0" }));
    expect(r.checks.find((c) => c.id === "node")?.status).toBe("fail");
    expect(r.healthy).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    "fails when the journal location is not writable",
    async () => {
      const ro = join(dir, "ro");
      await mkdir(ro);
      await chmod(ro, 0o500);
      try {
        const r = await runDoctor(deps({ journalDbPath: join(ro, "journal.db") }));
        expect(r.checks.find((c) => c.id === "journal")?.status).toBe("fail");
        expect(r.healthy).toBe(false);
      } finally {
        await chmod(ro, 0o700);
      }
    },
  );

  it("warns (but stays healthy) on a world-writable state dir", async () => {
    const state = join(dir, "state");
    await mkdir(state);
    await chmod(state, 0o777);
    const r = await runDoctor(deps());
    const c = r.checks.find((x) => x.id === "stateDir");
    expect(c?.status).toBe("warn");
    expect(c?.hint).toContain("chmod 700");
    expect(r.healthy).toBe(true);
  });

  it("reports an existing writable journal", async () => {
    await mkdir(join(dir, "data"));
    await writeFile(join(dir, "data", "journal.db"), "");
    const r = await runDoctor(deps());
    expect(r.checks.find((c) => c.id === "journal")?.detail).toContain("(writable)");
  });
});

describe("doctor command", () => {
  it("is registered on the program", () => {
    expect(
      buildProgram("0.0.0")
        .commands.map((c) => c.name())
        .includes("doctor"),
    ).toBe(true);
  });
});

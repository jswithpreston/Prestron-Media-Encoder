import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommanderError } from "commander";
import { buildProgram } from "../../../src/bin/program.js";
import { ExitError } from "../../../src/cli/errors.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function quiet(program: ReturnType<typeof buildProgram>): string[] {
  const written: string[] = [];
  const cfg = {
    writeOut: (s: string) => void written.push(s),
    writeErr: (s: string) => void written.push(s),
  };
  program.configureOutput(cfg);
  for (const c of program.commands) c.configureOutput(cfg);
  return written;
}

describe("bin argument routing", () => {
  it("registers every documented subcommand including status and verify", () => {
    const names = buildProgram("0.0.0").commands.map((c) => c.name());
    expect(names).toEqual(
      expect.arrayContaining([
        "scan",
        "analyze",
        "encode",
        "resume",
        "status",
        "verify",
        "clean",
        "report",
        "profiles",
        "doctor",
      ]),
    );
  });

  it("--help shows help (exit 0) instead of launching the TUI", async () => {
    const p = buildProgram("1.2.3");
    const out = quiet(p);
    await expect(p.parseAsync(["node", "prestron", "--help"])).rejects.toMatchObject({
      exitCode: 0,
      code: "commander.helpDisplayed",
    });
    const text = out.join("");
    expect(text).toContain("Exit codes:");
    expect(text).toContain("--no-mouse");
    expect(text).toContain("143");
  });

  it("-h and -v are routed to commander (help / version)", async () => {
    const p = buildProgram("1.2.3");
    const out = quiet(p);
    await expect(p.parseAsync(["node", "prestron", "-v"])).rejects.toBeInstanceOf(CommanderError);
    expect(out.join("")).toContain("v1.2.3");
    const p2 = buildProgram("1.2.3");
    quiet(p2);
    await expect(p2.parseAsync(["node", "prestron", "-h"])).rejects.toMatchObject({ exitCode: 0 });
  });

  it("a path named './scan' is treated as the TUI path, not the scan subcommand", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const p = buildProgram("0.0.0");
    quiet(p);
    // vitest has no TTY: the default (TUI) action refuses with usage error 2
    await expect(p.parseAsync(["node", "prestron", "./scan"])).rejects.toMatchObject({
      exitCode: 2,
    });
    await expect(
      buildProgram("0.0.0").parseAsync(["node", "prestron", "./scan"]),
    ).rejects.toBeInstanceOf(ExitError);
    expect(err.mock.calls.flat().join("")).toContain("needs a terminal");
  });

  it("without a TTY the TUI prints usage and exits 2", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const p = buildProgram("0.0.0");
    quiet(p);
    await expect(p.parseAsync(["node", "prestron"])).rejects.toMatchObject({ exitCode: 2 });
  });

  it("the literal word 'scan' still runs the scan subcommand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prestron-bin-"));
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const p = buildProgram("0.0.0");
      quiet(p);
      await p.parseAsync(["node", "prestron", "scan", dir]);
      expect(log.mock.calls.flat().join("")).toContain("No video files found");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags after a subcommand are not mistaken for the path argument", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prestron-bin-"));
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const p = buildProgram("0.0.0");
      quiet(p);
      await p
        .parseAsync(["node", "prestron", "scan", "--ffmpeg-path", "/usr/bin/ffmpeg", dir])
        .catch((e: unknown) => {
          throw e;
        });
      expect(log.mock.calls.flat().join("")).toContain(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

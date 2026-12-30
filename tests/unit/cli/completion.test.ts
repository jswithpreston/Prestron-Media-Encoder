import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProgram } from "../../../src/bin/program.js";
import { generateCompletion, modelOf, SHELLS } from "../../../src/cli/completion.js";
import { CONFIG_KEYS } from "../../../src/cli/config.js";
import { MEDIA_KINDS } from "../../../src/core/media/kind.js";

const program = buildProgram("0.0.0");

function has(bin: string): boolean {
  return spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0;
}

describe("completion model", () => {
  it("is built from the commander program", () => {
    const m = modelOf(program);
    const names = m.subcommands.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining(["scan", "encode", "resume", "config", "completion", "status"]),
    );
    const encode = m.subcommands.find((s) => s.name === "encode");
    const kind = encode?.options.find((o) => o.long === "--kind");
    expect(kind?.values).toEqual(MEDIA_KINDS);
    expect(encode?.options.find((o) => o.long === "--ffmpeg-path")?.file).toBe(true);
    const config = m.subcommands.find((s) => s.name === "config");
    expect(config?.subcommands.map((s) => s.name)).toEqual(
      expect.arrayContaining(["get", "set", "unset", "edit", "path", "list"]),
    );
    expect(config?.subcommands.find((s) => s.name === "get")?.argChoices).toEqual(CONFIG_KEYS);
    expect(m.subcommands.find((s) => s.name === "completion")?.argChoices).toEqual(SHELLS);
  });
});

describe.each(SHELLS)("%s script", (shell) => {
  const script = generateCompletion(shell, program);

  it("mentions every command, option and kind value", () => {
    for (const c of program.commands) expect(script).toContain(c.name());
    expect(script).toContain("dry-run");
    expect(script).toContain("naming-template");
    for (const k of MEDIA_KINDS) expect(script).toContain(k);
    expect(script).toContain("kinds.anime.crf");
  });
});

describe("generated scripts are valid shell", () => {
  it.skipIf(!has("bash"))("bash parses and completes", () => {
    const dir = mkdtempSync(join(tmpdir(), "prestron-comp-"));
    try {
      const file = join(dir, "prestron.bash");
      writeFileSync(file, generateCompletion("bash", program));
      expect(spawnSync("bash", ["-n", file]).status).toBe(0);
      const probe = `
source "${file}"
t() { COMP_WORDS=("$@"); COMP_CWORD=$((\${#COMP_WORDS[@]}-1)); COMPREPLY=(); _prestron; echo "\${COMPREPLY[*]}"; }
t prestron en
t prestron encode --kind an
t prestron config ""
t prestron config get kinds.musicV
t prestron completion ""
t prestron resume --au
`;
      const r = spawnSync("bash", ["-c", probe], { cwd: dir, encoding: "utf8" });
      expect(r.status).toBe(0);
      const lines = r.stdout.trim().split("\n");
      expect(lines[0]).toBe("encode");
      expect(lines[1]).toBe("anime");
      expect(lines[2]?.split(" ")).toEqual(
        expect.arrayContaining(["get", "set", "unset", "edit", "path", "list"]),
      );
      expect(lines[3]?.split(" ")).toContain("kinds.musicVideo.crf");
      expect(lines[4]).toBe("bash zsh fish");
      expect(lines[5]).toBe("--audio");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!has("zsh"))("zsh parses", () => {
    const r = spawnSync("zsh", ["-n"], { input: generateCompletion("zsh", program) });
    expect(r.status).toBe(0);
  });

  it.skipIf(!has("fish"))("fish parses", () => {
    const r = spawnSync("fish", ["-n"], { input: generateCompletion("fish", program) });
    expect(r.status).toBe(0);
  });
});

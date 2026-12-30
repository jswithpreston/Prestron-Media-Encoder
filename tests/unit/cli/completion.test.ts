import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProgram } from "../../../src/bin/program.js";
import {
  allKindOptionIds,
  generateCompletion,
  kindOptionIds,
  modelOf,
  SHELLS,
} from "../../../src/cli/completion.js";
import { CONFIG_KEYS } from "../../../src/cli/config.js";
import { MEDIA_KINDS } from "../../../src/core/media/kind.js";
import { KIND_PRESETS } from "../../../src/core/media/presets.js";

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

describe("kind option values", () => {
  it("--option completes every kind option id, sorted and unique", () => {
    const ids = allKindOptionIds();
    for (const k of MEDIA_KINDS)
      for (const o of KIND_PRESETS[k].options) expect(ids).toContain(o.id);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    const encode = modelOf(program).subcommands.find((s) => s.name === "encode");
    const opt = encode?.options.find((o) => o.long === "--option");
    expect(opt?.values).toEqual(ids);
    expect(opt?.repeatable).toBe(true);
  });

  it("kindOptionIds follows the preset's option order", () => {
    expect(kindOptionIds("music")).toEqual(KIND_PRESETS.music.options.map((o) => o.id));
  });

  it("covers the kinds, doctor and clean commands and their flags", () => {
    const m = modelOf(program);
    const flags = (n: string) =>
      m.subcommands.find((s) => s.name === n)?.options.map((o) => o.long);
    expect(flags("kinds")).toEqual(expect.arrayContaining(["--json"]));
    expect(flags("doctor")).toEqual(
      expect.arrayContaining(["--json", "--path", "--db", "--ffmpeg-path", "--ffprobe-path"]),
    );
    expect(flags("clean")).toEqual(
      expect.arrayContaining(["--dry-run", "--yes", "--json", "--rebuild-journal", "--db"]),
    );
  });

  it("zsh marks --option repeatable and narrows it with a helper", () => {
    const z = generateCompletion("zsh", program);
    expect(z).toContain("'*--option=[");
    expect(z).toContain(":option:_prestron_kind_options");
    expect(z).toContain(`music) ids=(${kindOptionIds("music").join(" ")})`);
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
t prestron encode --kind music --option ""
t prestron encode --kind = series --option crf
t prestron encode --option crf-1
t prestron kin
t prestron kinds --
t prestron doctor --
t prestron clean --
t prestron resume --kind anime --option subs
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
      expect(lines[6]?.split(" ")).toEqual(kindOptionIds("music"));
      expect(lines[7]).toBe("crf-20-slow crf-24");
      expect(lines[8]).toBe("crf-17 crf-18");
      expect(lines[9]).toBe("kinds");
      expect(lines[10]?.split(" ")).toEqual(expect.arrayContaining(["--json", "--help"]));
      expect(lines[11]?.split(" ")).toEqual(
        expect.arrayContaining(["--json", "--path", "--db", "--ffmpeg-path"]),
      );
      expect(lines[12]?.split(" ")).toEqual(
        expect.arrayContaining(["--dry-run", "--yes", "--json", "--rebuild-journal"]),
      );
      expect(lines[13]).toBe("subs-eng-jpn");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!has("zsh"))("zsh parses", () => {
    const r = spawnSync("zsh", ["-n"], { input: generateCompletion("zsh", program) });
    expect(r.status).toBe(0);
  });

  it.skipIf(!has("zsh"))("zsh narrows --option to the earlier --kind", () => {
    const dir = mkdtempSync(join(tmpdir(), "prestron-comp-"));
    try {
      const file = join(dir, "_prestron");
      writeFileSync(file, generateCompletion("zsh", program));
      // Stub the completion system: compadd -a NAME prints the array.
      const probe = `
compdef() { :; }
compadd() { [[ $1 == -a ]] && print -r -- \${(P)2}; }
source "${file}"
words=(encode --kind music --option ""); CURRENT=5; _prestron_kind_options
words=(encode --kind=movie --option ""); CURRENT=4; _prestron_kind_options
words=(encode --option ""); CURRENT=3; _prestron_kind_options
`;
      const r = spawnSync("zsh", ["-f", "-c", probe], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const lines = r.stdout.trim().split("\n");
      expect(lines[0]?.split(" ")).toEqual(kindOptionIds("music"));
      expect(lines[1]?.split(" ")).toEqual(kindOptionIds("movie"));
      expect(lines[2]?.split(" ")).toEqual(allKindOptionIds());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!has("fish"))("fish parses", () => {
    const r = spawnSync("fish", ["-n"], { input: generateCompletion("fish", program) });
    expect(r.status).toBe(0);
  });
});

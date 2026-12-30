import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONFIG_KEYS,
  CONFIG_TEMPLATE,
  ConfigError,
  activateConfigFromDisk,
  coerceConfigValue,
  configPath,
  flattenConfig,
  getActiveConfig,
  getConfigValue,
  loadConfigFile,
  parseConfig,
  saveConfigFile,
  setActiveConfig,
  setConfigValue,
} from "../../../src/cli/config.js";
import { makeConfigCommand, type ConfigIo } from "../../../src/cli/configCommand.js";
import { ExitError } from "../../../src/cli/errors.js";
import { buildProgram } from "../../../src/bin/program.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prestron-config-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setActiveConfig(null);
});

describe("configPath", () => {
  it("PRESTRON_CONFIG > XDG_CONFIG_HOME > ~/.config", () => {
    expect(configPath({ PRESTRON_CONFIG: "/x/c.toml", XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe(
      "/x/c.toml",
    );
    expect(configPath({ XDG_CONFIG_HOME: "/xdg" }, "/home/u")).toBe("/xdg/prestron/config.toml");
    expect(configPath({}, "/home/u")).toBe("/home/u/.config/prestron/config.toml");
    // A relative XDG_CONFIG_HOME is invalid per the spec and ignored.
    expect(configPath({ XDG_CONFIG_HOME: "rel" }, "/home/u")).toBe(
      "/home/u/.config/prestron/config.toml",
    );
  });
});

describe("parseConfig", () => {
  it("parses every section", () => {
    const cfg = parseConfig(`
[defaults]
kind = "series"
crf = 22
preset = "slow"
branding = false
naming_template = "{title}.{ext}"

[kinds.anime]
crf = 19
preset = "slower"
audio = "flac"

[kinds.music]
audio = "aac"
audio_bitrate = 192

[binaries]
ffmpeg = "/opt/ffmpeg"

[scan]
ignore_dirs = ["Extras", "Featurettes"]
`);
    expect(cfg.defaults).toMatchObject({
      kind: "series",
      crf: 22,
      preset: "slow",
      branding: false,
    });
    expect(cfg.kinds?.anime).toEqual({ crf: 19, preset: "slower", audio: "flac" });
    expect(cfg.kinds?.music?.audio_bitrate).toBe(192);
    expect(cfg.binaries?.ffmpeg).toBe("/opt/ffmpeg");
    expect(cfg.scan?.ignore_dirs).toEqual(["Extras", "Featurettes"]);
  });

  it("an empty file is an empty config", () => {
    expect(parseConfig("")).toEqual({});
  });

  it("the commented template is valid", () => {
    expect(() => parseConfig(CONFIG_TEMPLATE)).not.toThrow();
  });

  it("rejects bad TOML, unknown keys and out-of-range values", () => {
    expect(() => parseConfig("[defaults\ncrf = 1")).toThrow(/invalid TOML/);
    expect(() => parseConfig("[defaults]\ncfr = 20")).toThrow(ConfigError);
    expect(() => parseConfig("[kinds.cartoon]\ncrf = 20")).toThrow(ConfigError);
    expect(() => parseConfig("[defaults]\ncrf = 80")).toThrow(/defaults\.crf/);
    expect(() => parseConfig('[defaults]\npreset = "warp"')).toThrow(ConfigError);
    expect(() => parseConfig('[defaults]\nkind = "cartoon"')).toThrow(ConfigError);
    expect(() => parseConfig("[defaults]\ncrf = 20.5")).toThrow(ConfigError);
  });
});

describe("dotted keys", () => {
  it("lists every kind's keys", () => {
    expect(CONFIG_KEYS).toContain("kinds.musicVideo.crf");
    expect(CONFIG_KEYS).toContain("binaries.ffprobe");
    expect(CONFIG_KEYS).toContain("scan.ignore_dirs");
  });

  it("coerces typed values", () => {
    expect(coerceConfigValue("kinds.anime.crf", "19")).toBe(19);
    expect(coerceConfigValue("defaults.branding", "off")).toBe(false);
    expect(coerceConfigValue("defaults.branding", "yes")).toBe(true);
    expect(coerceConfigValue("scan.ignore_dirs", " A, B ,,")).toEqual(["A", "B"]);
    expect(() => coerceConfigValue("kinds.anime.crf", "high")).toThrow(ConfigError);
    expect(() => coerceConfigValue("defaults.preset", "warp")).toThrow(ConfigError);
    expect(() => coerceConfigValue("defaults.branding", "maybe")).toThrow(ConfigError);
    expect(() => coerceConfigValue("nope.key", "1")).toThrow(/Unknown config key/);
  });

  it("set / get / unset return new validated configs", () => {
    const a = setConfigValue({}, "kinds.anime.crf", 19);
    expect(getConfigValue(a, "kinds.anime.crf")).toBe(19);
    expect(getConfigValue(a, "kinds.movie.crf")).toBeUndefined();
    const b = setConfigValue(a, "binaries.ffmpeg", "/x/ffmpeg");
    expect(flattenConfig(b)).toEqual([
      ["kinds.anime.crf", 19],
      ["binaries.ffmpeg", "/x/ffmpeg"],
    ]);
    const c = setConfigValue(b, "kinds.anime.crf", undefined);
    expect(c).toEqual({ binaries: { ffmpeg: "/x/ffmpeg" } });
    expect(() => setConfigValue({}, "kinds.anime.crf", 99)).toThrow(ConfigError);
    // The input is never mutated.
    expect(a).toEqual({ kinds: { anime: { crf: 19 } } });
  });
});

describe("load / save", () => {
  it("a missing file loads as empty; save round-trips", () => {
    const p = join(dir, "sub", "config.toml");
    expect(loadConfigFile(p)).toEqual({});
    saveConfigFile({ defaults: { crf: 21 }, scan: { ignore_dirs: ["X"] } }, p);
    expect(readFileSync(p, "utf8")).toContain("crf = 21");
    expect(loadConfigFile(p)).toEqual({ defaults: { crf: 21 }, scan: { ignore_dirs: ["X"] } });
  });

  it("activateConfigFromDisk sets the active config and maps errors to usage exits", () => {
    const p = join(dir, "config.toml");
    writeFileSync(p, "[kinds.anime]\ncrf = 18\n");
    activateConfigFromDisk(p);
    expect(getActiveConfig().kinds?.anime?.crf).toBe(18);
    writeFileSync(p, "[defaults]\nbogus = 1\n");
    try {
      activateConfigFromDisk(p);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ExitError);
      expect((err as ExitError).exitCode).toBe(2);
      expect((err as ExitError).message).toContain("bogus");
    }
  });
});

describe("prestron config command", () => {
  function setup(extra: Partial<ConfigIo> = {}) {
    const out: string[] = [];
    const file = join(dir, "config.toml");
    const cmd = makeConfigCommand({
      out: (s) => void out.push(s),
      path: () => file,
      env: {},
      ...extra,
    });
    cmd.exitOverride();
    for (const c of cmd.commands) {
      c.exitOverride();
      c.configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
    }
    const run = (...args: string[]) => cmd.parseAsync(args, { from: "user" });
    return { out, file, run };
  }

  it("path, set, get, list, unset", async () => {
    const { out, file, run } = setup();
    await run("path");
    expect(out.pop()).toBe(file);
    await run("list");
    expect(out.pop()).toContain("No settings");
    await run("set", "kinds.anime.crf", "19");
    expect(out.pop()).toBe("kinds.anime.crf = 19");
    await run("set", "scan.ignore_dirs", "Extras,Samples");
    await run("get", "kinds.anime.crf");
    expect(out.pop()).toBe("19");
    await run("get", "scan.ignore_dirs");
    expect(out.pop()).toBe("Extras,Samples");
    out.length = 0;
    await run("list");
    expect(out).toEqual(["kinds.anime.crf = 19", 'scan.ignore_dirs = ["Extras", "Samples"]']);
    await run("unset", "kinds.anime.crf");
    expect(loadConfigFile(file)).toEqual({ scan: { ignore_dirs: ["Extras", "Samples"] } });
    await expect(run("get", "kinds.anime.crf")).rejects.toMatchObject({ exitCode: 1 });
  });

  it("rejects unknown keys and invalid values without writing", async () => {
    const { file, run } = setup();
    await expect(run("set", "kinds.cartoon.crf", "1")).rejects.toThrow();
    await expect(run("set", "kinds.anime.crf", "99")).rejects.toMatchObject({ exitCode: 2 });
    expect(existsSync(file)).toBe(false);
  });

  it("edit creates the template, runs the editor and validates the result", async () => {
    const calls: string[] = [];
    const { out, file, run } = setup({
      env: { EDITOR: "myeditor" },
      runEditor: (editor, f) => {
        calls.push(`${editor} ${f}`);
        return 0;
      },
    });
    await run("edit");
    expect(calls).toEqual([`myeditor ${file}`]);
    expect(readFileSync(file, "utf8")).toBe(CONFIG_TEMPLATE);
    expect(out.pop()).toContain("Saved");

    writeFileSync(file, "[defaults]\ncrf = 400\n");
    await expect(run("edit")).rejects.toMatchObject({ exitCode: 2 });
  });

  it("edit reports a failing editor", async () => {
    const { run } = setup({ runEditor: () => 3 });
    await expect(run("edit")).rejects.toMatchObject({ exitCode: 1 });
  });
});

describe("program loads config.toml before commands", () => {
  it("a broken file fails normal commands with exit 2 but not `config` or `completion`", async () => {
    const file = join(dir, "config.toml");
    writeFileSync(file, "[defaults]\nbogus = true\n");
    const prev = process.env["PRESTRON_CONFIG"];
    process.env["PRESTRON_CONFIG"] = file;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await buildProgram("0.0.0").parseAsync(["node", "prestron", "config", "path"]);
      expect(log).toHaveBeenCalledWith(file);
      await buildProgram("0.0.0").parseAsync(["node", "prestron", "completion", "bash"]);
      await expect(
        buildProgram("0.0.0").parseAsync(["node", "prestron", "scan", dir]),
      ).rejects.toMatchObject({ exitCode: 2 });

      writeFileSync(file, '[scan]\nignore_dirs = ["Extras"]\n');
      await buildProgram("0.0.0").parseAsync(["node", "prestron", "scan", dir]);
      expect(getActiveConfig().scan?.ignore_dirs).toEqual(["Extras"]);
    } finally {
      log.mockRestore();
      write.mockRestore();
      if (prev === undefined) delete process.env["PRESTRON_CONFIG"];
      else process.env["PRESTRON_CONFIG"] = prev;
    }
  });
});

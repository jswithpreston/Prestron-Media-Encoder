import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  folderMemoryPath,
  forgetFolderMemory,
  loadFolderMemory,
  saveFolderMemory,
} from "../../../src/cli/folderMemory.js";

let dir: string;
let mem: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prestron-mem-"));
  mem = join(dir, "state", "folders.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("folderMemoryPath", () => {
  it("PRESTRON_FOLDER_MEMORY > XDG_STATE_HOME > ~/.local/state", () => {
    expect(folderMemoryPath({ PRESTRON_FOLDER_MEMORY: "/m.json" }, "/h")).toBe("/m.json");
    expect(folderMemoryPath({ XDG_STATE_HOME: "/s" }, "/h")).toBe("/s/prestron/folders.json");
    expect(folderMemoryPath({}, "/h")).toBe("/h/.local/state/prestron/folders.json");
  });
});

describe("folder memory", () => {
  it("returns null for an unknown folder or a missing file", () => {
    expect(loadFolderMemory(dir, mem)).toBeNull();
  });

  it("saves, merges and reloads per folder", () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    expect(saveFolderMemory(a, { kind: "anime", crf: 18 }, mem)).toBe(true);
    expect(saveFolderMemory(b, { kind: "music", audio: "flac" }, mem)).toBe(true);
    expect(saveFolderMemory(a, { preset: "slow" }, mem)).toBe(true);
    expect(loadFolderMemory(a, mem)).toEqual({ kind: "anime", crf: 18, preset: "slow" });
    expect(loadFolderMemory(b, mem)).toEqual({ kind: "music", audio: "flac" });
    // null clears a remembered value without dropping the rest
    saveFolderMemory(a, { crf: null }, mem);
    expect(loadFolderMemory(a, mem)).toEqual({ kind: "anime", crf: null, preset: "slow" });
  });

  it("keys folders by realpath, so a symlink shares the entry", () => {
    const real = join(dir, "real");
    const link = join(dir, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    saveFolderMemory(link, { kind: "movie" }, mem);
    expect(loadFolderMemory(real, mem)).toEqual({ kind: "movie" });
    const raw = JSON.parse(readFileSync(mem, "utf8")) as { folders: Record<string, unknown> };
    expect(Object.keys(raw.folders)).toEqual([real]);
  });

  it("treats a corrupt or foreign file as empty and recovers on the next save", () => {
    mkdirSync(join(dir, "state"));
    writeFileSync(mem, "{not json");
    expect(loadFolderMemory(dir, mem)).toBeNull();
    writeFileSync(mem, JSON.stringify({ version: 9, folders: {} }));
    expect(loadFolderMemory(dir, mem)).toBeNull();
    expect(saveFolderMemory(dir, { kind: "series" }, mem)).toBe(true);
    expect(loadFolderMemory(dir, mem)).toEqual({ kind: "series" });
  });

  it("drops an invalid remembered preset instead of failing", () => {
    // Save through the API (the key is the realpath), then tamper with the preset.
    saveFolderMemory(dir, { kind: "anime" }, mem);
    const raw = JSON.parse(readFileSync(mem, "utf8")) as {
      folders: Record<string, { preset?: string }>;
    };
    for (const k of Object.keys(raw.folders))
      raw.folders[k] = { ...raw.folders[k], preset: "warp" };
    writeFileSync(mem, JSON.stringify(raw));
    expect(loadFolderMemory(dir, mem)).toEqual({ kind: "anime", preset: null });
  });

  it("forget removes only that folder", () => {
    const a = join(dir, "a");
    mkdirSync(a);
    saveFolderMemory(a, { kind: "anime" }, mem);
    saveFolderMemory(dir, { kind: "movie" }, mem);
    expect(forgetFolderMemory(a, mem)).toBe(true);
    expect(forgetFolderMemory(a, mem)).toBe(false);
    expect(loadFolderMemory(a, mem)).toBeNull();
    expect(loadFolderMemory(dir, mem)).toEqual({ kind: "movie" });
  });

  it("never throws when the file cannot be written", () => {
    const blocker = join(dir, "file");
    writeFileSync(blocker, "x");
    expect(saveFolderMemory(dir, { kind: "anime" }, join(blocker, "sub", "folders.json"))).toBe(
      false,
    );
  });
});

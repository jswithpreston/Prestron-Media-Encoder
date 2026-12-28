import { describe, it, expect } from "vitest";
import { suggestCommand } from "../../../src/ui/suggest.js";
import { ALL_COMMANDS } from "../../../src/ui/components/SlashPalette.js";
import { cycleValue, DEFAULT_SETTINGS } from "../../../src/ui/screens/SettingsScreen.js";

const names = ALL_COMMANDS.map((c) => c.name as string);

describe("suggestCommand", () => {
  it("suggests by prefix and by small typos", () => {
    expect(suggestCommand("enc", names)).toBe("encode");
    expect(suggestCommand("ecnode", names)).toBe("encode");
    expect(suggestCommand("verfy", names)).toBe("verify");
    expect(suggestCommand("reusme", names)).toBe("resume");
  });
  it("returns null for gibberish", () => {
    expect(suggestCommand("zzzzzzzz", names)).toBeNull();
    expect(suggestCommand("", names)).toBeNull();
  });
});

describe("CRF cycling can return to auto", () => {
  it("wraps 51 -> auto and 0 -> auto when wrap is enabled", () => {
    let s = { ...DEFAULT_SETTINGS, crfOverride: 51 };
    s = cycleValue("crfOverride", s, 1, true);
    expect(s.crfOverride).toBeNull();
    s = { ...s, crfOverride: 0 };
    s = cycleValue("crfOverride", s, -1, true);
    expect(s.crfOverride).toBeNull();
  });
  it("leaves auto into a sensible value", () => {
    const s = cycleValue("crfOverride", { ...DEFAULT_SETTINGS, crfOverride: null }, 1, true);
    expect(s.crfOverride).toBe(18);
  });
});

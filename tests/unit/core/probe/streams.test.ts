/**
 * Unit tests: probe stream selection, HDR/DV side data, timeouts (CORE-H1/H3/M1, SEC-L1)
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { probeFile, ProbeError } from "../../../../src/core/probe/index.js";
import type { ProcessRunner } from "../../../../src/core/ffmpeg/capabilities.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/probes");

function probeFixtureRunner(name: string): ProcessRunner {
  const content = readFileSync(join(FIXTURES, name), "utf8");
  return { run: () => Promise.resolve({ stdout: content, stderr: "", exitCode: 0 }) };
}

describe("probeFile — attached pictures (CORE-H1)", () => {
  it("skips attached_pic streams when choosing the primary video stream", async () => {
    const info = await probeFile("/m/album.mp4", probeFixtureRunner("attached-pic.json"));
    expect(info.video.codec).toBe("h264");
    expect(info.video.width).toBe(1920);
    expect(info.videoStreamIndex).toBe(1);
    expect(info.coverArt).toEqual([{ index: 0, codec: "mjpeg", attachedPic: true }]);
    expect(info.extraVideoStreams).toEqual([]);
  });

  it("throws when the only video-typed stream is cover art", async () => {
    const json = JSON.stringify({
      streams: [
        { index: 0, codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
      ],
      format: { format_name: "mp3", duration: "10", size: "100" },
    });
    const runner: ProcessRunner = {
      run: () => Promise.resolve({ stdout: json, stderr: "", exitCode: 0 }),
    };
    await expect(probeFile("/m/song.mp3", runner)).rejects.toThrow(/only cover art/);
  });
});

describe("probeFile — HDR / Dolby Vision (CORE-H3)", () => {
  it("parses Dolby Vision profile 5", async () => {
    const info = await probeFile("/m/dv5.mkv", probeFixtureRunner("dv-profile5.json"));
    expect(info.video.isDolbyVision).toBe(true);
    expect(info.video.doviProfile).toBe(5);
    expect(info.video.doviLevel).toBe(6);
    expect(info.video.doviBlCompatibilityId).toBe(0);
  });

  it("builds x265 master-display / max-cll strings and detects HDR10+", async () => {
    const info = await probeFile("/m/hdr.mkv", probeFixtureRunner("hdr10-mastered.json"));
    expect(info.video.masteringDisplay).toBe(
      "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50)",
    );
    expect(info.video.maxCll).toBe("1000,400");
    expect(info.video.isHdr10Plus).toBe(true);
    expect(info.video.hdrFormat).toBe("HDR10");
  });

  it("leaves HDR fields undefined for SDR sources", async () => {
    const info = await probeFile("/m/x.mkv", probeFixtureRunner("h264-1080p-high.json"));
    expect(info.video.masteringDisplay).toBeUndefined();
    expect(info.video.doviProfile).toBeUndefined();
  });

  it("reads rotation side data", async () => {
    const info = await probeFile("/m/phone.mp4", probeFixtureRunner("rotated.json"));
    expect(info.video.rotation).toBe(-90);
  });
});

describe("probeFile — process guard and timeouts (CORE-M1, SEC-L1)", () => {
  it("passes an absolute path, protocol whitelist, timeout and signal to the runner", async () => {
    const run = vi.fn(() =>
      Promise.resolve({
        stdout: readFileSync(join(FIXTURES, "h264-1080p-high.json"), "utf8"),
        stderr: "",
        exitCode: 0,
      }),
    );
    await probeFile("rel/file.mkv", { run }, { timeoutMs: 1234 });
    const calls = run.mock.calls as unknown as [
      string,
      string[],
      { timeoutMs?: number; signal?: AbortSignal },
    ][];
    const [, args, opts] = calls[0] as [
      string,
      string[],
      { timeoutMs?: number; signal?: AbortSignal },
    ];
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    expect(args[args.length - 1]?.startsWith("/")).toBe(true);
    expect(opts.timeoutMs).toBe(1234);
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it("clears the timeout timer after a successful probe", async () => {
    const spy = vi.spyOn(globalThis, "clearTimeout");
    await probeFile("/m/x.mkv", probeFixtureRunner("h264-1080p-high.json"), { timeoutMs: 60_000 });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("aborts the runner signal on timeout", async () => {
    let seen: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: (_b, _a, o) => {
        seen = o?.signal;
        return new Promise(() => undefined);
      },
    };
    await expect(probeFile("/m/x.mkv", runner, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      ProbeError,
    );
    expect(seen?.aborted).toBe(true);
  });
});

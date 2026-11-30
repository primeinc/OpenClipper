import { beforeEach, describe, expect, it, vi } from "vitest";
import { canEncodeVideo } from "mediabunny";
import { resolveClipperEncoderConfig } from "./encoder-config.util";

vi.mock("mediabunny", () => ({ canEncodeVideo: vi.fn() }));
const canEncode = vi.mocked(canEncodeVideo);

describe("export encoder preferences", () => {
  beforeEach(() => canEncode.mockReset());

  it.each(["prefer-hardware", "prefer-software"] as const)("honors explicit %s", async (mode) => {
    canEncode.mockResolvedValue(true);
    const config = await resolveClipperEncoderConfig(1280, 720, 2_000_000, undefined, mode);
    expect(config.hardwareAcceleration).toBe(mode);
    expect(canEncode).toHaveBeenCalledWith("avc", expect.objectContaining({ hardwareAcceleration: mode }));
  });

  it("does not silently switch away from an unsupported explicit preference", async () => {
    canEncode.mockResolvedValue(false);
    await expect(resolveClipperEncoderConfig(1280, 720, 2_000_000, undefined, "prefer-software"))
      .rejects.toThrow("prefer-software");
    expect(canEncode.mock.calls).toHaveLength(3);
    expect(canEncode.mock.calls.every(([, cfg]) => cfg?.hardwareAcceleration === "prefer-software")).toBe(true);
  });

  it("tries compatible profiles before automatic software fallback", async () => {
    canEncode.mockImplementation(async (_codec, cfg) => cfg?.hardwareAcceleration === "prefer-software");
    const result = await resolveClipperEncoderConfig(1280, 720, 2_000_000);
    expect(result.hardwareAcceleration).toBe("prefer-software");
    expect(canEncode.mock.calls.map(([, cfg]) => cfg?.hardwareAcceleration))
      .toEqual(["no-preference", "no-preference", "no-preference", "prefer-software"]);
  });
});

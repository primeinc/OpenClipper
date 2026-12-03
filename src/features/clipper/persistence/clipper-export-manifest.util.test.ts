import { describe, expect, it } from "vitest";
import { buildClipperExportFileName } from "./clipper-export-manifest.util";

describe("buildClipperExportFileName", () => {
  const time = new Date("2026-11-30T09:00:00.000Z");
  const ids = [
    "a5e58929-96cb-421f-824e-0790ad118f65",
    "5e8b425f-58b5-4bd5-bc5c-23280b13142b",
    "c5e6abe4-6918-4824-ac65-46af495f66e0",
  ];

  it("isolates simultaneous formats even when a custom template omits platform", () => {
    const paths = ["youtube", "vertical-short", "vertical-reels"].map((format, i) =>
      buildClipperExportFileName("{name}-clip-{clip}", "sample", format, 0, time, ids[i]!)
    );
    expect(new Set(paths).size).toBe(3);
    for (const [i, path] of paths.entries()) {
      expect(path).toBe("sample-clip-01-20261130-090000-" + ids[i] + ".mp4");
    }
  });

  it("isolates repeated renders of the same clip and format within one second", () => {
    const paths = ids.map(id =>
      buildClipperExportFileName("{name}-clip-{clip}-{platform}", "sample", "youtube", 0, time, id)
    );
    expect(new Set(paths).size).toBe(ids.length);
  });
});

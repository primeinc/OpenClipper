import { describe, it, expect } from "vitest";
import { parseClipperTrimMetadata } from "./clipper-persistence-schemas.util";

describe("trim metadata restore eligibility", () => {
  it("rejects legacy trims produced by the PTS cutoff", () => {
    expect(parseClipperTrimMetadata({ clipStart: 2, clipEnd: 9 })).toBeNull();
    expect(parseClipperTrimMetadata({ packetCopyVersion: 1, clipStart: 2, clipEnd: 9 })).toBeNull();
    expect(parseClipperTrimMetadata({ packetCopyVersion: 2, clipStart: 2, clipEnd: 9 })).toBeNull();
  });

  it("accepts a newly generated range without changing the selected boundaries", () => {
    const metadata = { packetCopyVersion: 3, clipStart: 2, clipEnd: 9 };
    expect(parseClipperTrimMetadata(metadata)).toEqual(metadata);
  });
});

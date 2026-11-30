import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocalDiagnosticReport, isLocalDiagnosticsEnabled, recordLocalDiagnostic, setLocalDiagnosticsEnabled } from "./local-diagnostics.util";

vi.mock("./platform.util", () => ({ isTauri: () => false }));
afterEach(async () => { await setLocalDiagnosticsEnabled(false); });

describe("session-only local diagnostics", () => {
  it("does not collect anything by default", () => {
    expect(isLocalDiagnosticsEnabled()).toBe(false);
    recordLocalDiagnostic("should-not-appear", { data: "private" });
    expect(JSON.parse(getLocalDiagnosticReport()).events).toEqual([]);
  });
  it("collects only after opt-in, bounds reports and clears them upon revocation", async () => {
    await setLocalDiagnosticsEnabled(true);
    for (let i = 0; i < 205; i++) recordLocalDiagnostic("test", { index: i });
    const events = JSON.parse(getLocalDiagnosticReport()).events;
    expect(events).toHaveLength(200);
    expect(events[0].fields.index).toBe(5);
    await setLocalDiagnosticsEnabled(false);
    recordLocalDiagnostic("after-revocation");
    expect(JSON.parse(getLocalDiagnosticReport()).events).toEqual([]);
  });
});

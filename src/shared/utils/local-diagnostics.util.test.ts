import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocalDiagnosticReport, isLocalDiagnosticsEnabled, recordLocalDiagnostic, setLocalDiagnosticsEnabled, isReplayCaptureEnabled, setReplayCaptureEnabled } from "./local-diagnostics.util";

vi.mock("./platform.util", () => ({ isTauri: () => false }));
afterEach(async () => { await setLocalDiagnosticsEnabled(false); await setReplayCaptureEnabled(false); });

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

it("keeps replay opt-in independent of general diagnostics", async () => {
  expect(isReplayCaptureEnabled()).toBe(false);
  await setLocalDiagnosticsEnabled(true);
  expect(isReplayCaptureEnabled()).toBe(false);
  await setReplayCaptureEnabled(true);
  await setLocalDiagnosticsEnabled(false);
  expect(isReplayCaptureEnabled()).toBe(true);
  await setReplayCaptureEnabled(false);
  expect(isReplayCaptureEnabled()).toBe(false);
});

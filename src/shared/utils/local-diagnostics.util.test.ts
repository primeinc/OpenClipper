import { FaceActionBenchmark } from "../../features/clipper/shared/face-action-benchmark.util";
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

it("a running benchmark cannot resume collection after disable then re-enable", async () => {
  await setLocalDiagnosticsEnabled(true);
  const benchmark = new FaceActionBenchmark();
  benchmark.setMeta("private", "before-revoke");
  expect(benchmark.toTxt()).toContain("before-revoke");
  await setLocalDiagnosticsEnabled(false);
  benchmark.setMeta("private", "after-revoke");
  expect(benchmark.toTxt()).toBe("");
  await setLocalDiagnosticsEnabled(true);
  benchmark.setMeta("private", "after-reauthorize");
  expect(benchmark.toTxt()).toBe("");
  const fresh = new FaceActionBenchmark();
  fresh.setMeta("private", "new-capture");
  expect(fresh.toTxt()).toContain("new-capture");
});

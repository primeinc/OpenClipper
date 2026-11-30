import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  authorizeCloudOperation, assertCloudOperation, clearProjectCloudPermissions,
  finishCloudOperation, getCloudPermission, getProjectTranscriptionEngine,
  setCloudPermission, setProjectTranscriptionEngine, setCloudReminder,
  type CloudOperationPermit,
} from "./project-cloud-privacy.service";
import { transcribeCloudAudioChunks } from "./cloud-transcription.service";
import { transcriptionApiKeysService } from "./transcription-api-keys.service";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const fakeFetch = vi.fn();
const chunks = [{ index: 0, startSec: 0, endSec: 1, bytes: new Uint8Array([1, 2, 3]) }];
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  });
  vi.stubGlobal("fetch", fakeFetch);
  fakeFetch.mockReset();
  native.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "get_project_privacy") return { enabled: false, remind: true, revision: "" } as never;
    if (cmd === "begin_cloud_operation") throw new Error("disabled");
    if (cmd === "cloud_transcribe_chunk") return { words: [{ word: "test", start: 0, end: 1 }] } as never;
    return undefined as never;
  });
});
afterEach(() => {
  clearProjectCloudPermissions("p1");
  clearProjectCloudPermissions("p2");
  vi.unstubAllGlobals();
});
describe("native cloud IPC contract", () => {
  it("does not treat renderer storage or a global cloud engine as consent", async () => {
    localStorage.setItem("openclipper:privacy:v1:p1:groq", JSON.stringify({ enabled: true, remind: false, revision: "fake" }));
    localStorage.setItem("openclipper:privacy:v1:p1:engine", "groq");
    expect(await getCloudPermission("p1", "groq")).toMatchObject({ enabled: false, remind: true });
    expect(await getProjectTranscriptionEngine("p1", "groq")).toBe("parakeet");
    await expect(authorizeCloudOperation("p1", "groq", "transcription")).rejects.toThrow("disabled");
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("requires a separate native grant before selecting a provider", async () => {
    await expect(setProjectTranscriptionEngine("p1", "groq")).rejects.toThrow("Enable");
    expect(native).toHaveBeenCalledWith("get_project_privacy", { projectId: "p1", provider: "groq" });
    await setCloudPermission("p1", "groq", true);
    expect(native).toHaveBeenCalledWith("set_project_privacy", { projectId: "p1", provider: "groq", enabled: true, remind: true });
    await expect(setCloudReminder("p1", "openrouter", false)).rejects.toThrow("Enable");
  });
  it("sends raw audio only through the native token-bound command", async () => {
    native.mockResolvedValueOnce("native-token");
    const permit = await authorizeCloudOperation("p1", "groq", "transcription");
    const out = await transcribeCloudAudioChunks(permit, "groq", chunks, "media");
    expect(out.words?.[0]?.text).toBe("test");
    expect(native).toHaveBeenCalledWith("cloud_transcribe_chunk", chunks[0].bytes, { headers: {
      "x-clipper-cloud-token": "native-token", "x-clipper-cloud-model": "whisper-large-v3-turbo"
    }});
    expect(fakeFetch).not.toHaveBeenCalled();
    finishCloudOperation(permit);
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", { token: "native-token" });
  });
  it("rejects forged, wrong provider and finished permits", async () => {
    const forged = { projectId: "p1", provider: "groq", purpose: "transcription", token: "fake", signal: new AbortController().signal } as CloudOperationPermit;
    expect(() => assertCloudOperation(forged, "groq", "transcription")).toThrow();
    native.mockResolvedValueOnce("native-token");
    const permit = await authorizeCloudOperation("p1", "groq", "transcription");
    expect(() => assertCloudOperation(permit, "openrouter", "transcription")).toThrow();
    expect(() => assertCloudOperation(permit, "groq", "credential-test")).toThrow();
    finishCloudOperation(permit);
    expect(() => assertCloudOperation(permit, "groq", "transcription")).toThrow();
  });
  it("cancels the native permit on abort", async () => {
    native.mockResolvedValueOnce("native-token");
    const controller = new AbortController();
    const permit = await authorizeCloudOperation("p1", "groq", "transcription", controller.signal);
    controller.abort();
    expect(permit.signal.aborted).toBe(true);
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", { token: "native-token" });
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("tests credentials through a separate native operation and never reads a secret", async () => {
    native.mockResolvedValueOnce("key-token");
    const permit = await authorizeCloudOperation("p1", "openrouter", "credential-test");
    native.mockResolvedValueOnce(true);
    expect(await transcriptionApiKeysService.validate(permit, "openrouter")).toBe(true);
    expect(native).toHaveBeenCalledWith("cloud_validate_key", { token: "key-token" });
    expect(fakeFetch).not.toHaveBeenCalled();
    finishCloudOperation(permit);
  });
});

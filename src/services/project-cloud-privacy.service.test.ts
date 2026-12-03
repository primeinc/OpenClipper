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
const source = { path: "C:/local/source.mp4", startSec: 0, endSec: 1, isolateVocals: false };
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
    if (cmd === "reserve_cloud_operation" || cmd === "begin_cloud_operation") throw new Error("disabled");
    if (cmd === "cloud_transcribe_chunk") return { response: { words: [{ word: "test", start: 0, end: 1 }] }, startSec: 0 } as never;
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
    await expect(authorizeCloudOperation("p1", "groq", "transcription", undefined, source)).rejects.toThrow("disabled");
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("requires a separate native grant before selecting a provider", async () => {
    await expect(setProjectTranscriptionEngine("p1", "groq")).rejects.toThrow("Enable");
    expect(native).toHaveBeenCalledWith("get_project_privacy", { projectId: "p1", provider: "groq" });
    await setCloudPermission("p1", "groq", true);
    expect(native).toHaveBeenCalledWith("set_project_privacy", { projectId: "p1", provider: "groq", enabled: true, remind: true });
    await expect(setCloudReminder("p1", "openrouter", false)).rejects.toThrow("Enable");
  });
  it("requests native-owned chunks without passing renderer audio bytes", async () => {
    native.mockResolvedValueOnce("native-token").mockResolvedValueOnce({token:"native-token",chunkCount:1});
    const permit = await authorizeCloudOperation("p1", "groq", "transcription", undefined, source);
    const out = await transcribeCloudAudioChunks(permit, "groq", "media");
    expect(out.words?.[0]?.text).toBe("test");
    expect(native).toHaveBeenCalledWith("reserve_cloud_operation", {projectId:"p1",provider:"groq",purpose:"transcription"});
    expect(native).toHaveBeenCalledWith("begin_cloud_operation", {token:"native-token",source});
    expect(native).toHaveBeenCalledWith("cloud_transcribe_chunk", {token:"native-token",model:"whisper-large-v3-turbo",chunkIndex:0});
    expect(fakeFetch).not.toHaveBeenCalled();
    finishCloudOperation(permit);
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", { token: "native-token" });
  });
  it("rejects forged, wrong provider and finished permits", async () => {
    const forged = { projectId: "p1", provider: "groq", purpose: "transcription", token: "fake", chunkCount:1, signal: new AbortController().signal } as CloudOperationPermit;
    expect(() => assertCloudOperation(forged, "groq", "transcription")).toThrow();
    native.mockResolvedValueOnce("native-token").mockResolvedValueOnce({token:"native-token",chunkCount:1});
    const permit = await authorizeCloudOperation("p1", "groq", "transcription", undefined, source);
    expect(() => assertCloudOperation(permit, "openrouter", "transcription")).toThrow();
    expect(() => assertCloudOperation(permit, "groq", "credential-test")).toThrow();
    finishCloudOperation(permit);
    expect(() => assertCloudOperation(permit, "groq", "transcription")).toThrow();
  });
  it("cancels the native permit on abort", async () => {
    native.mockResolvedValueOnce("native-token").mockResolvedValueOnce({token:"native-token",chunkCount:1});
    const controller = new AbortController();
    const permit = await authorizeCloudOperation("p1", "groq", "transcription", controller.signal, source);
    controller.abort();
    expect(permit.signal.aborted).toBe(true);
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", { token: "native-token" });
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("cancels preparation before the native permit returns", async () => {
    let complete!: (value: {token:string;chunkCount:number}) => void;
    const preparation = new Promise<{token:string;chunkCount:number}>(resolve => {complete=resolve;});
    native.mockResolvedValueOnce("pending-token").mockImplementationOnce(async () => preparation as never);
    const controller = new AbortController();
    const pending = authorizeCloudOperation("p1", "groq", "transcription", controller.signal, source);
    const rejected = expect(pending).rejects.toMatchObject({name:"AbortError"});
    await vi.waitFor(() => expect(native).toHaveBeenCalledWith("begin_cloud_operation", {token:"pending-token",source}));
    controller.abort();
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", {token:"pending-token"});
    complete({token:"pending-token",chunkCount:1});
    await rejected;
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("does not start preparation if abort occurred during reservation", async () => {
    let complete!: (value:string) => void;
    const reservation = new Promise<string>(resolve => {complete=resolve;});
    native.mockImplementationOnce(async () => reservation as never);
    const controller = new AbortController();
    const pending = authorizeCloudOperation("p1", "groq", "transcription", controller.signal, source);
    const rejected = expect(pending).rejects.toMatchObject({name:"AbortError"});
    controller.abort();
    complete("pending-token");
    await rejected;
    expect(native).toHaveBeenCalledWith("finish_cloud_operation", {token:"pending-token"});
    expect(native.mock.calls.some(([cmd])=>cmd==="begin_cloud_operation")).toBe(false);
  });
  it("tests credentials through a separate native operation and never reads a secret", async () => {
    native.mockResolvedValueOnce("key-token").mockResolvedValueOnce({token:"key-token",chunkCount:0});
    const permit = await authorizeCloudOperation("p1", "openrouter", "credential-test");
    native.mockResolvedValueOnce(true);
    expect(await transcriptionApiKeysService.validate(permit, "openrouter")).toBe(true);
    expect(native).toHaveBeenCalledWith("cloud_validate_key", { token: "key-token" });
    expect(fakeFetch).not.toHaveBeenCalled();
    finishCloudOperation(permit);
  });
});

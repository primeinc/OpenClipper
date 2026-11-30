import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { confirm } from "@tauri-apps/plugin-dialog";
import {
  authorizeCloudOperation, assertCloudOperation, clearProjectCloudPermissions,
  finishCloudOperation, getCloudPermission, getProjectTranscriptionEngine,
  setCloudPermission, setCloudReminder, setProjectTranscriptionEngine,
  type CloudOperationPermit,
} from "./project-cloud-privacy.service";
import { transcribeCloudAudioChunks } from "./cloud-transcription.service";
import { transcriptionApiKeysService } from "./transcription-api-keys.service";

vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn() }));
const ask = vi.mocked(confirm);
const chunks = [{ index: 0, startSec: 0, endSec: 1, bytes: new Uint8Array([1, 2, 3]) }];
const reply = () => new Response(JSON.stringify({ words: [{ word: "test", start: 0, end: 1 }] }), { status: 200 });
const fakeFetch = vi.fn();
beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  });
  vi.stubGlobal("fetch", fakeFetch);
  fakeFetch.mockReset().mockImplementation(async () => reply());
  ask.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  clearProjectCloudPermissions("p1");
  clearProjectCloudPermissions("p2");
  vi.unstubAllGlobals();
});

describe("project cloud consent", () => {
  it("defaults to local even when a legacy global cloud engine was selected", async () => {
    expect(getCloudPermission("p1", "groq")).toMatchObject({ enabled: false, remind: true });
    expect(getProjectTranscriptionEngine("p1", "groq")).toBe("parakeet");
    await expect(authorizeCloudOperation("p1", "groq", "transcription")).rejects.toThrow("disabled");
    expect(ask).not.toHaveBeenCalled();
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("isolates projects and providers and requires separate selection", async () => {
    setCloudPermission("p1", "groq", true);
    expect(getProjectTranscriptionEngine("p1", "whisper")).toBe("whisper");
    expect(() => setProjectTranscriptionEngine("p2", "groq")).toThrow();
    expect(() => setProjectTranscriptionEngine("p1", "openrouter")).toThrow();
    setProjectTranscriptionEngine("p1", "groq");
    expect(getProjectTranscriptionEngine("p1")).toBe("groq");
    await expect(authorizeCloudOperation("p2", "groq", "transcription")).rejects.toThrow();
    await expect(authorizeCloudOperation("p1", "openrouter", "transcription")).rejects.toThrow();
    setCloudPermission("p1", "groq", false);
    expect(getProjectTranscriptionEngine("p1")).toBe("parakeet");
  });
  it("reminds for every operation until explicitly suppressed for that project/provider", async () => {
    setCloudPermission("p1", "groq", true);
    for (let i = 0; i < 2; i++) finishCloudOperation(await authorizeCloudOperation("p1", "groq", "transcription"));
    expect(ask).toHaveBeenCalledTimes(2);
    setCloudReminder("p1", "groq", false);
    finishCloudOperation(await authorizeCloudOperation("p1", "groq", "transcription"));
    expect(ask).toHaveBeenCalledTimes(2);
    setCloudPermission("p1", "openrouter", true);
    finishCloudOperation(await authorizeCloudOperation("p1", "openrouter", "transcription"));
    setCloudPermission("p2", "groq", true);
    finishCloudOperation(await authorizeCloudOperation("p2", "groq", "transcription"));
    expect(ask).toHaveBeenCalledTimes(4);
    setCloudPermission("p1", "groq", false);
    setCloudPermission("p1", "groq", true);
    expect(getCloudPermission("p1", "groq").remind).toBe(true);
  });
  it("rejects declined or stale confirmations, with no network request", async () => {
    setCloudPermission("p1", "groq", true);
    ask.mockResolvedValueOnce(false);
    await expect(authorizeCloudOperation("p1", "groq", "transcription")).rejects.toMatchObject({ name: "AbortError" });
    ask.mockImplementationOnce(async () => {
      setCloudPermission("p1", "groq", false);
      setCloudPermission("p1", "groq", true);
      return true;
    });
    await expect(authorizeCloudOperation("p1", "groq", "transcription")).rejects.toThrow("changed");
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("does not let a forged, revoked, wrong-provider or wrong-purpose permit reach fetch", async () => {
    setCloudPermission("p1", "groq", true);
    const forged = { projectId: "p1", provider: "groq", purpose: "transcription", signal: new AbortController().signal } as CloudOperationPermit;
    await expect(transcribeCloudAudioChunks(forged, "groq", "secret", chunks, "media")).rejects.toThrow();
    const permit = await authorizeCloudOperation("p1", "groq", "transcription");
    await expect(transcribeCloudAudioChunks(permit, "openrouter", "secret", chunks, "media")).rejects.toThrow();
    await expect(transcriptionApiKeysService.validate(permit, "groq", "secret")).rejects.toThrow();
    setCloudPermission("p1", "groq", false);
    expect(permit.signal.aborted).toBe(true);
    await expect(transcribeCloudAudioChunks(permit, "groq", "secret", chunks, "media")).rejects.toThrow();
    expect(fakeFetch).not.toHaveBeenCalled();
  });
  it("allows one explicit upload and prevents subsequent chunks after revocation", async () => {
    setCloudPermission("p1", "groq", true);
    const permit = await authorizeCloudOperation("p1", "groq", "transcription");
    fakeFetch.mockImplementationOnce(async () => {
      setCloudPermission("p1", "groq", false);
      return reply();
    });
    await expect(transcribeCloudAudioChunks(permit, "groq", "secret", [...chunks, {...chunks[0]!, index: 1}], "media")).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(fakeFetch.mock.calls[0]?.[0]).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(fakeFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
  });
  it("checks credentials only under a separate authorized operation", async () => {
    setCloudPermission("p1", "openrouter", true);
    const permit = await authorizeCloudOperation("p1", "openrouter", "credential-test");
    expect(await transcriptionApiKeysService.validate(permit, "openrouter", "secret")).toBe(true);
    expect(fakeFetch.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/models");
    finishCloudOperation(permit);
    expect(() => assertCloudOperation(permit, "openrouter", "credential-test")).toThrow();
  });
});

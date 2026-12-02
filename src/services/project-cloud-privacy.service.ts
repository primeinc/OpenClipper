import { invoke } from "@tauri-apps/api/core";
import type { CloudTranscriptionProvider } from "./transcription-api-keys.service";
import type { ClipperTranscriptionEngine } from "../features/clipper/settings/settings.util";

export const CLOUD_PROVIDERS = ["groq", "openrouter"] as const;
export const CLOUD_DESTINATIONS: Record<CloudTranscriptionProvider, string> = {
  groq: "api.groq.com",
  openrouter: "openrouter.ai",
};
type Purpose = "transcription" | "credential-test";
export type ProjectPermission = { enabled: boolean; remind: boolean; revision: string };
export type CloudSource = { path: string; startSec: number; endSec: number; isolateVocals: boolean };
export type CloudOperationPermit = Readonly<{
  projectId: string;
  provider: CloudTranscriptionProvider;
  purpose: Purpose;
  token: string;
  chunkCount: number;
  signal: AbortSignal;
}>;
const PREFIX = "openclipper:privacy:v1:";
const active = new Map<CloudOperationPermit, { controller: AbortController; cleanup: () => void }>();
const preparing = new Map<string, {projectId:string; provider:CloudTranscriptionProvider; cancel:()=>void}>();

function projectKey(projectId: string): string {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(projectId)) throw new Error("Invalid project ID");
  return PREFIX + projectId + ":";
}
export async function getCloudPermission(projectId: string, provider: CloudTranscriptionProvider): Promise<ProjectPermission> {
  return invoke<ProjectPermission>("get_project_privacy", { projectId, provider });
}
function invalidate(projectId: string, provider?: CloudTranscriptionProvider): void {
  for (const pending of preparing.values()) {
    if (pending.projectId === projectId && (!provider || pending.provider === provider)) pending.cancel();
  }
  for (const permit of active.keys()) {
    if (permit.projectId === projectId && (!provider || permit.provider === provider)) finishCloudOperation(permit);
  }
}
export async function setCloudPermission(projectId: string, provider: CloudTranscriptionProvider, enabled: boolean): Promise<void> {
  invalidate(projectId, provider);
  await invoke("set_project_privacy", { projectId, provider, enabled, remind: true });
  if (!enabled) {
    const key = projectKey(projectId) + "engine";
    if (localStorage.getItem(key) === provider) localStorage.removeItem(key);
  }
}
export async function setCloudReminder(projectId: string, provider: CloudTranscriptionProvider, remind: boolean): Promise<void> {
  if (!(await getCloudPermission(projectId, provider)).enabled) throw new Error("Enable this provider for the project first.");
  invalidate(projectId, provider);
  await invoke("set_project_privacy", { projectId, provider, enabled: true, remind });
}
export async function getProjectTranscriptionEngine(
  projectId: string, localPreference: ClipperTranscriptionEngine = "parakeet",
): Promise<ClipperTranscriptionEngine> {
  const fallback = localPreference === "whisper" ? "whisper" : "parakeet";
  try {
    const selected = localStorage.getItem(projectKey(projectId) + "engine");
    if (selected === "parakeet" || selected === "whisper") return selected;
    if ((selected === "groq" || selected === "openrouter") && (await getCloudPermission(projectId, selected)).enabled) return selected;
  } catch { /* No native authorization: stay local. */ }
  return fallback;
}
export async function setProjectTranscriptionEngine(projectId: string, engine: ClipperTranscriptionEngine): Promise<void> {
  if ((engine === "groq" || engine === "openrouter") && !(await getCloudPermission(projectId, engine)).enabled) {
    throw new Error("Enable this provider for the project first.");
  }
  localStorage.setItem(projectKey(projectId) + "engine", engine);
}
export function clearProjectCloudPermissions(projectId: string): void {
  // Native project deletion revokes all grants and active requests.
  invalidate(projectId);
  for (const provider of CLOUD_PROVIDERS) localStorage.removeItem(projectKey(projectId) + provider);
  localStorage.removeItem(projectKey(projectId) + "engine");
}
export async function authorizeCloudOperation(
  projectId: string, provider: CloudTranscriptionProvider, purpose: Purpose, signal?: AbortSignal, source?: CloudSource,
): Promise<CloudOperationPermit> {
  signal?.throwIfAborted();
  // The native reservation exists before the expensive IPC starts. It is not
  // usable for egress. The same token is cancellable before and after promotion.
  const token = await invoke<string>("reserve_cloud_operation", {projectId, provider, purpose});
  const controller = new AbortController();
  let permit: CloudOperationPermit | undefined;
  const abort = () => {
    if (permit) {
      finishCloudOperation(permit);
    } else if (!controller.signal.aborted) {
      controller.abort();
      void invoke("finish_cloud_operation", {token}).catch(() => {});
    }
  };
  preparing.set(token, {projectId, provider, cancel:abort});
  signal?.addEventListener("abort", abort, {once:true});
  try {
    if (signal?.aborted) abort();
    controller.signal.throwIfAborted();
    const grant = await invoke<{token:string; chunkCount:number}>("begin_cloud_operation", {token, source});
    controller.signal.throwIfAborted();
    if (grant.token !== token) throw new Error("Native cloud operation token changed.");
    permit = Object.freeze({projectId, provider, purpose, token, chunkCount:grant.chunkCount, signal:controller.signal});
    active.set(permit, {controller, cleanup:()=>signal?.removeEventListener("abort", abort)});
    return permit;
  } catch (error) {
    abort();
    throw error;
  } finally {
    preparing.delete(token);
    if (!permit) signal?.removeEventListener("abort", abort);
  }
}
export function assertCloudOperation(permit: CloudOperationPermit, provider: CloudTranscriptionProvider, purpose: Purpose): void {
  if (!active.has(permit) || permit.provider !== provider || permit.purpose !== purpose) throw new Error("Cloud operation is not authorized.");
  permit.signal.throwIfAborted();
}
export function finishCloudOperation(permit: CloudOperationPermit): void {
  const entry = active.get(permit);
  if (!entry) return;
  active.delete(permit);
  entry.cleanup();
  entry.controller.abort();
  void invoke("finish_cloud_operation", { token: permit.token }).catch(() => {});
}

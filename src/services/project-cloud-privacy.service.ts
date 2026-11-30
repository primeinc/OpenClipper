import { confirm } from "@tauri-apps/plugin-dialog";
import type { CloudTranscriptionProvider } from "./transcription-api-keys.service";
import type { ClipperTranscriptionEngine } from "../features/clipper/settings/settings.util";

export const CLOUD_PROVIDERS = ["groq", "openrouter"] as const;
export const CLOUD_DESTINATIONS: Record<CloudTranscriptionProvider, string> = {
  groq: "api.groq.com",
  openrouter: "openrouter.ai",
};
type Purpose = "transcription" | "credential-test";
type Grant = { enabled: boolean; remind: boolean; revision: string };
export type CloudOperationPermit = Readonly<{
  projectId: string;
  provider: CloudTranscriptionProvider;
  purpose: Purpose;
  signal: AbortSignal;
}>;
const PREFIX = "openclipper:privacy:v1:";
const active = new Map<CloudOperationPermit, { controller: AbortController; revision: string }>();
const blocked = new Set<string>();
const DEFAULT: Grant = { enabled: false, remind: true, revision: "" };
function projectKey(projectId: string): string {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(projectId)) throw new Error("Invalid project ID");
  return PREFIX + projectId + ":";
}
function key(projectId: string, provider: CloudTranscriptionProvider): string {
  if (!CLOUD_PROVIDERS.includes(provider)) throw new Error("Unknown cloud provider");
  return projectKey(projectId) + provider;
}
function readGrant(k: string): Grant {
  if (blocked.has(k)) return { ...DEFAULT };
  try {
    const value: unknown = JSON.parse(localStorage.getItem(k) ?? "null");
    if (value && typeof value === "object" && "enabled" in value && value.enabled === true &&
        "remind" in value && typeof value.remind === "boolean" &&
        "revision" in value && typeof value.revision === "string" && value.revision) {
      return { enabled: true, remind: value.remind, revision: value.revision };
    }
  } catch { /* Missing, malformed or inaccessible storage grants nothing. */ }
  return { ...DEFAULT };
}
export function getCloudPermission(projectId: string, provider: CloudTranscriptionProvider): Grant {
  return readGrant(key(projectId, provider));
}
function invalidate(k: string): void {
  for (const [permit, entry] of active) {
    if (key(permit.projectId, permit.provider) === k) {
      entry.controller.abort();
      active.delete(permit);
    }
  }
}
export function setCloudPermission(
  projectId: string, provider: CloudTranscriptionProvider, enabled: boolean,
): void {
  const k = key(projectId, provider);
  invalidate(k);
  blocked.add(k);
  if (enabled) {
    localStorage.setItem(k, JSON.stringify({ enabled: true, remind: true, revision: crypto.randomUUID() }));
    blocked.delete(k);
  } else {
    localStorage.removeItem(k);
    const engineKey = projectKey(projectId) + "engine";
    if (localStorage.getItem(engineKey) === provider) localStorage.removeItem(engineKey);
    blocked.delete(k);
  }
}
export function setCloudReminder(projectId: string, provider: CloudTranscriptionProvider, remind: boolean): void {
  const k = key(projectId, provider);
  if (!readGrant(k).enabled) throw new Error("Enable this provider for the project first.");
  invalidate(k);
  blocked.add(k);
  localStorage.setItem(k, JSON.stringify({ enabled: true, remind, revision: crypto.randomUUID() }));
  blocked.delete(k);
}
export function getProjectTranscriptionEngine(
  projectId: string, localPreference: ClipperTranscriptionEngine = "parakeet",
): ClipperTranscriptionEngine {
  const fallback = localPreference === "whisper" ? "whisper" : "parakeet";
  try {
    const selected = localStorage.getItem(projectKey(projectId) + "engine");
    if (selected === "parakeet" || selected === "whisper") return selected;
    if ((selected === "groq" || selected === "openrouter") && getCloudPermission(projectId, selected).enabled) return selected;
  } catch { /* Safe local fallback. */ }
  return fallback;
}
export function setProjectTranscriptionEngine(projectId: string, engine: ClipperTranscriptionEngine): void {
  if ((engine === "groq" || engine === "openrouter") && !getCloudPermission(projectId, engine).enabled) {
    throw new Error("Enable this provider for the project first.");
  }
  localStorage.setItem(projectKey(projectId) + "engine", engine);
}
export function clearProjectCloudPermissions(projectId: string): void {
  for (const provider of CLOUD_PROVIDERS) setCloudPermission(projectId, provider, false);
  localStorage.removeItem(projectKey(projectId) + "engine");
}
export async function authorizeCloudOperation(
  projectId: string, provider: CloudTranscriptionProvider, purpose: Purpose, signal?: AbortSignal,
): Promise<CloudOperationPermit> {
  signal?.throwIfAborted();
  const grant = getCloudPermission(projectId, provider);
  if (!grant.enabled) throw new Error("Cloud access is disabled for this project and provider. Open Project privacy to enable it.");
  if (grant.remind) {
    const payload = purpose === "transcription"
      ? "The selected project audio, model choice and API key"
      : "Your API key (no project media)";
    const approved = await confirm(
      `${payload} will be sent to ${CLOUD_DESTINATIONS[provider]} for ${purpose === "transcription" ? "transcription" : "credential validation"}. The provider may retain data and charge for usage under its own terms. Continue?`,
      { title: "Confirm cloud access", kind: "warning" },
    );
    if (!approved) throw new DOMException("Cloud access cancelled", "AbortError");
  }
  signal?.throwIfAborted();
  const current = getCloudPermission(projectId, provider);
  if (!current.enabled || current.revision !== grant.revision) throw new Error("Cloud permission changed. Start the operation again.");
  const controller = new AbortController();
  const permit = Object.freeze({
    projectId, provider, purpose,
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
  });
  active.set(permit, { controller, revision: grant.revision });
  return permit;
}
export function assertCloudOperation(permit: CloudOperationPermit, provider: CloudTranscriptionProvider, purpose: Purpose): void {
  const entry = active.get(permit);
  if (!entry || permit.provider !== provider || permit.purpose !== purpose) throw new Error("Cloud operation is not authorized.");
  permit.signal.throwIfAborted();
  const grant = getCloudPermission(permit.projectId, provider);
  if (!grant.enabled || grant.revision !== entry.revision) {
    finishCloudOperation(permit);
    throw new Error("Cloud permission changed. Start the operation again.");
  }
}
export function finishCloudOperation(permit: CloudOperationPermit): void {
  active.get(permit)?.controller.abort();
  active.delete(permit);
}
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key?.startsWith(PREFIX)) invalidate(event.key);
    else if (event.key === null) for (const permit of Array.from(active.keys())) finishCloudOperation(permit);
  });
}

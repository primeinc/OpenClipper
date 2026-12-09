import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./platform.util";

type Field = string | number | boolean | null | undefined;
type DiagnosticEvent = { at: string; event: string; fields: Record<string, Field> };
let enabled = false;
let diagnosticRevision = 0;
export function localDiagnosticRevision(): number { return diagnosticRevision; }
const events: DiagnosticEvent[] = [];
const CAPACITY = 200;

export function isLocalDiagnosticsEnabled(): boolean { return enabled; }

/** Session-only, explicit opt-in. No remote transport or persisted auto-enable. */
export async function setLocalDiagnosticsEnabled(next: boolean): Promise<void> {
  const revision = ++diagnosticRevision;
  if (!next) { enabled = false; events.length = 0; }
  if (isTauri()) await invoke("set_local_diagnostics_enabled", { enabled: next });
  if (revision === diagnosticRevision) enabled = next;
}
export function recordLocalDiagnostic(event: string, fields: Record<string, Field> = {}): void {
  if (!enabled) return;
  events.push({ at: new Date().toISOString(), event, fields: { ...fields } });
  if (events.length > CAPACITY) events.shift();
}
export function clearLocalDiagnostics(): void { events.length = 0; }
export function getLocalDiagnosticReport(): string {
  return JSON.stringify({ app: "Open Clipper", version: import.meta.env.VITE_APP_VERSION ?? "dev", events }, null, 2);
}

let replayCapture = false;
/** Only this explicit session preference enables local replay data. */
export function isReplayCaptureEnabled(): boolean { return replayCapture; }
export async function setReplayCaptureEnabled(next: boolean): Promise<void> {
  if (!next) replayCapture = false;
  if (isTauri()) await invoke("set_replay_capture_enabled", { enabled: next });
  replayCapture = next;
}

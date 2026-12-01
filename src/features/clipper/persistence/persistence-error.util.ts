import { recordLocalDiagnostic } from "../../../shared/utils/local-diagnostics.util";
import { appToast } from "../../../shared/utils/toast.service";
import { isDiskFullError } from "../shared/disk-full-error.util";

let lastReportAt = Number.NEGATIVE_INFINITY;

export function reportClipperPersistenceError(error: unknown): void {
  if (Date.now() - lastReportAt < 10_000) return;
  lastReportAt = Date.now();
  const full = isDiskFullError(error);
  appToast.error("Could not save project", full
    ? "Free disk space, then retry saving or closing the project. Keep the app open to preserve pending changes."
    : "Changes are still pending. Check storage access, then retry saving or closing the project.",
  { duration: 10_000 });
  recordLocalDiagnostic(full ? "persistence-disk-full" : "persistence-failed");
}

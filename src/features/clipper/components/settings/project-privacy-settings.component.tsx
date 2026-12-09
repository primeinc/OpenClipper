import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Box, Button, Text, VStack } from "@chakra-ui/react";
import {
  CLOUD_PROVIDERS, CLOUD_DESTINATIONS, getCloudPermission, setCloudPermission,
  setCloudReminder, getProjectTranscriptionEngine, setProjectTranscriptionEngine,
  type ProjectPermission,
  authorizeCloudOperation, finishCloudOperation,
} from "../../../../services/project-cloud-privacy.service";
import { transcriptionApiKeysService, type CloudTranscriptionProvider } from "../../../../services/transcription-api-keys.service";
import { loadClipperSettings } from "../../settings/settings-storage.util";
import type { ClipperTranscriptionEngine } from "../../settings/settings.util";
import { useClipperUi } from "../../shared/use-clipper-ui.hook";

export function ProjectPrivacySettings({ projectId }: { projectId: string }) {
  const { theme } = useClipperUi();
  const [notice, setNotice] = React.useState("");
  const [testing, setTesting] = React.useState<CloudTranscriptionProvider | null>(null);
  const [engine, setEngine] = React.useState<ClipperTranscriptionEngine>("parakeet");
  const [grants, setGrants] = React.useState<Partial<Record<CloudTranscriptionProvider, ProjectPermission>>>({});
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    setGrants({});
    setEngine("parakeet");
    Promise.all(CLOUD_PROVIDERS.map(async p => [p, await getCloudPermission(projectId, p)] as const))
      .then(entries => { if (live) setGrants(Object.fromEntries(entries)); })
      .catch(error => { if (live) setNotice(String(error)); });
    void getProjectTranscriptionEngine(projectId, loadClipperSettings().transcription.engine)
      .then(value => { if (live) setEngine(value); });
    return () => { live = false; };
  }, [projectId]);
  async function update(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      const entries = await Promise.all(CLOUD_PROVIDERS.map(async p => [p, await getCloudPermission(projectId, p)] as const));
      setGrants(Object.fromEntries(entries));
      setEngine(await getProjectTranscriptionEngine(projectId, loadClipperSettings().transcription.engine));
      setNotice("");
    } catch (error) { setNotice(String(error)); }
    finally { setBusy(false); }
  }
  async function testKey(provider: CloudTranscriptionProvider) {
    setTesting(provider);
    setNotice("");
    try {
      const key = await transcriptionApiKeysService.getPublic(provider);
      if (!key.isKeyConfigured) throw new Error("Save a key in Settings first.");
      const permit = await authorizeCloudOperation(projectId, provider, "credential-test");
      try {
        const valid = await transcriptionApiKeysService.validate(permit, provider);
        setNotice(valid ? "API key is valid." : "Provider rejected the API key.");
      } finally { finishCloudOperation(permit); }
    } catch (error) { setNotice(String(error)); } finally { setTesting(null); }
  }
  const [native, setNative] = React.useState<Record<string, { enabled: boolean; remind: boolean }>>({});
  const [nativeBusy, setNativeBusy] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    setNative({});
    for (const provider of ["mcp", "youtube", "youtube-publish", "x-publish"]) {
      void invoke<{ enabled: boolean; remind: boolean }>("get_project_privacy", { projectId, provider }).then(permission => {
        if (live) setNative(prev => ({ ...prev, [provider]: permission }));
      }).catch(error => { if (live) setNotice(String(error)); });
    }
    return () => { live = false; };
  }, [projectId]);
  async function changeNative(provider: string, enabled: boolean, remind: boolean) {
    setNativeBusy(true);
    try {
      const permission = await invoke<{ enabled: boolean; remind: boolean }>("set_project_privacy", { projectId, provider, enabled, remind });
      setNative(prev => ({ ...prev, [provider]: permission }));
      setNotice("");
    } catch (error) { setNotice(String(error)); }
    finally { setNativeBusy(false); }
  }
  const enabled = CLOUD_PROVIDERS.filter(p => grants[p]?.enabled);
  return (
    <Box borderWidth="1px" borderRadius="md" p={3} mb={4}>
      <details>
        <summary>Project privacy · {enabled.length || Object.values(native).some(p => p.enabled) ? "Optional access enabled" : "Cloud and MCP access off"}</summary>
        <VStack align="stretch" gap={3} mt={3}>
          <Text fontSize="sm" color={theme.text.muted}>Cloud services are off for every new project, even when a key is saved. Enable only the recipients you trust. Revoking a provider cancels active requests; already delivered data cannot be recalled.</Text>
          {CLOUD_PROVIDERS.map(provider => {
            const grant = grants[provider] ?? { enabled: false, remind: true, revision: "" };
            return (
              <Box key={provider} borderWidth="1px" borderRadius="md" p={3}>
                <label>
                  <input type="checkbox" checked={grant.enabled} disabled={busy || !grants[provider]} onChange={e => void update(() => setCloudPermission(projectId, provider, e.target.checked))} />
                  {" Allow " + CLOUD_DESTINATIONS[provider] + " for this project"}
                </label>
                <Box mt={2}>
                  <label>
                    <input type="checkbox" checked={grant.enabled && !grant.remind} disabled={busy || !grant.enabled}
                      onChange={e => void update(() => setCloudReminder(projectId, provider, !e.target.checked))} />
                    {" Don't remind me before each operation with " + CLOUD_DESTINATIONS[provider]}
                  </label>
                </Box>
                <Button size="sm" mt={2} disabled={busy || !grant.enabled || testing !== null} onClick={() => void testKey(provider)}>Test saved key</Button>
              </Box>
            );
          })}
          <label>
            Transcription engine for this project{" "}
            <select value={engine} disabled={busy} onChange={e => void update(() => setProjectTranscriptionEngine(projectId, e.target.value as ClipperTranscriptionEngine))}>
              <option value="parakeet">Parakeet (local)</option>
              <option value="whisper">Whisper (local)</option>
              {CLOUD_PROVIDERS.map(provider => <option key={provider} value={provider} disabled={!grants[provider]?.enabled}>{CLOUD_DESTINATIONS[provider]} (cloud)</option>)}
            </select>
          </label>
          <Box borderWidth="1px" borderRadius="md" p={3}>
            <label><input type="checkbox" checked={native.youtube?.enabled ?? false} disabled={nativeBusy || !native.youtube} onChange={e => void changeNative("youtube", e.target.checked, true)} /> Allow YouTube imports for this project</label>
            <Text fontSize="sm">Contacts YouTube and Google video servers with the requested video ID, your IP address and ordinary request metadata.</Text>
            <label><input type="checkbox" checked={native.youtube?.enabled === true && native.youtube.remind === false} disabled={nativeBusy || !native.youtube?.enabled} onChange={e => void changeNative("youtube", true, !e.target.checked)} /> Don't remind me before each YouTube import in this project</label>
          </Box>
          {(["youtube-publish", "x-publish"] as const).map(provider => {
            const label = provider === "youtube-publish" ? "YouTube publishing" : "X publishing";
            const grant = native[provider];
            return <Box key={provider} borderWidth="1px" borderRadius="md" p={3}>
              <label><input type="checkbox" checked={grant?.enabled ?? false} disabled={nativeBusy || !grant} onChange={e => void changeNative(provider, e.target.checked, true)} /> Allow {label} for this project</label>
              <Text fontSize="sm">Sends only the selected rendered export and approved metadata directly to the provider. No GrepCut account or intermediary.</Text>
              <label><input type="checkbox" checked={grant?.enabled === true && !grant.remind} disabled={nativeBusy || !grant?.enabled} onChange={e => void changeNative(provider, true, !e.target.checked)} /> Don't show the privacy reminder for each {label} operation</label>
            </Box>;
          })}
          <Box borderWidth="1px" borderRadius="md" p={3}>
            <label><input type="checkbox" checked={native.mcp?.enabled ?? false} disabled={nativeBusy || !native.mcp} onChange={e => void changeNative("mcp", e.target.checked, true)} /> Allow local MCP clients to access this project</label>
            <Text fontSize="sm">External clients can read transcripts, export metadata, and modify AI clips and metadata. A client may send data elsewhere. Stdio and the optional authenticated loopback HTTP transport share this grant. HTTP is off at launch.</Text>
          </Box>
          {notice && <Text role="status" fontSize="sm">{notice}</Text>}
        </VStack>
      </details>
    </Box>
  );
}

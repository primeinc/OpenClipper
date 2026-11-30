import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Box, Button, Text, VStack } from "@chakra-ui/react";
import {
  CLOUD_PROVIDERS, CLOUD_DESTINATIONS, getCloudPermission, setCloudPermission,
  setCloudReminder, getProjectTranscriptionEngine, setProjectTranscriptionEngine,
  authorizeCloudOperation, finishCloudOperation,
} from "../../../../services/project-cloud-privacy.service";
import { transcriptionApiKeysService, type CloudTranscriptionProvider } from "../../../../services/transcription-api-keys.service";
import { loadClipperSettings } from "../../settings/settings-storage.util";
import type { ClipperTranscriptionEngine } from "../../settings/settings.util";
import { useClipperUi } from "../../shared/use-clipper-ui.hook";

export function ProjectPrivacySettings({ projectId }: { projectId: string }) {
  const { theme } = useClipperUi();
  const [, refresh] = React.useReducer((n: number) => n + 1, 0);
  const [notice, setNotice] = React.useState("");
  const [testing, setTesting] = React.useState<CloudTranscriptionProvider | null>(null);
  const engine = getProjectTranscriptionEngine(projectId, loadClipperSettings().transcription.engine);
  function update(action: () => void) {
    try { action(); setNotice(""); } catch (error) { setNotice(String(error)); }
    refresh();
  }
  async function testKey(provider: CloudTranscriptionProvider) {
    setTesting(provider);
    setNotice("");
    try {
      const key = await transcriptionApiKeysService.get(provider);
      if (!key) throw new Error("Save a key in Settings first.");
      const permit = await authorizeCloudOperation(projectId, provider, "credential-test");
      try {
        const valid = await transcriptionApiKeysService.validate(permit, provider, key);
        setNotice(valid ? "API key is valid." : "Provider rejected the API key.");
      } finally { finishCloudOperation(permit); }
    } catch (error) { setNotice(String(error)); } finally { setTesting(null); }
  }
  const [native, setNative] = React.useState<Record<string, { enabled: boolean; remind: boolean }>>({});
  const [nativeBusy, setNativeBusy] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    for (const provider of ["mcp", "youtube"]) {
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
  const enabled = CLOUD_PROVIDERS.filter(p => getCloudPermission(projectId, p).enabled);
  return (
    <Box borderWidth="1px" borderRadius="md" p={3} mb={4}>
      <details>
        <summary>Project privacy · {enabled.length || native.youtube?.enabled || native.mcp?.enabled ? "Optional access enabled" : "Cloud and MCP access off"}</summary>
        <VStack align="stretch" gap={3} mt={3}>
          <Text fontSize="sm" color={theme.text.muted}>Cloud services are off for every new project, even when a key is saved. Enable only the recipients you trust. Revoking a provider cancels active requests; already delivered data cannot be recalled.</Text>
          {CLOUD_PROVIDERS.map(provider => {
            const grant = getCloudPermission(projectId, provider);
            return (
              <Box key={provider} borderWidth="1px" borderRadius="md" p={3}>
                <label>
                  <input type="checkbox" checked={grant.enabled} onChange={e => update(() => setCloudPermission(projectId, provider, e.target.checked))} />
                  {" Allow " + CLOUD_DESTINATIONS[provider] + " for this project"}
                </label>
                <Box mt={2}>
                  <label>
                    <input type="checkbox" checked={grant.enabled && !grant.remind} disabled={!grant.enabled}
                      onChange={e => update(() => setCloudReminder(projectId, provider, !e.target.checked))} />
                    {" Don't remind me before each operation with " + CLOUD_DESTINATIONS[provider]}
                  </label>
                </Box>
                <Button size="sm" mt={2} disabled={!grant.enabled || testing !== null} onClick={() => void testKey(provider)}>Test saved key</Button>
              </Box>
            );
          })}
          <label>
            Transcription engine for this project{" "}
            <select value={engine} onChange={e => update(() => setProjectTranscriptionEngine(projectId, e.target.value as ClipperTranscriptionEngine))}>
              <option value="parakeet">Parakeet (local)</option>
              <option value="whisper">Whisper (local)</option>
              {CLOUD_PROVIDERS.map(provider => <option key={provider} value={provider} disabled={!getCloudPermission(projectId, provider).enabled}>{CLOUD_DESTINATIONS[provider]} (cloud)</option>)}
            </select>
          </label>
          <Box borderWidth="1px" borderRadius="md" p={3}>
            <label><input type="checkbox" checked={native.youtube?.enabled ?? false} disabled={nativeBusy || !native.youtube} onChange={e => void changeNative("youtube", e.target.checked, true)} /> Allow YouTube imports for this project</label>
            <Text fontSize="sm">Contacts YouTube and Google video servers with the requested video ID, your IP address and ordinary request metadata.</Text>
            <label><input type="checkbox" checked={native.youtube?.enabled === true && native.youtube.remind === false} disabled={nativeBusy || !native.youtube?.enabled} onChange={e => void changeNative("youtube", true, !e.target.checked)} /> Don't remind me before each YouTube import in this project</label>
          </Box>
          <Box borderWidth="1px" borderRadius="md" p={3}>
            <label><input type="checkbox" checked={native.mcp?.enabled ?? false} disabled={nativeBusy || !native.mcp} onChange={e => void changeNative("mcp", e.target.checked, true)} /> Allow local MCP clients to access this project</label>
            <Text fontSize="sm">External clients can read transcripts, export metadata, and modify AI clips and metadata. A client may send data elsewhere. Open Clipper itself does not start an HTTP service.</Text>
          </Box>
          {notice && <Text role="status" fontSize="sm">{notice}</Text>}
        </VStack>
      </details>
    </Box>
  );
}

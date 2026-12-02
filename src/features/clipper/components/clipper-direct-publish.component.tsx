import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Box, Button, Text, VStack, HStack, Input, Textarea } from "@chakra-ui/react";
import { fetchClipperExportPublishes, type ClipperExportMapItem, type ClipperExportPublishRecord } from "../persistence/clipper-export-db-api.util";

type Provider = "youtube-publish" | "x-publish";
type Grant = { enabled: boolean; remind: boolean };
type Credential = { isKeyConfigured: boolean; remembered: boolean; persistenceAvailable: boolean };
type Progress = { exportId: string; provider: Provider; bytes: number; total: number; phase: string };

export function ClipperDirectPublish({ item, unavailable }: { item: ClipperExportMapItem; unavailable: boolean }) {
  const [provider, setProvider] = React.useState<Provider>("youtube-publish");
  const [grant, setGrant] = React.useState<Grant>();
  const [credential, setCredential] = React.useState<Credential>();
  const [token, setToken] = React.useState("");
  const [remember, setRemember] = React.useState(false);
  const [title, setTitle] = React.useState(item.socialTitle);
  const [description, setDescription] = React.useState(item.socialDescription);
  const [visibility, setVisibility] = React.useState("private");
  const [audience, setAudience] = React.useState("");
  const [history, setHistory] = React.useState(item.publishes);
  const [retryUncertain, setRetryUncertain] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [publishing, setPublishing] = React.useState(false);
  const [progress, setProgress] = React.useState<Progress>();
  const [notice, setNotice] = React.useState("");
  const youtube = provider === "youtube-publish";
  const platform = youtube ? "youtube" : "x";
  const published = history.some(record => record.platform === platform && record.status === "succeeded");
  const uncertain = history.some(record => record.platform === platform && record.status === "pending");

  React.useEffect(() => {
    let live = true;
    setGrant(undefined); setCredential(undefined); setToken(""); setRemember(false);
    setProgress(undefined); setNotice(""); setRetryUncertain(false);
    void Promise.all([
      invoke<Grant>("get_project_privacy", { projectId: item.projectId, provider }),
      invoke<Credential>("get_cloud_key", { provider }),
      fetchClipperExportPublishes(item.id),
    ]).then(([g, c, h]) => { if (live) { setGrant(g); setCredential(c); setHistory(h); } })
      .catch(e => { if (live) setNotice(String(e)); });
    return () => { live = false; };
  }, [item.projectId, item.id, provider]);

  React.useEffect(() => {
    let live = true;
    const subscription = listen<Progress>("privacy-publish-progress", event => {
      if (live && event.payload.exportId === item.id && event.payload.provider === provider) setProgress(event.payload);
    });
    return () => { live = false; void subscription.then(unlisten => unlisten()).catch(() => undefined); };
  }, [item.id, provider]);

  async function changeGrant(enabled: boolean, remind: boolean) {
    setBusy(true); setNotice("");
    try { setGrant(await invoke<Grant>("set_project_privacy", { projectId: item.projectId, provider, enabled, remind })); }
    catch (e) { setNotice(String(e)); } finally { setBusy(false); }
  }
  async function changeCredential(clear: boolean) {
    setBusy(true); setNotice("");
    try {
      if (clear) await invoke("clear_cloud_key", { provider });
      else await invoke("set_cloud_key", { provider, apiKey: token, remember });
      setToken(""); setRemember(false);
      setCredential(await invoke<Credential>("get_cloud_key", { provider }));
    } catch (e) { setNotice(String(e)); } finally { setBusy(false); }
  }
  async function publish() {
    setPublishing(true); setNotice(""); setProgress(undefined);
    try {
      await invoke<ClipperExportPublishRecord>("publish_direct_export", { input: {
        exportId: item.id, provider, title, description: youtube ? description : "",
        privacyStatus: youtube ? visibility : null,
        madeForKids: youtube ? audience === "kids" : null,
        retryUncertain,
      } });
      setNotice("Provider confirmed publication. Receipt saved locally.");
    } catch (e) { setNotice(String(e)); }
    finally {
      try { setHistory(await fetchClipperExportPublishes(item.id)); } catch { /* retain previous status */ }
      setRetryUncertain(false); setPublishing(false);
    }
  }
  const valid = title.trim().length > 0 && Array.from(title).length <= (youtube ? 100 : 280) &&
    (!youtube || (!!audience && new TextEncoder().encode(description).length <= 5000));
  const locked = busy || publishing;

  return <Box borderWidth="1px" borderRadius="md" p={3}>
    <details>
      <summary>Direct publishing (optional)</summary>
      <VStack align="stretch" gap={3} mt={3}>
        <Text fontSize="sm">Your export remains local until you explicitly publish. No GrepCut account, upload proxy, or automatic publishing.</Text>
        <label>Provider{" "}<select value={provider} disabled={locked} onChange={e => setProvider(e.target.value as Provider)}>
          <option value="youtube-publish">YouTube Data API</option><option value="x-publish">X API</option>
        </select></label>
        <label><input type="checkbox" checked={grant?.enabled ?? false} disabled={busy || !grant}
          onChange={e => void changeGrant(e.target.checked, true)} /> Allow this provider for this project</label>
        <label><input type="checkbox" checked={grant?.enabled === true && !grant.remind} disabled={locked || !grant?.enabled}
          onChange={e => void changeGrant(true, !e.target.checked)} /> Don't show the privacy reminder each time (publication still requires confirmation)</label>
        <Text fontSize="sm">{youtube ? "Supply a user OAuth access token authorized for youtube.upload." : "Supply a user OAuth access token authorized for media.write, tweet.write and users.read."} Tokens expire; obtain them through your own approved provider app. No automatic token refresh.</Text>
        <Text fontSize="sm">{credential?.isKeyConfigured ? (credential.remembered ? "Credential in Windows Credential Manager" : "Session credential configured") : "No credential configured"}</Text>
        <Input type="password" autoComplete="off" aria-label="Provider access token" placeholder="Provider OAuth access token" value={token} disabled={locked} onChange={e => setToken(e.target.value)} />
        <label><input type="checkbox" checked={remember} disabled={locked || !credential?.persistenceAvailable} onChange={e => setRemember(e.target.checked)} /> Remember securely on this device (off by default)</label>
        <HStack>
          <Button size="sm" disabled={locked || !token.trim()} onClick={() => void changeCredential(false)}>Save credential</Button>
          <Button size="sm" disabled={busy || !credential?.isKeyConfigured} onClick={() => void changeCredential(true)}>Forget credential</Button>
        </HStack>
        <label>{youtube ? "Video title" : "Post text"}<Textarea value={title} disabled={locked} onChange={e => setTitle(e.target.value)} /></label>
        {youtube && <>
          <label>Description<Textarea value={description} disabled={locked} onChange={e => setDescription(e.target.value)} /></label>
          <label>Visibility{" "}<select value={visibility} disabled={locked} onChange={e => setVisibility(e.target.value)}>
            <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
          </select></label>
          <label>Audience{" "}<select value={audience} disabled={locked} onChange={e => setAudience(e.target.value)}>
            <option value="">Select explicitly</option><option value="kids">Made for kids</option><option value="not-kids">Not made for kids</option>
          </select></label>
        </>}
        {!youtube && <Text fontSize="sm">The post will use your X account's visibility. Confirm before sending.</Text>}
        {uncertain && <label><input type="checkbox" checked={retryUncertain} disabled={locked} onChange={e => setRetryUncertain(e.target.checked)} /> I checked the provider; I explicitly accept the duplicate-publication risk of retrying.</label>}
        <HStack>
          <Button size="sm" disabled={unavailable || locked || !valid || !grant?.enabled || !credential?.isKeyConfigured || published || (uncertain && !retryUncertain)} onClick={() => void publish()}>{published ? "Already published" : "Review and select file to publish"}</Button>
          {publishing && <Button size="sm" onClick={() => void invoke("cancel_direct_publish", { exportId: item.id, provider }).catch(e => setNotice(String(e)))}>Cancel</Button>}
        </HStack>
        {progress && <Text fontSize="sm">{progress.phase}: {Math.round(progress.bytes / Math.max(1, progress.total) * 100)}%</Text>}
        {notice && <Text role="status" fontSize="sm">{notice}</Text>}
      </VStack>
    </details>
  </Box>;
}

import { useEffect, useState } from "react";
import { Box, Text } from "@chakra-ui/react";
import { invoke } from "@tauri-apps/api/core";

export function ModelDownloadPrivacySetting() {
  const [allowed, setAllowed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let mounted = true;
    void invoke<boolean>("get_model_downloads_allowed").then((value) => { if (mounted) setAllowed(value); }).catch(() => {});
    return () => { mounted = false; };
  }, []);
  return (
    <Box p={3} borderWidth="1px" borderRadius="md">
      <label>
        <input type="checkbox" checked={allowed} disabled={busy} onChange={async (e) => {
          const next = e.currentTarget.checked;
          setBusy(true); setError("");
          try { await invoke("set_model_downloads_allowed", { allowed: next }); setAllowed(next); }
          catch (error) { setError(String(error)); }
          finally { setBusy(false); }
        }} />{" "}Allow explicit model downloads this session
      </label>
      <Text fontSize="xs" mt={1}>Off at every launch. Downloads only start when you press Download. The pinned model CDN (models.openclipper.grepcut.com) receives your IP address and requested model filename, never your project media. Models are checked against this release's SHA-256 manifest.</Text>
      {error && <Text role="alert" fontSize="xs" color="red.400">{error}</Text>}
    </Box>
  );
}

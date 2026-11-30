import { useEffect, useState } from "react";
import { Box, Button, Input, Text, VStack, HStack } from "@chakra-ui/react";
import { invoke } from "@tauri-apps/api/core";

type Source = { endpoint: string; artifactOrigin: string; publicKey: string };
type Update = { version: string; currentVersion: string; body?: string; downloadUrl: string };
const empty: Source = { endpoint: "", artifactOrigin: "", publicKey: "" };

export function PrivateUpdateSection() {
  const [source, setSource] = useState<Source>(empty);
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState<Update | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => { void invoke<Source|null>("get_private_update_source").then(value => {
    if(value){setSource(value);setEnabled(true);}
  }).catch(e=>setMessage(String(e))); }, []);
  const configure = async (active: boolean) => {
    setMessage("");
    try {
      await invoke("set_private_update_source", { source: active ? source : null });
      setEnabled(active); setPending(null);
      if(!active) setMessage("Update access disabled.");
    } catch(e) {setMessage(String(e));}
  };
  const check = async () => {
    setBusy(true);setPending(null);setMessage("");
    try {
      const update = await invoke<Update|null>("check_for_app_update");
      setPending(update);setMessage(update ? "Signed package available; verify the publisher before installing." : "No newer release reported.");
    } catch(e){setMessage(String(e));} finally {setBusy(false);}
  };
  const install = async () => {
    setBusy(true);setMessage("");
    try {await invoke("install_app_update");setPending(null);} catch(e){setMessage(String(e));} finally{setBusy(false);}
  };
  return <Box borderWidth="1px" borderRadius="xl" p={4}>
    <VStack align="stretch" gap={3}>
      <Text fontSize="lg" fontWeight="semibold">Signed application updates</Text>
      <Text fontSize="sm">Disabled at launch. No default server, no background checks. Use a trusted privacy-edition publisher's HTTPS manifest and independently verified Tauri public signing key.</Text>
      <Input aria-label="Update manifest URL" placeholder="https://your-publisher.example/latest.json" value={source.endpoint} disabled={enabled} onChange={e=>setSource({...source,endpoint:e.target.value})}/>
      <Input aria-label="Approved artifact origin" placeholder="https://your-publisher.example" value={source.artifactOrigin} disabled={enabled} onChange={e=>setSource({...source,artifactOrigin:e.target.value})}/>
      <Input aria-label="Updater public signing key" placeholder="Tauri updater public key (base64)" value={source.publicKey} disabled={enabled} onChange={e=>setSource({...source,publicKey:e.target.value})}/>
      <HStack flexWrap="wrap">
        <Button size="sm" onClick={()=>void configure(!enabled)}>{enabled?"Disable update access":"Enable manual updates this session"}</Button>
        <Button size="sm" disabled={!enabled||busy} onClick={()=>void check()}>Check now</Button>
        <Button size="sm" disabled={!enabled||busy||!pending} onClick={()=>void install()}>Verify and install</Button>
      </HStack>
      {enabled && <Text fontSize="sm">Manual update access is enabled for this session.</Text>}
      {pending&&<Text fontSize="sm" whiteSpace="pre-wrap">Version {pending.version} from {pending.downloadUrl}{"\n"}{pending.body}</Text>}
      {message&&<Text role="status" fontSize="sm">{message}</Text>}
    </VStack>
  </Box>;
}

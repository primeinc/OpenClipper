import { useEffect,useState } from "react";
import { Box, Text,VStack } from "@chakra-ui/react";
import { invoke } from "@tauri-apps/api/core";
export function ExternalLinksSection(){
 const [enabled,setEnabled]=useState(false);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 useEffect(()=>{void invoke<boolean>("get_external_links_allowed").then(setEnabled).catch(e=>setError(String(e)));},[]);
 async function toggle(allowed:boolean){
   setBusy(true);setError("");
   try{await invoke("set_external_links_allowed",{allowed});setEnabled(allowed);}
   catch(e){setError(String(e));}finally{setBusy(false);}
 }
 return <Box borderWidth="1px" borderRadius="xl" p={4}><VStack align="stretch" gap={2}>
  <Text fontSize="lg" fontWeight="semibold">External websites</Text>
  <label><input type="checkbox" checked={enabled} disabled={busy} onChange={e=>void toggle(e.target.checked)}/> Allow explicit external help and published-video links this session</label>
  <Text fontSize="sm">Off at launch. Each link opens in the system browser only after a native destination confirmation. No automatic browser launches or project uploads.</Text>
  {error&&<Text role="alert" fontSize="sm">{error}</Text>}
 </VStack></Box>;
}

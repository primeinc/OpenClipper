import { invoke } from "@tauri-apps/api/core";
export async function openExternalUrl(url:string):Promise<void>{await invoke("open_private_external_link",{url});}

import { invoke } from "@tauri-apps/api/core";
import { assertCloudOperation, type CloudOperationPermit } from "./project-cloud-privacy.service";

export type CloudTranscriptionProvider = "groq" | "openrouter";
export interface TranscriptionApiKeyPublicView {
  provider: CloudTranscriptionProvider;
  isKeyConfigured: boolean;
  keyPreview: string | null;
}

// Native session memory only; no persistent storage or plaintext getter.
export const transcriptionApiKeysService = {
  getPublic(provider: CloudTranscriptionProvider) {
    return invoke<TranscriptionApiKeyPublicView>("get_cloud_key", { provider });
  },
  set(provider: CloudTranscriptionProvider, apiKey: string) {
    return invoke<TranscriptionApiKeyPublicView>("set_cloud_key", { provider, apiKey });
  },
  clear(provider: CloudTranscriptionProvider) {
    return invoke<void>("clear_cloud_key", { provider });
  },
  async validate(permit: CloudOperationPermit, provider: CloudTranscriptionProvider): Promise<boolean> {
    assertCloudOperation(permit, provider, "credential-test");
    return invoke<boolean>("cloud_validate_key", { token: permit.token });
  },
};

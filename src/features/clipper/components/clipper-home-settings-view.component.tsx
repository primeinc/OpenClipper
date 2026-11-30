import { LocalDiagnosticsSection } from "./settings/local-diagnostics-section.component";
import { Text, VStack } from "@chakra-ui/react";
import { useTheme } from "../../../theme";
import { SecondaryMainTitle } from "../../../shared/fonts/secondary-main-title.font";
import { TranscriptionSection } from "./settings/transcription-section.component";
import { FillMetadataAgentPromptSection } from "./settings/fill-metadata-agent-prompt-section.component";
import { DeleteAccountSection } from "../../settings/delete-account-section.component";

export function ClipperHomeSettingsView() {
  const { theme } = useTheme();

  return (
    <VStack align="stretch" gap={10}>
      <VStack align="start" gap={2} maxW="720px">
        <SecondaryMainTitle
          fontSize={{ base: "2xl", md: "3xl" }}
          fontWeight="semibold"
          letterSpacing="-0.03em"
        >
          Settings
        </SecondaryMainTitle>
        <Text color={theme.text.muted} fontSize="md" lineHeight="1.6" maxW="36em">
          Local processing is the default. Cloud access requires explicit authorization in each project, independently of credentials.
        </Text>
      </VStack>

      <LocalDiagnosticsSection />
      <Text color={theme.text.muted} fontSize="sm">No upstream update channel. Install verified privacy-edition builds manually.</Text>
      <TranscriptionSection variant="flat" />
      <FillMetadataAgentPromptSection />
      <DeleteAccountSection />
    </VStack>
  );
}

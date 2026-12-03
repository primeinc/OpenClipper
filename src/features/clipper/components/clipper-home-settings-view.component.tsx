import { ExternalLinksSection } from "./settings/external-links-section.component";
import { PrivateUpdateSection } from "./settings/private-update-section.component";
import { LocalDiagnosticsSection } from "./settings/local-diagnostics-section.component";
import { Text, VStack } from "@chakra-ui/react";
import { useTheme } from "../../../theme";
import { SecondaryMainTitle } from "../../../shared/fonts/secondary-main-title.font";
import { TranscriptionSection } from "./settings/transcription-section.component";
import { FillMetadataAgentPromptSection } from "./settings/fill-metadata-agent-prompt-section.component";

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
      <PrivateUpdateSection />
      <ExternalLinksSection />
      <TranscriptionSection variant="flat" />
      <FillMetadataAgentPromptSection />
    </VStack>
  );
}

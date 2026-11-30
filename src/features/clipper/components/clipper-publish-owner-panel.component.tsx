import React from "react";
import { Box, Text, VStack } from "@chakra-ui/react";
import { useClipperOwners } from "../hooks/use-clipper-owners.hook";
import { useClipperUi } from "../shared/use-clipper-ui.hook";
export function ClipperPublishOwnerPanel({ ownerId, connectedSplit = false }: { ownerId: string | null; connectedSplit?: boolean }) {
  const { theme } = useClipperUi();
  const { owners } = useClipperOwners();
  const owner = owners.find(row=>row.id === ownerId) ?? null;
  if (!ownerId) {
      setLinkedChannels([]);
      return;
    }
    void loadOwnerChannels(ownerId).then(setLinkedChannels);
  }, [ownerId, loadOwnerChannels, owners]);

  if (!ownerId) {
    return null;
  }

  if (!owner) {
    return (
      <Box p={8}>
        <Text color={theme.text.muted}>Loading owner…</Text>
      </Box>
    );
  }

  return (
    <VStack
      align="stretch"
      h="full"
      gap={4}
      borderRadius={connectedSplit ? 0 : "2xl"}
      border={connectedSplit ? "none" : "1px solid"}
      borderColor={theme.border.primary}
      bg={connectedSplit ? "transparent" : theme.background.card}
      p={4}
      overflow="auto"
    >
      <VStack align="start" gap={1}>
        <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
          {owner.name}
        </Text>
        <Text fontSize="xs" color={theme.text.muted}>
          {owner.projectCount} projects
        </Text>
      </VStack>

      {owner.notes ? (
        <Text fontSize="sm" color={theme.text.muted}>
          {owner.notes}
        </Text>
      ) : null}

    </VStack>
  );
}

import React, { useCallback, useEffect, useState } from "react";
import { Box, HStack, Text, VStack } from "@chakra-ui/react";
import { Plus } from "lucide-react";
import { OutlinedActionButton } from "../../../shared/components/buttons/outlined-action-button.component";
import { StyledModal } from "../../../shared/components/styled-modal.component";
import { ThemedInput } from "../../../shared/components/ui/themed-input.component";
import { SecondaryMainTitle } from "../../../shared/fonts/secondary-main-title.font";
import { useTheme } from "../../../theme";
import { useClipperOwners } from "../hooks/use-clipper-owners.hook";
import { fetchClipperOwnerProjects, type ClipperProjectSummary } from "../persistence/clipper-owner-db-api.util";
import { appToast } from "../../../shared/utils/toast.service";
import type { ClipperLayoutBackLink } from "../components/clipper-layout.component";
import { ClipperOwnerDetailPanel } from "./clipper-owner-detail-panel.component";
import { ClipperOwnerListRow } from "./clipper-owner-list-row.component";

type OwnersScreen = "list" | "detail";

interface ClipperOwnersViewProps {
  onHeaderBackChange?: (back: ClipperLayoutBackLink | null) => void;
}

export function ClipperOwnersView({ onHeaderBackChange }: ClipperOwnersViewProps) {
  const { theme } = useTheme();
  const {
    owners,
    loading,
    saveOwner,
    removeOwner,
  } = useClipperOwners();
  const [screen, setScreen] = useState<OwnersScreen>("list");
  const [selectedOwnerId, setSelectedOwnerId] = useState<string | null>(null);
  const [projects, setProjects] = useState<ClipperProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [newOwnerName, setNewOwnerName] = useState("");

  const selectedOwner = owners.find((owner) => owner.id === selectedOwnerId) ?? null;

  useEffect(() => {
    let active = true;
    setProjectsLoading(true);
    setProjects([]);
    if (!selectedOwnerId) return;
    void fetchClipperOwnerProjects(selectedOwnerId).then((next) => {
      if (active) { setProjects(next); setProjectsLoading(false); }
    }).catch(() => {
      if (active) appToast.error("Could not check assigned projects", "Reopen this owner before trying to delete it.");
    });
    return () => { active = false; };
  }, [selectedOwnerId, owners]);

  const handleCreateOwner = useCallback(async () => {
    const name = newOwnerName.trim();
    if (!name) return;
    const saved = await saveOwner({ name });
    setNewOwnerName("");
    setCreateOpen(false);
    setSelectedOwnerId(saved.id);
    setScreen("detail");
    appToast.success("Owner created", `${saved.name} is ready.`);
  }, [newOwnerName, saveOwner]);

  const handleOpenOwner = useCallback((ownerId: string) => {
    setSelectedOwnerId(ownerId);
    setScreen("detail");
  }, []);

  const handleBackToList = useCallback(() => {
    setScreen("list");
    setSelectedOwnerId(null);
  }, []);

  useEffect(() => {
    if (!onHeaderBackChange) return;

    if (screen === "list") {
      onHeaderBackChange(null);
      return;
    }
    if (screen === "detail") {
      onHeaderBackChange({
        label: "Back to owners",
        onClick: handleBackToList,
      });
      return;
    }
  }, [screen, handleBackToList, onHeaderBackChange]);

  useEffect(() => {
    return () => onHeaderBackChange?.(null);
  }, [onHeaderBackChange]);

  const handleDeleteOwner = useCallback(async () => {
    if (!selectedOwner) return;
    await removeOwner(selectedOwner.id);
    setSelectedOwnerId(null);
    setScreen("list");
    appToast.success("Owner deleted");
  }, [removeOwner, selectedOwner]);

  if (screen === "detail" && selectedOwner) {
    return (
      <ClipperOwnerDetailPanel
        owner={selectedOwner}
        projects={projects}
        projectsLoading={projectsLoading}
        onSave={async (name, notes) => {
          await saveOwner({ id: selectedOwner.id, name, notes });
          appToast.success("Owner saved");
        }}
        onDelete={handleDeleteOwner}
      />
    );
  }

  return (
    <VStack align="stretch" gap={8} flex="1" minH={0}>
      <HStack justify="space-between" align="start" flexWrap="wrap" gap={4} flexShrink={0}>
        <VStack align="start" gap={2} maxW="640px">
          <SecondaryMainTitle
            fontSize={{ base: "2xl", md: "3xl" }}
            fontWeight="bold"
            color={theme.text.primary}
          >
            Owners
          </SecondaryMainTitle>
          <Text color={theme.text.muted}>
            Group local projects under content owners.
          </Text>
        </VStack>
        <VStack align="stretch" gap={2} minW={{ base: "full", sm: "240px" }}>
          <OutlinedActionButton
            width="100%"
            justifyContent="flex-start"
            startIcon={<Plus size={16} />}
            onClick={() => setCreateOpen(true)}
          >
            Add owner
          </OutlinedActionButton>
        </VStack>
      </HStack>

      {loading ? (
        <Text color={theme.text.muted}>Loading owners…</Text>
      ) : owners.length === 0 ? (
        <Box
          p={10}
          borderRadius="2xl"
          border="1px dashed"
          borderColor={theme.dashboard.border}
          textAlign="center"
          bg={theme.background.card}
          flex="1"
          display="flex"
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
        >
          <Text color={theme.text.primary} fontWeight="semibold" mb={2}>
            No owners yet
          </Text>
          <Text color={theme.text.muted} mb={5}>
            Create an owner to organize projects.
          </Text>
          <OutlinedActionButton
            width="100%"
            maxW="320px"
            justifyContent="center"
            startIcon={<Plus size={16} />}
            onClick={() => setCreateOpen(true)}
          >
            Add owner
          </OutlinedActionButton>
        </Box>
      ) : (
        <VStack align="stretch" gap={3}>
          {owners.map((owner) => (
            <ClipperOwnerListRow
              key={owner.id}
              owner={owner}
              onOpen={() => handleOpenOwner(owner.id)}
            />
          ))}
        </VStack>
      )}

      <StyledModal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Add owner"
        onFormSubmit={() => void handleCreateOwner().catch(() => appToast.error("Could not create owner"))}
        footer={
          <OutlinedActionButton onClick={() => void handleCreateOwner().catch(() => appToast.error("Could not create owner"))}>
            Create
          </OutlinedActionButton>
        }
      >
        <ThemedInput
          value={newOwnerName}
          onChange={(event) => setNewOwnerName(event.target.value)}
          placeholder="Owner name"
        />
      </StyledModal>
    </VStack>
  );
}

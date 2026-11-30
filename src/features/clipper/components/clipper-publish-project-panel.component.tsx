import React, { useMemo } from "react";
import { Box, Text, VStack } from "@chakra-ui/react";
import { ThemedSelect } from "../../../shared/components/ui/themed-select.component";
import type { ClipperExportMapItem } from "../persistence/clipper-export-db-api.util";
import { useClipperOwners } from "../hooks/use-clipper-owners.hook";
import { useClipperPublishExportThumbnails } from "../hooks/use-clipper-publish-export-thumbnails.hook";
import { useClipperUi } from "../shared/use-clipper-ui.hook";
import { ClipperPublishProjectExportRow } from "./clipper-publish-project-export-row.component";

interface SelectedPublishProject {
  projectId: string;
  projectName: string;
  clipperOwnerId: string | null;
  clipperOwnerName: string | null;
  exports: ClipperExportMapItem[];
}
export function ClipperPublishProjectPanel({ project, onSelectExport, connectedSplit = false }: {
  project: SelectedPublishProject | null;
  onSelectExport: (exportId: string) => void;
  connectedSplit?: boolean;
}) {
  const { theme } = useClipperUi();
  const { owners, assignProjectOwner } = useClipperOwners();
  const ownerSelectOptions = useMemo(() => [{value:"",label:"Unassigned"}, ...owners.map(o=>({value:o.id,label:o.name}))], [owners]);
  const hasOwner = Boolean(project?.clipperOwnerId);
  const sortedExports = useMemo(() => [...(project?.exports ?? [])].sort((a,b)=>a.clipIndex-b.clipIndex || a.formatLabel.localeCompare(b.formatLabel)), [project]);
  const { thumbnails } = useClipperPublishExportThumbnails(sortedExports);
  if (!project) {
    return (
      <Box
        h="full"
        borderRadius={connectedSplit ? 0 : "2xl"}
        border={connectedSplit ? "none" : "1px dashed"}
        borderColor={theme.dashboard.border}
        bg={connectedSplit ? "transparent" : theme.background.card}
        p={8}
        display="flex"
        alignItems="center"
        justifyContent="center"
      >
        <Text color={theme.text.muted} textAlign="center">
          Select the project hub on the map to assign an owner and manage local exports.
        </Text>
      </Box>
    );
  }

  return (
    <VStack
      align="stretch"
      h="full"
      gap={5}
      borderRadius={connectedSplit ? 0 : "2xl"}
      border={connectedSplit ? "none" : "1px solid"}
      borderColor={theme.border.primary}
      bg={connectedSplit ? "transparent" : theme.background.card}
      p={4}
      overflow="auto"
    >
      <VStack align="start" gap={1}>
        <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
          {project.projectName}
        </Text>
        <Text fontSize="xs" color={theme.text.muted}>
          {project.exports.length} export{project.exports.length !== 1 ? "s" : ""}
        </Text>
      </VStack>

      <VStack align="stretch" gap={2}>
        <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
          Owner
        </Text>
        <ThemedSelect
          value={project.clipperOwnerId ?? ""}
          onChange={(value) => void assignProjectOwner(project.projectId, value || null)}
          options={ownerSelectOptions}
        />
        {!hasOwner ? (
          <Text fontSize="xs" color={theme.text.muted} lineHeight="1.5">
            Assign an owner to organize this project.
          </Text>
        ) : null}
      </VStack>

      <VStack align="stretch" gap={2.5}>
        <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
          Local exports
        </Text>
        {sortedExports.length === 0 ? (
          <Text fontSize="xs" color={theme.text.muted} lineHeight="1.5">
            No exports for this project yet.
          </Text>
        ) : (
          sortedExports.map((item) => (
            <ClipperPublishProjectExportRow
              key={item.id}
              item={item}
              thumbnail={thumbnails[item.id]}
              onSelectExport={onSelectExport}
            />
          ))
        )}
      </VStack>
    </VStack>
  );
}

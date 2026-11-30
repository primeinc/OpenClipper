import React, { useCallback, useEffect, useState, useMemo } from "react";
import { Box, Center, HStack, Text, VStack } from "@chakra-ui/react";
import { Copy } from "lucide-react";
import { AppLoader } from "../../../shared/components/app-loader.component";
import { OutlinedActionButton } from "../../../shared/components/buttons/outlined-action-button.component";
import { SecondaryMainTitle } from "../../../shared/fonts/secondary-main-title.font";
import { useTheme } from "../../../theme";
import { appToast } from "../../../shared/utils/toast.service";
import { getOpenClipperMcpPath } from "../persistence/clipper-export-db-api.util";
import { buildMcpConfigSnippet, type ExportSocialFields } from "../persistence/clipper-export-social.util";
import { useClipperPublishExportDelete } from "../hooks/use-clipper-publish-export-delete.hook";
import { useClipperPublishMap } from "../hooks/use-clipper-publish-map.hook";
import { ClipperPublishGraph } from "./clipper-publish-graph.component";
import { ClipperPublishDetailPanel } from "./clipper-publish-detail-panel.component";
import { ClipperPublishProjectPanel } from "./clipper-publish-project-panel.component";
import { ClipperPublishOwnerPanel } from "./clipper-publish-owner-panel.component";
import { ClipperPublishSplitLayout } from "./clipper-publish-split-layout.component";
import { loadClipperSettings } from "../settings/settings-storage.util";
import { getFillMetadataAgentPrompt } from "../shared/clipper-fill-metadata-agent-prompt.util";

export function ClipperPublishView() {
  const { theme } = useTheme();
  const {items,graphData,loading,mediaLoading,selection,selectedExportId,selectedProjectId,selectedOwnerId,selectedItem,selectedProject,selectedResult,selectNode,selectExport,refresh} = useClipperPublishMap();
  const [mcpStdioPath, setMcpStdioPath] = useState("");
  useEffect(()=>{void getOpenClipperMcpPath().then(setMcpStdioPath).catch(()=>{});},[]);
  const mcpConfigSnippet = useMemo(()=>buildMcpConfigSnippet({stdioPath:mcpStdioPath||undefined}),[mcpStdioPath]);
  const handleCopyMcpConfig = useCallback(async ()=>{
    try {await navigator.clipboard.writeText(mcpConfigSnippet);appToast.success("MCP config copied");}
    catch {appToast.error("Clipboard copy failed");}
  },[mcpConfigSnippet]);
  const handleCopyFillMetadataAgentPrompt = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(getFillMetadataAgentPrompt(loadClipperSettings()));
      appToast.success("Agent prompt copied");
    } catch {
      appToast.error("Clipboard copy failed");
    }
  }, []);

  const handleMetadataSaved = useCallback(
    (_exportId: string, _fields: ExportSocialFields) => {
      void refresh();
    },
    [refresh],
  );

  const handleExportDeleted = useCallback(() => {
    selectNode(null);
  }, [selectNode]);

  const { deleteConfirmArmed, disarmDeleteConfirm, executeDelete } = useClipperPublishExportDelete({
    item: selection.kind === "export" ? selectedItem : null,
    canDelete: Boolean(selectedItem),
    onDeleted: handleExportDeleted,
  });

  const handleBackToProject = useCallback(() => {
    if (!selectedItem) return;
    selectNode(`project:${selectedItem.projectId}`, "project");
  }, [selectNode, selectedItem]);

  return (
    <VStack align="stretch" gap={6} flex="1" minH={0}>
      <HStack justify="space-between" align="center" flexWrap="wrap" gap={3} flexShrink={0}>
        <SecondaryMainTitle
          fontSize={{ base: "2xl", md: "3xl" }}
          fontWeight="bold"
          color={theme.text.primary}
        >
          Export map
        </SecondaryMainTitle>
        <HStack gap={2} flexWrap="wrap">
          <OutlinedActionButton
            startIcon={<Copy size={16} />}
            onClick={() => void handleCopyFillMetadataAgentPrompt()}
            whiteSpace="nowrap"
          >
            Copy &quot;fill all metadata&quot; agent prompt
          </OutlinedActionButton>
          <OutlinedActionButton
            startIcon={<Copy size={16} />}
            onClick={() => void handleCopyMcpConfig()}
            whiteSpace="nowrap"
          >
            Copy MCP config
          </OutlinedActionButton>
        </HStack>
      </HStack>

      {loading && items.length === 0 ? (
        <Center py={16} flex="1">
          <AppLoader />
        </Center>
      ) : items.length === 0 ? (
        <Box
          p={10}
          borderRadius="2xl"
          border="1px dashed"
          borderColor={theme.dashboard.border}
          textAlign="center"
          bg={theme.background.card}
        >
          <Text color={theme.text.primary} fontWeight="semibold" mb={2}>
            No exports yet
          </Text>
          <Text color={theme.text.muted}>
            Export clips from a project session to see them on the export map.
          </Text>
        </Box>
      ) : (
        <ClipperPublishSplitLayout
          graph={
            <ClipperPublishGraph
              graphData={graphData}
              items={items}
              selectedExportId={selectedExportId}
              selectedProjectId={selectedProjectId}
              selectedOwnerId={selectedOwnerId}
              onNodeClick={selectNode}
              deleteConfirmArmed={deleteConfirmArmed}
              onCancelDeleteConfirm={disarmDeleteConfirm}
              connectedSplit
            />
          }
          detail={
            selection.kind === "export" ? (
              <ClipperPublishDetailPanel
                item={selectedItem}
                result={selectedResult}
                mediaLoading={mediaLoading}
                onMetadataSaved={handleMetadataSaved}
                onDeleteExport={executeDelete}
                onDeleteInteractionStart={disarmDeleteConfirm}
                onBack={handleBackToProject}
                connectedSplit
              />
            ) : selection.kind === "owner" ? (
              <ClipperPublishOwnerPanel
                ownerId={selectedOwnerId}
                connectedSplit
              />
            ) : (
              <ClipperPublishProjectPanel
                project={selectedProject}
                onSelectExport={selectExport}
                connectedSplit
              />
            )
          }
        />
      )}

    </VStack>
  );
}

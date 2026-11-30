import { openExternalUrl } from "../../../shared/utils/open-external-url.util";
import React from "react";
import { HStack, Text, VStack } from "@chakra-ui/react";
import { CheckCircle2 } from "lucide-react";
import type {
  ClipperExportMapItem,
  ClipperExportPublishRecord,
} from "../persistence/clipper-export-db-api.util";
import { useClipperUi } from "../shared/use-clipper-ui.hook";
import {
  getMapPublishTargets,
  mapPublishPlatformLabel,
  publishRecordForPlatform,
  succeededPublishesOutsideMapTargets,
} from "../shared/clipper-map-publish.util";

interface ClipperPublishDetailStatusProps {
  item: ClipperExportMapItem;
}

export function ClipperPublishDetailStatus({ item }: ClipperPublishDetailStatusProps) {
  const { theme } = useClipperUi();
  const published: ClipperExportPublishRecord[] = [
    ...getMapPublishTargets(item.formatId)
      .map((platform) => publishRecordForPlatform(item, platform))
      .filter((record): record is ClipperExportPublishRecord => record?.status === "succeeded"),
    ...succeededPublishesOutsideMapTargets(item),
  ];

  if (published.length === 0) return null;

  return (
    <VStack align="stretch" gap={2}>
      {published.map((record) => (
        <HStack
          key={record.platform}
          gap={2}
          p={3}
          borderRadius="xl"
          bg="rgba(34, 197, 94, 0.12)"
          border="1px solid"
          borderColor="rgba(34, 197, 94, 0.35)"
        >
          <CheckCircle2 size={18} color="#22c55e" />
          <Text fontSize="sm" color={theme.text.primary} flex={1}>
            Published to {mapPublishPlatformLabel(record.platform, item.formatId)}
          </Text>
          {record.watchUrl && <button type="button" onClick={()=>void openExternalUrl(record.watchUrl!).catch(error=>window.alert(String(error)))}>Open published video</button>}
        </HStack>
      ))}
    </VStack>
  );
}

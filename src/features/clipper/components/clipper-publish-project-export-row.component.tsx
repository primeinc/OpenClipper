import React from "react";
import { HStack, Text, VStack } from "@chakra-ui/react";
import type { ClipperExportMapItem } from "../persistence/clipper-export-db-api.util";
import { ClipperPublishExportThumb } from "./clipper-publish-export-thumb.component";
import { ClipperExportRevealButton } from "./clipper-export-reveal-button.component";
import { ClipperPublishMetadataIncompleteTag } from "./clipper-publish-metadata-incomplete-tag.component";

export function ClipperPublishProjectExportRow({ item, thumbnail, onSelectExport }: {
  item: ClipperExportMapItem; thumbnail?: HTMLCanvasElement; onSelectExport: (id:string)=>void;
}) {
  return <HStack borderWidth="1px" borderRadius="lg" p={3} align="start">
    <ClipperPublishExportThumb clipIndex={item.clipIndex} thumbnail={thumbnail} onPreview={()=>onSelectExport(item.id)} />
    <VStack align="stretch" flex="1" minW={0}>
      <Text fontWeight="semibold" fontSize="sm">Clip {item.clipIndex+1} · {item.formatLabel}</Text>
      <Text fontSize="xs" truncate>{item.socialTitle || item.fileName}</Text>
      {item.missingFields.length > 0 && <ClipperPublishMetadataIncompleteTag onClick={()=>onSelectExport(item.id)} />}
      <ClipperExportRevealButton projectId={item.projectId} fileName={item.fileName} />
    </VStack>
  </HStack>;
}

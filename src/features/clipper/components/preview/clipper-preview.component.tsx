import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, VStack } from "@chakra-ui/react";
import { deriveRegionsFromLayoutTracks } from "../../engine/reframe/collage";
import type { ClipperClipSegmentWindow } from "../../engine/segmentation";
import { useClipperPreviewPlayback } from "../../hooks/use-clipper-preview-playback.hook";
import { useClipperBrandingLogo } from "../../hooks/use-clipper-branding-logo.hook";
import { activeClipPreviewsForMode } from "../../hooks/clipper-pipeline/clip-preview.util";
import { CLIPPER_FORMAT_DEFS } from "../../shared/formats.util";
import { useClipperUi } from "../../shared/use-clipper-ui.hook";
import { ClipperSettingsDrawer, type ClipperSettingsDrawerPanel } from "../clipper-settings-drawer.component";
import { ClipperPreviewFormatsFooter } from "./formats-footer.component";
import { ClipperPreviewHeroSection } from "./hero-section.component";
import { ClipperPreviewSidePanel } from "./side-panel.component";
import type { ClipperPreviewProps } from "./clipper-preview.types";

export type { ClipperPreviewProps } from "./clipper-preview.types";

export const ClipperPreview: React.FC<ClipperPreviewProps> = (props) => {
  const {
    rangeTrimmedVideoUrl,
    autoPartsClipPreviews,
    aiClipPreviews,
    manualClipPreviews,
    clipSourceMode,
    activeClipIndex,
    onSelectClip,
    settings,
    onUpdateSettings,
    getFrameContext,
    sourceFileName,
    settingsDrawerVisible = true,
  } = props;

  const { theme } = useClipperUi();
  const [activeSettingsPanel, setActiveSettingsPanel] = useState<ClipperSettingsDrawerPanel | null>(null);

  useEffect(() => {
    if (!settingsDrawerVisible) {
      setActiveSettingsPanel(null);
    }
  }, [settingsDrawerVisible]);
  const safeAutoPartsPreviews = autoPartsClipPreviews ?? [];
  const safeAiPreviews = aiClipPreviews ?? [];
  const safeManualPreviews = manualClipPreviews ?? [];
  const heroPreviews = activeClipPreviewsForMode(
    clipSourceMode,
    safeAutoPartsPreviews,
    safeAiPreviews,
    safeManualPreviews,
  );
  const activePreview =
    heroPreviews.find((p) => p.clip.index === activeClipIndex) ?? heroPreviews[0];
  const activeClip = activePreview?.clip;
  const clipStartSec = activeClip?.startSec ?? 0;
  const clipEndSec = activeClip?.endSec ?? 60;
  const clipDuration = activeClip?.durationSec ?? 60;
  const clipSegments: ClipperClipSegmentWindow[] = activeClip?.segments?.length
    ? activeClip.segments
    : [{ startSec: clipStartSec, endSec: clipEndSec }];
  const playbackStart = clipSegments[0]?.startSec ?? clipStartSec;
  const playbackEnd = clipSegments.at(-1)?.endSec ?? clipEndSec;

  const previewFormats = CLIPPER_FORMAT_DEFS;

  const primaryFormat = useMemo(() => {
    const vertical = previewFormats.find((f) => f.aspectId === "9-16");
    return vertical ?? previewFormats[0];
  }, [previewFormats]);

  const secondaryFormats = useMemo(
    () => previewFormats.filter((f) => f.id !== primaryFormat?.id),
    [previewFormats, primaryFormat?.id],
  );

  const smartCropAnalysis = getFrameContext()?.smartCropAnalysis ?? null;
  const collageRegions = useMemo(
    () => deriveRegionsFromLayoutTracks(smartCropAnalysis),
    [smartCropAnalysis],
  );

  const { epoch: brandingLogoEpoch } = useClipperBrandingLogo(
    settings.branding.kind === "logo" ? settings.branding.imagePath : null,
  );

  const { videoRef, registerCanvas, previewRegionRef, togglePlay, seekToTranscriptTime } =
    useClipperPreviewPlayback({
      rangeTrimmedVideoUrl,
      previewActive: settingsDrawerVisible,
      activeClipIndex,
      clipStartSec,
      clipEndSec,
      clipDuration,
      clipSegments,
      playbackStart,
      playbackEnd,
      previewFormats,
      primaryFormat,
      getFrameContext,
      settings,
      brandingLogoEpoch,
      onSelectClip,
    });

  const pausePreview = useCallback(() => {
    videoRef.current?.pause();
  }, [videoRef]);

  return (
    <VStack align="stretch" gap={4}>
      <Box
        position="fixed"
        width="1px"
        height="1px"
        opacity={0}
        pointerEvents="none"
        left="-9999px"
        aria-hidden
      >
        <video
          ref={videoRef}
          preload="metadata"
          playsInline
        />
      </Box>

      <Box
        ref={previewRegionRef}
        w="full"
        position="relative"
        display={{ base: "flex", lg: "block" }}
        flexDirection={{ base: "column" }}
        gap={{ base: 8, lg: 0 }}
      >
        <ClipperPreviewHeroSection
          videoRef={videoRef}
          registerCanvas={registerCanvas}
          primaryFormat={primaryFormat}
          clipSegments={clipSegments}
          clipDuration={clipDuration}
          activeClipIndex={activeClipIndex}
          sourceFileName={sourceFileName}
          theme={theme}
          onTogglePlay={togglePlay}
        />

        <ClipperPreviewSidePanel
          {...props}
          theme={theme}
          safeAutoPartsPreviews={safeAutoPartsPreviews}
          safeAiPreviews={safeAiPreviews}
          safeManualPreviews={safeManualPreviews}
          collageRegions={collageRegions}
          seekToTranscriptTime={seekToTranscriptTime}
          pausePreview={pausePreview}
        />
      </Box>

      <ClipperPreviewFormatsFooter
        secondaryFormats={secondaryFormats}
        registerCanvas={registerCanvas}
      />

      <ClipperSettingsDrawer
        activePanel={activeSettingsPanel}
        onActivePanelChange={setActiveSettingsPanel}
        settings={settings}
        words={activeClip?.words ?? []}
        onUpdateSettings={onUpdateSettings}
        visible={settingsDrawerVisible}
      />
    </VStack>
  );
};

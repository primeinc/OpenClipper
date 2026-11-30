import React from "react";
import { HStack, Text, VStack } from "@chakra-ui/react";
import type { ClipperCodecAcceleration, ClipperFormatSettings, ClipperQualityPreset, ClipperResolutionCap } from "../../settings/settings.util";
import { useClipperUi } from "../../shared/use-clipper-ui.hook";
import { isTauri } from "../../../../shared/utils/platform.util";
import { SegmentedControl, SettingSection } from "./setting-controls.component";

interface ExportFormatControlsProps {
  formats: ClipperFormatSettings;
  onChange: (patch: Partial<ClipperFormatSettings>) => void;
  /** Stacked (drawer) vs compact wrap (render queue bar). */
  layout?: "stack" | "bar";
}

const QUALITY_OPTIONS: { value: ClipperQualityPreset; label: string }[] = [
  { value: "draft", label: "Draft" },
  { value: "standard", label: "Standard" },
  { value: "high", label: "High" },
];

const RESOLUTION_OPTIONS: { value: ClipperResolutionCap; label: string }[] = [
  { value: "source", label: "Source" },
  { value: "1080p", label: "1080p" },
  { value: "720p", label: "720p" },
];

const ACCELERATION_OPTIONS: { value: ClipperCodecAcceleration; label: string }[] = [
  { value: "no-preference", label: "Auto" },
  { value: "prefer-hardware", label: "Hardware" },
  { value: "prefer-software", label: "Software" },
];

export const ExportFormatControls: React.FC<ExportFormatControlsProps> = ({
  formats,
  onChange,
  layout = "stack",
}) => {
  const { theme } = useClipperUi();

  const codecControls = (
    <>
      {isTauri() && <Text fontSize="xs" color={theme.text.onBrandMuted}>Video decode: Native FFmpeg (software, owned frames)</Text>}
      {(["decodeAcceleration", "encodeAcceleration"] as const).filter(key => !isTauri() || key === "encodeAcceleration").map((key) => (
        <VStack key={key} align="stretch" gap={1.5} flexShrink={0} minW="220px">
          <Text fontSize={layout === "bar" ? "xs" : "sm"} color={theme.text.onBrandMuted}>
            {key === "decodeAcceleration" ? "Video decode" : "Video encode"} preference
          </Text>
          <SegmentedControl
            options={ACCELERATION_OPTIONS}
            value={formats[key]}
            onChange={(value) => onChange(key === "decodeAcceleration"
              ? { decodeAcceleration: value }
              : { encodeAcceleration: value })}
          />
          <Text fontSize="xs" color={theme.text.onBrandMuted}>
            Runtime preference; not a physical GPU selector.
          </Text>
        </VStack>
      ))}
    </>
  );

  if (layout === "bar") {
    return (
      <>
        <VStack align="stretch" gap={1.5} flexShrink={0} minW="160px">
          <Text fontSize="xs" color={theme.text.onBrandMuted} lineHeight="1">
            Quality
          </Text>
          <SegmentedControl
            options={QUALITY_OPTIONS}
            value={formats.quality}
            onChange={(v) => onChange({ quality: v })}
          />
        </VStack>
        <VStack align="stretch" gap={1.5} flexShrink={0} minW="180px">
          <Text fontSize="xs" color={theme.text.onBrandMuted} lineHeight="1">
            Resolution cap
          </Text>
          <SegmentedControl
            options={RESOLUTION_OPTIONS}
            value={formats.resolutionCap}
            onChange={(v) => onChange({ resolutionCap: v })}
          />
        </VStack>
        {codecControls}
      </>
    );
  }

  return (
    <VStack align="stretch" gap={4}>
      <VStack align="stretch" gap={2}>
        <Text fontSize="sm" color={theme.text.onBrandMuted}>
          Quality
        </Text>
        <SegmentedControl options={QUALITY_OPTIONS} value={formats.quality} onChange={(v) => onChange({ quality: v })} />
      </VStack>

      <VStack align="stretch" gap={2}>
        <Text fontSize="sm" color={theme.text.onBrandMuted}>
          Resolution cap
        </Text>
        <SegmentedControl
          options={RESOLUTION_OPTIONS}
          value={formats.resolutionCap}
          onChange={(v) => onChange({ resolutionCap: v })}
        />
      </VStack>
      {codecControls}
    </VStack>
  );
};

interface PlatformsSectionProps {
  formats: ClipperFormatSettings;
  onChange: (patch: Partial<ClipperFormatSettings>) => void;
}

export const PlatformsSection: React.FC<PlatformsSectionProps> = ({ formats, onChange }) => {
  return (
    <SettingSection title="Export" description="Quality, resolution and video codec preferences" defaultOpen>
      <ExportFormatControls formats={formats} onChange={onChange} layout="stack" />
    </SettingSection>
  );
};

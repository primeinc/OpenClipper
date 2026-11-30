import type { ClipperFormatResult } from "../shared/state.util";


export type ExportSocialFields = Pick<
  ClipperFormatResult,
  "socialTitle" | "socialDescription" | "socialHashtags"
>;

export type SocialPatchMode = "overwrite" | "fill_missing";

export const EXPORT_SOCIAL_FIELD_LABELS: Record<keyof ExportSocialFields, string> = {
  socialTitle: "Title",
  socialDescription: "Description",
  socialHashtags: "Hashtags",
};

export function socialFieldsFromResult(result: ClipperFormatResult): ExportSocialFields {
  return {
    socialTitle: result.socialTitle ?? "",
    socialDescription: result.socialDescription ?? "",
    socialHashtags: result.socialHashtags ?? "",
  };
}

export function countMissingSocialFields(result: ClipperFormatResult): number {
  const fields = socialFieldsFromResult(result);
  return Object.values(fields).filter((value) => !value?.trim()).length;
}

/** Human-readable labels for empty title / description / hashtags on a publish-map export. */
export function missingMetadataFieldLabels(missingFields: string[]): string[] {
  return missingFields
    .map((field) => {
      switch (field) {
        case "title":
          return "Title";
        case "description":
          return "Description";
        case "hashtags":
          return "Hashtags";
        default:
          return field;
      }
    })
    .filter(Boolean);
}

/** Local MCP stdio only. No HTTP configuration is supported. */
export function buildMcpConfigSnippet(options: { stdioPath?: string }): string {
  return JSON.stringify({ mcpServers: {
    "open-clipper": { type: "stdio", command: options.stdioPath || "open-clipper-mcp", args: [] },
  } }, null, 2);
}

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Box, HStack, Text, VStack } from "@chakra-ui/react";
import { Copy } from "lucide-react";
import { useTheme } from "../../../theme";
import { SecondaryMainTitle } from "../../../shared/fonts/secondary-main-title.font";
import { AppLoader } from "../../../shared/components/app-loader.component";
import { OutlinedActionButton } from "../../../shared/components/buttons/outlined-action-button.component";
import { appToast } from "../../../shared/utils/toast.service";
import {
  getOpenClipperMcpPath,
} from "../persistence/clipper-export-db-api.util";
import { buildMcpConfigSnippet } from "../persistence/clipper-export-social.util";
import {
  fetchOpenClipperMcpToolsCatalog,
  type McpToolCatalogEntry,
  type McpToolSection,
  type McpToolsCatalog,
} from "../persistence/clipper-mcp-catalog-api.util";

async function copyToClipboard(text: string, successMessage: string) {
  try {
    await navigator.clipboard.writeText(text);
    appToast.success(successMessage);
  } catch {
    appToast.error("Clipboard copy failed");
  }
}

function formatExample(example: unknown): string {
  if (example === undefined || example === null) {
    return "No example defined";
  }
  return JSON.stringify(example, null, 2);
}

interface McpToolCardProps {
  tool: McpToolCatalogEntry;
  defaultExpanded: boolean;
}

function McpToolSectionBlock({
  section,
  defaultExpandedToolIndex,
}: {
  section: McpToolSection;
  defaultExpandedToolIndex: number | null;
}) {
  const { theme } = useTheme();

  return (
    <VStack align="stretch" gap={4}>
      <VStack align="start" gap={1}>
        <Text fontWeight="semibold" color={theme.text.primary}>
          {section.title} ({section.tools.length})
        </Text>
        <Text fontSize="sm" color={theme.text.muted} lineHeight="1.6">
          {section.description}
        </Text>
      </VStack>
      {section.tools.map((tool, index) => (
        <McpToolCard
          key={tool.name}
          tool={tool}
          defaultExpanded={index === defaultExpandedToolIndex}
        />
      ))}
    </VStack>
  );
}

function McpToolCard({ tool, defaultExpanded }: McpToolCardProps) {
  const { theme, mode } = useTheme();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const cardBg = mode === "dark" ? theme.background.card : "gray.50";

  return (
    <Box bg={cardBg} borderRadius="2xl" p={{ base: 4, md: 5 }}>
      <VStack align="stretch" gap={3}>
        <HStack justify="space-between" align="start" gap={4}>
          <VStack align="start" gap={1} minW={0} flex={1}>
            <Text fontFamily="mono" fontWeight="semibold" color={theme.text.primary}>
              {tool.name}
            </Text>
            {tool.description ? (
              <Text fontSize="sm" color={theme.text.muted} lineHeight="1.6">
                {tool.description}
              </Text>
            ) : null}
          </VStack>
          <OutlinedActionButton onClick={() => setExpanded((value) => !value)} whiteSpace="nowrap">
            {expanded ? "Collapse" : "Expand"}
          </OutlinedActionButton>
        </HStack>

        {expanded ? (
          <VStack align="stretch" gap={4}>
            <VStack align="stretch" gap={2}>
              <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
                Example request
              </Text>
              <Box
                as="pre"
                p={3}
                borderRadius="lg"
                bg={theme.surface.subtle}
                border="1px solid"
                borderColor={theme.border.primary}
                fontFamily="mono"
                fontSize="xs"
                whiteSpace="pre-wrap"
                overflowX="auto"
                color={theme.text.primary}
              >
                {formatExample(tool.inputExample)}
              </Box>
            </VStack>

            <VStack align="stretch" gap={2}>
              <Text fontSize="sm" fontWeight="semibold" color={theme.text.primary}>
                Example response
              </Text>
              <Box
                as="pre"
                p={3}
                borderRadius="lg"
                bg={theme.surface.subtle}
                border="1px solid"
                borderColor={theme.border.primary}
                fontFamily="mono"
                fontSize="xs"
                whiteSpace="pre-wrap"
                overflowX="auto"
                color={theme.text.primary}
              >
                {formatExample(tool.outputExample)}
              </Box>
            </VStack>
          </VStack>
        ) : null}
      </VStack>
    </Box>
  );
}

export function ClipperHomeMcpView() {
  const { theme, mode } = useTheme();
  const panelBg = mode === "dark" ? theme.background.card : "gray.50";
  const [catalog, setCatalog] = useState<McpToolsCatalog | null>(null);
  type HttpConnection = { url: string; token: string };
  const [http, setHttp] = useState<HttpConnection | null>(null);
  const [httpBusy, setHttpBusy] = useState(false);
  const [httpError, setHttpError] = useState("");
  useEffect(() => {
    void invoke<HttpConnection|null>("get_mcp_http_connection").then(setHttp).catch(error=>setHttpError(String(error)));
  }, []);
  async function toggleHttp(enabled: boolean) {
    setHttpBusy(true); setHttpError("");
    try { setHttp(await invoke<HttpConnection|null>("set_mcp_http_enabled", { enabled })); }
    catch(error) { setHttpError(String(error)); }
    finally {setHttpBusy(false);}
  }
  const [stdioPath, setStdioPath] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [catalogResult, path] = await Promise.allSettled([
          fetchOpenClipperMcpToolsCatalog(),
          getOpenClipperMcpPath(),
        ]);
        if (cancelled) return;
        if (catalogResult.status === "rejected") throw catalogResult.reason;
        setCatalog(catalogResult.value);
        setStdioPath(path.status === "fulfilled" ? path.value : "");
      } catch (loadError) {
        if (cancelled) return;
        setError(loadError instanceof Error ? loadError.message : "Failed to load MCP catalog");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const configSnippet = buildMcpConfigSnippet({ stdioPath: stdioPath || undefined });

  const handleCopy = useCallback(async (value: string, label: string) => {
    try {
      await copyToClipboard(value, `${label} copied`);
    } catch {
      appToast.error("Error", `Could not copy ${label.toLowerCase()}.`);
    }
  }, []);

  if (loading) {
    return (
      <CenteredLoader>
        <AppLoader />
      </CenteredLoader>
    );
  }

  if (error || !catalog) {
    return (
      <VStack align="stretch" gap={6}>
        <VStack align="start" gap={2} maxW="720px">
          <SecondaryMainTitle
            fontSize={{ base: "2xl", md: "3xl" }}
            fontWeight="semibold"
            letterSpacing="-0.03em"
          >
            MCP
          </SecondaryMainTitle>
        </VStack>
        <Text color={theme.text.muted}>{error ?? "MCP catalog unavailable."}</Text>
      </VStack>
    );
  }

  return (
    <VStack align="stretch" gap={10}>
      <VStack align="start" gap={2} maxW="720px">
        <SecondaryMainTitle
          fontSize={{ base: "2xl", md: "3xl" }}
          fontWeight="semibold"
          letterSpacing="-0.03em"
        >
          MCP
        </SecondaryMainTitle>
      </VStack>

      <Box bg={panelBg} borderRadius="2xl" p={{ base: 4, md: 5 }}>
        <VStack align="stretch" gap={4}>
          <Text fontWeight="semibold" color={theme.text.primary}>
            Connection
          </Text>
          <Text fontSize="sm">Stdio is available without a listening socket. The optional HTTP transport is disabled at every launch and only binds loopback. Both transports share the explicit per-project MCP grant. External clients may send approved project data to remote services independently of this app.</Text>
          <Box p={3} borderWidth="1px" borderRadius="md">
            <label><input type="checkbox" checked={http!==null} disabled={httpBusy} onChange={e=>void toggleHttp(e.target.checked)} /> Enable authenticated loopback HTTP MCP for this session</label>
            <Text fontSize="xs">A random session bearer token is required on every request. Browser origins and all Studio/media-serving routes are rejected. Stop the listener to revoke its token. Clients must support custom Authorization headers.</Text>
            {http && <VStack align="stretch" gap={2} mt={2}>
              <Text fontFamily="mono" fontSize="sm" wordBreak="break-all">{http.url}</Text>
              <OutlinedActionButton onClick={()=>void copyToClipboard(JSON.stringify({mcpServers:{"open-clipper":{url:http.url,headers:{Authorization:"Bearer "+http.token}}}},null,2),"HTTP configuration copied (contains a secret)")}>Copy authenticated HTTP config</OutlinedActionButton>
            </VStack>}
            {httpError && <Text role="alert" fontSize="xs">{httpError}</Text>}
          </Box>
          <VStack align="stretch" gap={2}>
            <HStack justify="space-between" align="start" gap={3}>
              <VStack align="start" gap={0.5} minW={0}>
                <Text fontSize="sm" color={theme.text.muted}>
                  Stdio binary
                </Text>
                <Text fontFamily="mono" fontSize="sm" color={theme.text.primary} wordBreak="break-all">
                  {stdioPath || "Unavailable"}
                </Text>
              </VStack>
              {stdioPath ? (
                <OutlinedActionButton
                  startIcon={<Copy size={14} />}
                  onClick={() => void handleCopy(stdioPath, "stdio path")}
                  whiteSpace="nowrap"
                >
                  Copy
                </OutlinedActionButton>
              ) : null}
            </HStack>
          </VStack>
          <VStack align="stretch" gap={2}>
            <HStack justify="space-between" align="center" gap={3}>
              <Text fontSize="sm" color={theme.text.muted}>
                Cursor config snippet
              </Text>
              <OutlinedActionButton
                startIcon={<Copy size={14} />}
                onClick={() => void handleCopy(configSnippet, "config snippet")}
                whiteSpace="nowrap"
              >
                Copy
              </OutlinedActionButton>
            </HStack>
            <Box
              as="pre"
              p={3}
              borderRadius="lg"
              bg={theme.surface.subtle}
              border="1px solid"
              borderColor={theme.border.primary}
              fontFamily="mono"
              fontSize="xs"
              whiteSpace="pre-wrap"
              overflowX="auto"
              color={theme.text.primary}
            >
              {configSnippet}
            </Box>
          </VStack>
        </VStack>
      </Box>

      <VStack align="stretch" gap={10}>
        {catalog.sections.map((section, sectionIndex) => (
          <McpToolSectionBlock
            key={section.id}
            section={section}
            defaultExpandedToolIndex={sectionIndex === 0 ? 0 : null}
          />
        ))}
      </VStack>
    </VStack>
  );
}

function CenteredLoader({ children }: { children: ReactNode }) {
  return (
    <Box py={16} display="flex" justifyContent="center">
      {children}
    </Box>
  );
}

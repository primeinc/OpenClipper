import React from "react";
import { Box, Button, HStack, Text, VStack } from "@chakra-ui/react";
import { clearLocalDiagnostics, getLocalDiagnosticReport, isLocalDiagnosticsEnabled, setLocalDiagnosticsEnabled } from "../../../../shared/utils/local-diagnostics.util";

export function LocalDiagnosticsSection() {
  const [enabled, setEnabled] = React.useState(isLocalDiagnosticsEnabled);
  const [pending, setPending] = React.useState(false);
  const [report, setReport] = React.useState("");
  const [notice, setNotice] = React.useState("");
  async function toggle(next: boolean) {
    setPending(true);
    setNotice("");
    try { await setLocalDiagnosticsEnabled(next); if (!next) setReport(""); }
    catch { setNotice("Could not change native logging. Restart the application to ensure all diagnostics are off."); }
    finally { setEnabled(isLocalDiagnosticsEnabled()); setPending(false); }
  }
  return (
    <Box borderWidth="1px" p={4} borderRadius="md">
      <VStack align="stretch" gap={3}>
        <Text fontSize="xl" fontWeight="semibold">Privacy · Local diagnostics</Text>
        <Text fontSize="sm">Off at every application launch. Enabling collects a bounded in-memory error report and allows local console and native stderr logging. Logs can include local paths or media details. No automatic uploads or session recording. Only share information you have reviewed.</Text>
        <label><input type="checkbox" checked={enabled} disabled={pending} onChange={e => void toggle(e.target.checked)} /> Enable local diagnostics for this session</label>
        <HStack flexWrap="wrap">
          <Button size="sm" disabled={!enabled} onClick={() => setReport(getLocalDiagnosticReport())}>View diagnostic report</Button>
          <Button size="sm" disabled={!enabled} onClick={() => { clearLocalDiagnostics(); setReport(""); }}>Clear report</Button>
          <Button size="sm" disabled={!report || !enabled} onClick={() => void navigator.clipboard.writeText(report).then(() => setNotice("Report copied locally.")).catch(() => setNotice("Select and copy the displayed report."))}>Copy reviewed report</Button>
        </HStack>
        {report && enabled && <textarea readOnly aria-label="Local diagnostic report" rows={10} style={{ width: "100%", fontFamily: "monospace" }} value={report} />}
        {notice && <Text role="status" fontSize="sm">{notice}</Text>}
      </VStack>
    </Box>
  );
}

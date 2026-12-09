import React from "react";
import { Box, Button, HStack, Text, VStack } from "@chakra-ui/react";
import { clearLocalDiagnostics, getLocalDiagnosticReport, isLocalDiagnosticsEnabled, setLocalDiagnosticsEnabled, isReplayCaptureEnabled, setReplayCaptureEnabled } from "../../../../shared/utils/local-diagnostics.util";

export function LocalDiagnosticsSection() {
  const [enabled, setEnabled] = React.useState(isLocalDiagnosticsEnabled);
  const [pending, setPending] = React.useState(false);
  const [replay, setReplay] = React.useState(isReplayCaptureEnabled);
  async function toggleReplay(next: boolean) {
    setPending(true); setNotice("");
    try { await setReplayCaptureEnabled(next); }
    catch (error) { setNotice(String(error)); }
    finally { setReplay(isReplayCaptureEnabled()); setPending(false); }
  }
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
        <Text fontSize="sm" fontWeight="semibold">Windows WebView2 runtime privacy</Text>
        <Text fontSize="xs">On Windows, Open Clipper runs in the WebView2 runtime with its default crash reporting: if a WebView2 process crashes, Windows may send the crash dump to Microsoft as your Windows diagnostic data setting allows. Open Clipper itself does not upload crash dumps. Browser form autofill is disabled. Microsoft Defender SmartScreen is retained as a security feature and may send user information to Microsoft, as described in the Microsoft Privacy Statement. Required runtime diagnostic traffic and optional Windows diagnostics remain outside these controls. Manage optional diagnostics in Windows Settings &gt; Privacy &amp; security &gt; Diagnostics &amp; feedback. A packaged test observed a blocked Microsoft configuration connection with all app permissions off. This is not a network-silent sandbox.</Text>
        <label><input type="checkbox" checked={enabled} disabled={pending} onChange={e => void toggle(e.target.checked)} /> Enable local diagnostics for this session</label>
        <label><input type="checkbox" checked={replay} disabled={pending} onChange={e => void toggleReplay(e.target.checked)} /> Capture AutoFlip replay inputs for this session</label>
        <Text fontSize="xs">Off at every launch. Saves face/subject samples, framing and speaker evidence in the project's data folder for offline replay. This is separate from error reports; disabling stops new captures but does not delete existing files. Delete the captured file or project to remove it.</Text>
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

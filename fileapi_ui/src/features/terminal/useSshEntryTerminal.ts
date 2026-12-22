import { useAppTranslation } from "../../i18n/useAppTranslation";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatUiError, UiMessageError } from "../../i18n/errors";
import type { Terminal } from "@xterm/xterm";
import type { SshProfile } from "../ssh/ssh-contracts";
import { useSshEventBridge, type SshBridgeTab, type SshEventPayload } from "./useSshEventBridge";
import { useTerminalLifecycle } from "./useTerminalLifecycle";
import type { RecordingIndicator, RecordingStats } from "./terminal-contracts";
import {
  RecordingPlainTranscript,
  SSH_SESSION_BOUNDARY_GUARD,
  VT_SESSION_BOUNDARY_GUARD,
  appendSshTabOutput,
  makeSshTabId,
  resetTerminalConnection,
  stripAnsi,
} from "./terminal-utils";

/** What the owner of an SSH entry terminal (main window / taskbar) needs to know. */
export type SshEntryTerminalState = {
  connected: boolean;
  connecting: boolean;
  /** true while a recording runs or has output that was never saved. */
  recordingUnsaved: boolean;
  recordingIndicator: RecordingIndicator;
};

export type SshEntryOperationLog = (
  operation: string,
  status: string,
  sourceLabel: string,
  destinationLabel: string,
  detail: string,
  level?: "INFO" | "ERROR",
) => void;

export type SshEntryTerminalOptions = {
  /** The saved SSH entry. Re-read on every Connect, so edits to the entry apply to a reconnect. */
  profile: SshProfile | null;
  title: string;
  /** Origin reported to `ssh_resize` ("SSH popup" / "SSH pane"). */
  source: string;
  /** Connect once on mount. */
  autoConnect: boolean;
  bracketedPasteControlEnabled?: boolean;
  onStateChange?: (state: SshEntryTerminalState) => void;
  onOperationLog?: SshEntryOperationLog;
};

type SaveLogPaths = { raw: string; plain: string; metadata: string };

type HostKeyChange = { host: string; port: number; oldFingerprints: string[]; newFingerprint: string };

function readHostKeyChange(detail: string): HostKeyChange | null {
  const prefix = "SSH_HOST_KEY_CHANGED:";
  if (!detail.startsWith(prefix)) return null;
  try {
    const value = JSON.parse(detail.slice(prefix.length));
    if (typeof value.host === "string" && Number.isInteger(value.port)
      && Array.isArray(value.oldFingerprints) && value.oldFingerprints.length
      && value.oldFingerprints.every((key: unknown) => typeof key === "string" && key.startsWith("SHA256:"))
      && typeof value.newFingerprint === "string" && value.newFingerprint.startsWith("SHA256:")) return value;
  } catch {
    // Treat a malformed notification as an ordinary connection failure.
  }
  return null;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Clear leases left by a renderer reload before any new SSH terminal registers.
// The result is memoized per WebView JS context, so multiple terminals opened
// in the same window share one clear and cannot erase each other's new leases.
let keepAliveWindowInitialization: Promise<{ error: unknown } | null> | null = null;
const initializeKeepAliveWindow = () => {
  if (!keepAliveWindowInitialization) {
    const attempt = Promise.resolve()
      .then(() => invoke<void>("ssh_terminal_keepalive_clear_window"))
      .then(
        () => null,
        (error) => ({ error }),
      );
    keepAliveWindowInitialization = attempt.then((result) => {
      // Registration waits on this promise, so a failed clear means this
      // renderer has not added leases that a later retry could remove.
      if (result) keepAliveWindowInitialization = null;
      return result;
    });
  }
  return keepAliveWindowInitialization;
};
// Clear on startup even if the user never opens another terminal.
void initializeKeepAliveWindow();

/**
 * One SSH entry = one terminal: connection, xterm, recording and Save Log.
 * Used by both the native "Open a new Window" window and the in-app SSH pane,
 * so the two behave identically. The window stays usable after the session
 * ends: `connect()` starts a fresh session in the same xterm.
 */
export function useSshEntryTerminal({
  profile, title, source, autoConnect, bracketedPasteControlEnabled = true, onStateChange, onOperationLog,
}: SshEntryTerminalOptions) {
  const { t } = useAppTranslation();
  const translationRef = useRef(t);
  translationRef.current = t;
  const [tabId] = useState(() => `ssh-${makeSshTabId()}`);
  const [notice, setNotice] = useState("");
  const [keepAliveNotice, setKeepAliveNotice] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordingRawBytes, setRecordingRawBytes] = useState(0);
  const [recordingPlainBytes, setRecordingPlainBytes] = useState(0);
  const [savedLogPaths, setSavedLogPaths] = useState<string[]>([]);
  const [saveLogNameOpen, setSaveLogNameOpen] = useState(false);
  const [saveLogName, setSaveLogName] = useState("");
  const [saveLogDestination, setSaveLogDestination] = useState("");
  const [savingLog, setSavingLog] = useState(false);
  const [startingRecording, setStartingRecording] = useState(false);
  const [hostKeyChangeWarning, setHostKeyChangeWarning] = useState<HostKeyChange | null>(null);

  const profileRef = useRef(profile);
  profileRef.current = profile;
  const connectedProfileRef = useRef<SshProfile | null>(null);
  const titleRef = useRef(title);
  titleRef.current = title;
  const logRef = useRef(onOperationLog);
  logRef.current = onOperationLog;

  const tabsRef = useRef<SshBridgeTab[]>([{ id: tabId, sessionId: "" }]);
  const hostRefsRef = useRef(new Map<string, HTMLDivElement>());
  const pendingRequestsRef = useRef<Record<string, string>>({});
  const terminalsRef = useRef(new Map<string, Terminal>());
  const outputRef = useRef("");
  const sessionIdRef = useRef("");
  const attemptRef = useRef("");
  const connectingRef = useRef(false);
  const writeQueueRef = useRef(Promise.resolve());
  const recordingRef = useRef(false);
  const recordingStartedAtRef = useRef<number | null>(null);
  const recordingStatsRef = useRef({ rawBytes: 0, plainBytes: 0, saved: false });
  const recordingParserRef = useRef<RecordingPlainTranscript | null>(null);
  const recordingWriteQueueRef = useRef(Promise.resolve());
  const secretPromptRef = useRef(false);
  const lastSizeRef = useRef<{ sessionId: string; cols: number; rows: number } | null>(null);
  const disposeRef = useRef<Promise<void> | null>(null);

  if (host) hostRefsRef.current.set(tabId, host);
  else hostRefsRef.current.delete(tabId);

  const liveTerminal = () => terminalsRef.current.get(tabId);

  const updateRecordingStats = (stats: RecordingStats) => {
    setRecordingRawBytes(stats.rawBytes);
    setRecordingPlainBytes(stats.plainBytes);
    recordingStatsRef.current = { ...stats, saved: false };
  };

  // Stops a running recording but keeps what was recorded, so it can still be saved.
  const finishRecording = useCallback(async () => {
    await recordingWriteQueueRef.current.catch(() => undefined);
    if (!recordingRef.current) return;
    recordingRef.current = false;
    // The plain transcript buffers the current line until a newline arrives;
    // flush the partial line so a recording stopped mid-line (a prompt has no
    // trailing newline) does not lose it from the plain transcript.
    const parser = recordingParserRef.current;
    const pendingPlain = parser ? parser.pendingLine() : "";
    recordingParserRef.current = null;
    setRecording(false);
    if (pendingPlain) {
      recordingWriteQueueRef.current = recordingWriteQueueRef.current
        .catch(() => undefined)
        .then(() => invoke<RecordingStats>("append_ssh_recording", { tabId, rawChunk: "", plainChunk: pendingPlain }))
        .then(updateRecordingStats)
        .catch(() => undefined);
      await recordingWriteQueueRef.current;
    }
    await invoke("stop_ssh_recording", { tabId }).catch(() => undefined);
  }, [tabId]);

  // Drops the recording completely (the window is closing).
  const discardRecording = useCallback(async () => {
    await finishRecording();
    await invoke("discard_ssh_recording", { tabId }).catch(() => undefined);
    recordingParserRef.current = null;
    recordingStartedAtRef.current = null;
    secretPromptRef.current = false;
    recordingStatsRef.current = { rawBytes: 0, plainBytes: 0, saved: false };
    setRecordingRawBytes(0);
    setRecordingPlainBytes(0);
    setSavedLogPaths([]);
  }, [finishRecording, tabId]);

  const hasUnsavedRecording = useCallback(
    () => recordingRef.current || ((recordingStatsRef.current.rawBytes > 0 || recordingStatsRef.current.plainBytes > 0) && !recordingStatsRef.current.saved),
    [],
  );

  // The session is over (remote exit, user Disconnect). Idempotent: the exit
  // event and the Disconnect command may both report the same end.
  const endSession = (endedSessionId: string, message: string) => {
    if (!endedSessionId || sessionIdRef.current !== endedSessionId) return;
    sessionIdRef.current = "";
    tabsRef.current[0].sessionId = "";
    connectedProfileRef.current = null;
    lastSizeRef.current = null;
    secretPromptRef.current = false;
    outputRef.current = appendSshTabOutput(outputRef.current, `${SSH_SESSION_BOUNDARY_GUARD}\n${message}\n`);
    const terminal = liveTerminal();
    resetTerminalConnection(terminal);
    terminal?.write(`\n${message}\n`);
    void finishRecording();
    setSessionId("");
    setConnecting(false);
    setNotice(message);
  };

  const reportSize = (cols: number, rows: number) => {
    const id = sessionIdRef.current;
    if (!id) return;
    const last = lastSizeRef.current;
    if (last && last.sessionId === id && last.cols === cols && last.rows === rows) return;
    lastSizeRef.current = { sessionId: id, cols, rows };
    void invoke("ssh_resize", { sessionId: id, entryName: profileRef.current?.name || titleRef.current, source, cols, rows }).catch((error) => {
      console.warn("SSH terminal resize failed.", errorText(error));
    });
  };

  useSshEventBridge({
    tabsRef,
    pendingRequestsRef,
    onOutput: (_resolvedTabId, payload: SshEventPayload) => {
      const belongsToSession = Boolean(sessionIdRef.current) && payload.sessionId === sessionIdRef.current;
      const belongsToAttempt = Boolean(attemptRef.current) && payload.requestId === attemptRef.current;
      // Late output of an older session or a cancelled attempt must not reach this terminal.
      if (!belongsToSession && !belongsToAttempt) return;
      outputRef.current = appendSshTabOutput(outputRef.current, payload.data);
      liveTerminal()?.write(payload.data);
      const promptText = stripAnsi(outputRef.current.slice(-240)).replace(/\r/g, "").trimEnd();
      secretPromptRef.current = /(password|passphrase|verification code|token)[^\n:]*[:?]\s*$/i.test(promptText);
      if (recordingRef.current) {
        const parser = recordingParserRef.current;
        const plainChunk = parser ? parser.consume(payload.data) : stripAnsi(payload.data);
        recordingWriteQueueRef.current = recordingWriteQueueRef.current
          .catch(() => undefined)
          .then(() => invoke<RecordingStats>("append_ssh_recording", { tabId, rawChunk: payload.data, plainChunk }))
          .then(updateRecordingStats)
          .catch(() => undefined);
      }
    },
    onExit: (_resolvedTabId, payload: SshEventPayload) => {
      endSession(payload.sessionId, payload.data || "SSH session ended.");
    },
  });

  // Every SSH terminal instance owns one native keep-alive lease. This hook is
  // shared by SSH panes and popup windows; local CMD / Windows Terminal launch
  // through a separate command and never acquires a lease. Releasing twice is
  // intentionally safe: the second release closes the race where unmount
  // happens before the register command has completed.
  useEffect(() => {
    if (!profile?.id) {
      setKeepAliveNotice("");
      return undefined;
    }
    const keepAliveLeaseId = `${tabId}-keepalive-${makeSshTabId()}`;
    let disposed = false;
    const unregister = () => {
      void invoke("ssh_terminal_keepalive_unregister", { leaseId: keepAliveLeaseId }).catch(() => undefined);
    };

    void initializeKeepAliveWindow()
      .then((initializationFailure) => {
        if (disposed) return;
        if (initializationFailure) throw initializationFailure.error;
        return invoke("ssh_terminal_keepalive_register", { leaseId: keepAliveLeaseId });
      })
      .then(() => {
        if (disposed) unregister();
        else setKeepAliveNotice("");
      })
      .catch((error) => {
        if (disposed) return;
        const detail = errorText(error);
        console.warn("Unable to register SSH mouse keep-alive.", detail);
        const showFailureIfInactive = () => {
          if (disposed) return;
          setKeepAliveNotice(translationRef.current("Mouse keep-alive unavailable: {{error}}", { error: formatUiError(error, translationRef.current) }));
        };
        void invoke<boolean>("ssh_terminal_keepalive_is_active")
          .then((active) => {
            if (disposed) return;
            if (active) setKeepAliveNotice("");
            else showFailureIfInactive();
          })
          .catch((statusError) => {
            if (disposed) return;
            console.warn("Unable to inspect SSH mouse keep-alive state.", errorText(statusError));
            showFailureIfInactive();
          });
      });

    return () => {
      disposed = true;
      unregister();
    };
  }, [tabId, profile?.id]);

  useTerminalLifecycle({
    // The xterm lives as long as its host: it survives Disconnect and keeps the
    // old output on screen, so a reconnect continues in the same terminal.
    enabled: Boolean(host),
    tabIds: [tabId],
    activeTabId: tabId,
    hostRefsRef,
    terminalsRef,
    boundaryGuard: VT_SESSION_BOUNDARY_GUARD,
    bracketedPasteControlEnabled,
    getPasteSessionId: () => sessionIdRef.current,
    uploadClipboardImage: (pngBytes) => {
      const currentProfile = connectedProfileRef.current;
      if (!currentProfile) return Promise.reject(new UiMessageError("SSH profile is no longer available."));
      return invoke<string>("ssh_upload_clipboard_image", { profile: currentProfile, pngBytes: Array.from(pngBytes) });
    },
    getInitialOutput: () => outputRef.current,
    onData: (_tabId, data) => {
      const currentSessionId = sessionIdRef.current;
      if (!currentSessionId) return;
      writeQueueRef.current = writeQueueRef.current
        .catch(() => undefined)
        .then(() => invoke<void>("ssh_write", { sessionId: currentSessionId, data }))
        .catch((error) => { setNotice(translationRef.current("Terminal input failed: {{error}}", { error: formatUiError(error, translationRef.current) })); });
    },
    onResize: (_tabId, cols, rows) => reportSize(cols, rows),
    onNotice: setNotice,
  });

  // xterm is measured before the session id exists, so that first size is skipped
  // by reportSize. Once the session is up, hand the known size to the remote PTY.
  useEffect(() => {
    if (!sessionId) return;
    const terminal = terminalsRef.current.get(tabId);
    if (terminal) reportSize(terminal.cols, terminal.rows);
  }, [sessionId]);

  const connect = (approval?: HostKeyChange) => {
    const target = profileRef.current;
    if (!target) {
      setNotice(translationRef.current("Invalid SSH entry parameters."));
      return;
    }
    if (sessionIdRef.current || connectingRef.current) return;
    setHostKeyChangeWarning(null);
    const attemptId = `${tabId}-${Date.now()}`;
    attemptRef.current = attemptId;
    connectingRef.current = true;
    pendingRequestsRef.current[attemptId] = tabId;
    setConnecting(true);
    setNotice("");
    const banner = `Connecting to ${target.username}@${target.host}:${target.port}...\n`;
    outputRef.current = appendSshTabOutput(outputRef.current, `${SSH_SESSION_BOUNDARY_GUARD}${banner}`);
    const terminal = liveTerminal();
    resetTerminalConnection(terminal);
    terminal?.write(banner);
    void invoke<string>("ssh_connect", {
      hostKeyApproval: approval ?? null,
      profile: {
        id: target.id,
        name: target.name,
        host: target.host,
        port: target.port,
        username: target.username,
        privateKeyPath: target.privateKeyPath || null,
      },
      requestId: attemptId,
    }).then((id) => {
      if (attemptRef.current !== attemptId) {
        // Cancelled, superseded or closed while in flight: the backend session came
        // up anyway, so it has to be closed or it would stay open unseen.
        void invoke("ssh_disconnect", { sessionId: id }).catch(() => undefined);
        delete pendingRequestsRef.current[attemptId];
        return;
      }
      // pendingRequestsRef[attemptId] is kept on purpose: the first burst of output
      // can reach the event bridge before this promise resolves (see dispose()).
      sessionIdRef.current = id;
      connectedProfileRef.current = target;
      tabsRef.current[0].sessionId = id;
      connectingRef.current = false;
      setSessionId(id);
      setConnecting(false);
      setNotice("");
    }).catch((error) => {
      if (attemptRef.current !== attemptId) return;
      const change = readHostKeyChange(errorText(error));
      const detail = change ? translationRef.current("SSH host key changed") : errorText(error);
      connectingRef.current = false;
      outputRef.current = appendSshTabOutput(outputRef.current, `${SSH_SESSION_BOUNDARY_GUARD}${detail}\n`);
      const current = liveTerminal();
      resetTerminalConnection(current);
      current?.write(`${detail}\n`);
      delete pendingRequestsRef.current[attemptId];
      setConnecting(false);
      
      if (change) {
        setNotice(detail);
        setHostKeyChangeWarning(change);
      } else {
        setNotice(translationRef.current("SSH connection failed: {{error}}", { error: formatUiError(error, translationRef.current) }));
      }
    });
  };

  const cancelConnect = () => {
    if (!connectingRef.current) return;
    attemptRef.current = "";
    connectingRef.current = false;
    const message = "Connection attempt cancelled.";
    outputRef.current = appendSshTabOutput(outputRef.current, `${SSH_SESSION_BOUNDARY_GUARD}${message}\n`);
    const terminal = liveTerminal();
    resetTerminalConnection(terminal);
    terminal?.write(`${message}\n`);
    setConnecting(false);
    setNotice(message);
  };

  const disconnect = async () => {
    const id = sessionIdRef.current;
    if (!id) return;
    // Invalidate clipboard reads that were started for this session before the command goes out.
    resetTerminalConnection(liveTerminal());
    try {
      await invoke("ssh_disconnect", { sessionId: id });
    } catch (error) {
      // The session is not known to be closed, so the terminal keeps claiming it is live.
      setNotice(translationRef.current("SSH disconnect failed: {{error}}", { error: formatUiError(error, translationRef.current) }));
      return;
    }
    endSession(id, "Disconnected.");
  };

  // Closes everything this terminal owns. Used when its window closes or unmounts.
  const dispose = useCallback((): Promise<void> => {
    if (disposeRef.current) return disposeRef.current;
    attemptRef.current = "";
    connectingRef.current = false;
    const id = sessionIdRef.current;
    sessionIdRef.current = "";
    connectedProfileRef.current = null;
    tabsRef.current[0].sessionId = "";
    const closing = (async () => {
      await discardRecording();
      if (id) await invoke("ssh_disconnect", { sessionId: id }).catch((error) => console.warn("SSH disconnect failed.", errorText(error)));
      // Sweep the request ids kept for the output race above.
      for (const [requestId, mappedTabId] of Object.entries(pendingRequestsRef.current)) {
        if (mappedTabId === tabId) delete pendingRequestsRef.current[requestId];
      }
    })().finally(() => { disposeRef.current = null; });
    disposeRef.current = closing;
    return closing;
  }, [discardRecording, tabId]);

  useEffect(() => {
    if (autoConnect) connect();
    return () => { void dispose(); };
  }, [tabId]);

  const startRecording = async () => {
    if (!sessionIdRef.current || recordingRef.current || startingRecording) return;
    const parser = new RecordingPlainTranscript();
    const plainSeed = parser.consume(outputRef.current);
    const startedAt = Date.now();
    const recordingSessionId = sessionIdRef.current;
    setStartingRecording(true);
    try {
      const stats = await invoke<RecordingStats>("start_ssh_recording", { tabId, rawSeed: outputRef.current, plainSeed });
      recordingParserRef.current = parser;
      recordingRef.current = true;
      recordingStartedAtRef.current = startedAt;
      recordingStatsRef.current = { ...stats, saved: false };
      setRecordingRawBytes(stats.rawBytes);
      setRecordingPlainBytes(stats.plainBytes);
      setSavedLogPaths([]);
      setRecording(true);
      setNotice("");
      logRef.current?.("ssh_recording", "started", recordingSessionId || tabId, "LOCAL recording buffer", JSON.stringify({ operationId: tabId, recordingId: tabId, sessionId: recordingSessionId, startedAt: new Date(startedAt).toISOString(), seededRawBytes: stats.rawBytes }), "INFO");
    } catch (error) {
      setNotice(translationRef.current("Recording failed: {{error}}", { error: formatUiError(error, translationRef.current) }));
    } finally {
      setStartingRecording(false);
    }
  };

  const stopRecording = async () => {
    if (!recordingRef.current) return;
    const stoppedSessionId = sessionIdRef.current;
    await finishRecording();
    setNotice(translationRef.current("Recording stopped"));
    const stats = recordingStatsRef.current;
    const startedAt = recordingStartedAtRef.current;
    logRef.current?.("ssh_recording", "stopped", stoppedSessionId || tabId, "LOCAL recording buffer", JSON.stringify({ operationId: tabId, recordingId: tabId, sessionId: stoppedSessionId, startedAt: startedAt ? new Date(startedAt).toISOString() : null, endedAt: new Date().toISOString(), rawBytes: stats.rawBytes, durationMs: startedAt ? Date.now() - startedAt : undefined }), "INFO");
  };

  const hasRecordedOutput = recordingRawBytes > 0 || recordingPlainBytes > 0;
  const recordingIndicator: RecordingIndicator = recording
    ? "REC"
    : hasRecordedOutput && savedLogPaths.length === 0
      ? "LOG"
      : null;

  const openSaveLogDialog = async () => {
    if (recording || !hasRecordedOutput) return;
    try {
      const destination = await invoke<string | null>("pick_local_directory", { path: "" });
      if (destination === null) return;
      setSaveLogDestination(destination);
      setSaveLogName(profileRef.current?.name || titleRef.current);
      setSaveLogNameOpen(true);
    } catch (error) {
      setNotice(translationRef.current("Unable to choose log destination: {{error}}", { error: formatUiError(error, translationRef.current) }));
    }
  };

  const saveLog = async () => {
    const name = saveLogName.trim();
    if (!name || recording || !hasRecordedOutput) return;
    setSavingLog(true);
    const started = performance.now();
    const stats = recordingStatsRef.current;
    try {
      const paths = await invoke<SaveLogPaths>("save_ssh_logs", {
        tabId,
        profileName: name,
        host: profileRef.current?.host || "",
        destinationPath: saveLogDestination,
        startedAtIso: recordingStartedAtRef.current ? new Date(recordingStartedAtRef.current).toISOString() : null,
      });
      const packagePaths = [paths.raw, paths.plain, paths.metadata];
      setSavedLogPaths(packagePaths);
      recordingStatsRef.current = { ...recordingStatsRef.current, saved: true };
      setSaveLogNameOpen(false);
      setNotice(translationRef.current("Log saved"));
      logRef.current?.("ssh_recording", "saved", name, `LOCAL: ~/${saveLogDestination || ""}`, JSON.stringify({ operationId: tabId, recordingId: tabId, sessionId: sessionIdRef.current, packagePaths, durationMs: Math.round(performance.now() - started), rawBytes: stats.rawBytes }), "INFO");
    } catch (error) {
      setNotice(translationRef.current("Unable to save log: {{error}}", { error: formatUiError(error, translationRef.current) }));
      logRef.current?.("ssh_recording", "save_failed", name, `LOCAL: ~/${saveLogDestination || ""}`, JSON.stringify({ operationId: tabId, recordingId: tabId, durationMs: Math.round(performance.now() - started), failureType: "save", errorMessage: errorText(error) }), "ERROR");
    } finally {
      setSavingLog(false);
    }
  };

  const connected = Boolean(sessionId);
  const recordingUnsaved = recording || (hasRecordedOutput && savedLogPaths.length === 0);

  const stateRef = useRef(onStateChange);
  stateRef.current = onStateChange;
  useEffect(() => {
    stateRef.current?.({ connected, connecting, recordingUnsaved, recordingIndicator });
  }, [connected, connecting, recordingUnsaved, recordingIndicator]);

  const connectionStatus = connecting
    ? "Connecting…"
    : connected
      ? (recording ? "Recording" : notice || keepAliveNotice || "Connected")
      : notice || keepAliveNotice || "Disconnected";
  const status = keepAliveNotice && !connectionStatus.includes(keepAliveNotice)
    ? `${connectionStatus} · ${keepAliveNotice}`
    : connectionStatus;

  return {
    status,
    connected,
    connecting,
    recording,
    recordingUnsaved,
    recordingIndicator,
    hasRecordedOutput,
    startingRecording,
    savingLog,
    savedLogPaths,
    hostKeyChangeWarning,
    setHostKeyChangeWarning,
    saveLogDialog: {
      open: saveLogNameOpen,
      name: saveLogName,
      destination: saveLogDestination,
      setName: setSaveLogName,
      close: () => setSaveLogNameOpen(false),
    },
    setHost,
    focus: () => liveTerminal()?.focus(),
    connect: () => connect(),
    reconnect: () => {
      if (hostKeyChangeWarning) connect(hostKeyChangeWarning);
    },
    disconnect,
    cancelConnect,
    startRecording,
    stopRecording,
    openSaveLogDialog,
    saveLog,
    dispose,
    hasUnsavedRecording,
  };
}

export type SshEntryTerminalController = ReturnType<typeof useSshEntryTerminal>;

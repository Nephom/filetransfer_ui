import { formatQuantity, useAppTranslation } from "./i18n/useAppTranslation";
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { I18nextProvider } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  initialQueueProgress,
} from "./queue/progress";
import { selectActiveQueueItems, selectQueueHistory } from "./queue/selectors";
import { clampRefreshDelayMs, decodeJwtExpiryMs, tokenRefreshLeadMs } from "./features/auth/auth-contracts";
import type { RemoteLocation } from "./features/remote-browser/remote-browser-contracts";
import { locationHeaders, remoteParent, groupRemoteDeletes, remoteMutationResults, remoteMutationError } from "./features/remote-browser/remote-browser-contracts";
import { useRemoteApiActions } from "./features/remote-browser/useRemoteApiActions";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, CloseIcon, CollapseIcon, ExpandIcon, SortAscIcon, SortDescIcon, WarningIcon } from "./ui/icons";
import { Dropdown } from "./ui/Dropdown";
import { PersistentScrollbar } from "./ui/PersistentScrollbar";
import { CommandBarOverflowMenu } from "./ui/CommandBarOverflowMenu";
import {
  compareFileNames, isValidMoveTarget, normalizeColumnWidths, readPersistedColumnWidths, sortFileItems, updateTreeNode,
  type ColumnKey, type FolderNode, type LocalDirectory, type SortDirection, type SortKey, type UndoEntry,
} from "./features/sftp/file-list-utils";
import "./ui/overflow-menu.css";
// `@xterm/xterm`/`@xterm/addon-fit` (and their CSS) are dynamically
// imported inside the terminal-setup effect below instead of eagerly here:
// they're only ever needed once the user actually opens the SSH terminal
// panel, and eagerly bundling a terminal emulator into the app's critical
// startup path measurably delays first paint for no benefit to everyone who
// never opens a terminal in a given session. Only the *type* is imported
// here, which TypeScript/esbuild erases entirely at build time (no runtime
// cost, so it doesn't defeat the point of the dynamic import below).
import type { Terminal } from "@xterm/xterm";
// Single ordered global-style entry point (T-018): tokens/base CSS first,
// feature-component CSS in the middle, the styles/theme/ override modules
// always last. See styles/index.css and styles/theme/README.md for the
// full contract and why the previous 18 separate imports here were
// consolidated, and how the override layer is split into modules (T-202).
import "./styles/index.css";
import type { OperationLogRecord } from "./log-view";
import type { RestApiSecret } from "./rest-api";
import type { FileBrowserProps, ProxmoxVncEntry, ProxmoxVncSecret, ProxmoxVmSummary } from "./proxmox-vnc";
import { PaneResizeHandle } from "./resizable-pane";
import { ContextPicker, type ContextPickerGroup } from "./context-picker";
import { FloatingWindow } from "./ui/FloatingWindow";
import { AppShell } from "./app/AppShell";
import { PaneBody, PaneDesktop } from "./pane/PaneDesktop";
import { PaneTopRight } from "./pane/PaneTopRight";
import { type PaneLocationChoice, type PaneTerminalWorkspace, type PaneVncWorkspace } from "./pane/PaneDock";
import { sftpWindowId, sshPaneEntryIdOf, sshPaneInstanceOf, vncFilesWindowId, vncPickerWindowId, vncScreenSessionIdOf, vncScreenWindowId, type PaneWindowId } from "./pane/pane-window-model";
import type { SftpDndBridge, SftpTransferBridge } from "./features/sftp/SftpWindow";
import { trackSshPopup, subscribeSshPopups, getSshPopupSnapshot } from "./pane/ssh-popup-registry";
import { isSshEntryConnected } from "./pane/sftp-availability";
import { SSH_POPUP_PREFIX } from "./pane/ssh-popup-contracts";
import { useCommandbarOverflow } from "./pane/useCommandbarOverflow";
import type { SshEntryTerminalState } from "./features/terminal/useSshEntryTerminal";
import type { SshProfile } from "./features/ssh/ssh-contracts";
import type { LocalTerminalKind } from "./features/terminal/terminal-contracts";import { formatSize } from "./format-utils";
import { useDesktopSettings } from "./features/settings/useDesktopSettings";
import { defaultDesktopSettings, desktopSettingsKey, normalizeDesktopSettings, type DesktopSettings, type OperationStorageInfo } from "./features/settings/settings-contracts";
import { useSessionsState } from "./features/sessions/useSessionsState";
import { useSessionsActions } from "./features/sessions/useSessionsActions";
import { type ManagedSession } from "./features/sessions/sessions-contracts";
import { useShareLinksState } from "./features/share-links/useShareLinksState";
import { useShareLinksActions } from "./features/share-links/useShareLinksActions";
import type { FileItem } from "./file-item-contracts";
import { downloadPath, localBreadcrumbSegments, localParentPath as getLocalParentPath, showLocalUp as canNavigateLocalUp } from "./path-utils";
import { useTransferQueueState } from "./features/queue/useTransferQueueState";
import { useTransferQueueActions } from "./features/queue/useTransferQueueActions";
import type { TransferQueueItem } from "./features/queue/queue-contracts";
import type { BrowserDownloadForRemote } from "./features/browser/browser-contracts";
import i18n, { changeAppLocale, getAppLocale, initialLocaleReady, toIntlLocale } from "./i18n/i18n";
import { formatUiError, UiMessageError } from "./i18n/errors";

const RestApiWorkspace = lazy(() => import("./rest-api").then(({ RestApiWorkspace: component }) => ({ default: component })));
const SftpWindow = lazy(() => import("./features/sftp/SftpWindow").then(({ SftpWindow: component }) => ({ default: component })));
const VncVmPickerPane = lazy(() => import("./features/vnc/VncWorkspaceController").then(({ VncVmPickerPane: component }) => ({ default: component })));
const VncDirectSetupPane = lazy(() => import("./features/vnc/VncWorkspaceController").then(({ VncDirectSetupPane: component }) => ({ default: component })));
const ProxmoxVncScreenPane = lazy(() => import("./features/vnc/VncWorkspaceController").then(({ ProxmoxVncScreenPane: component }) => ({ default: component })));
const VncFileTransferPane = lazy(() => import("./features/vnc/VncFileTransferPane").then(({ VncFileTransferPane: component }) => ({ default: component })));
const QueueModal = lazy(() => import("./features/queue/QueueModal").then(({ QueueModal: component }) => ({ default: component })));
const ViewerModal = lazy(() => import("./features/viewer/ViewerModal").then(({ ViewerModal: component }) => ({ default: component })));
const HelpModal = lazy(() => import("./features/help/HelpModal").then(({ HelpModal: component }) => ({ default: component })));
const LogView = lazy(() => import("./log-view").then(({ LogView: component }) => ({ default: component })));
const SettingsModal = lazy(() => import("./features/settings/SettingsModal").then(({ SettingsModal: component }) => ({ default: component })));
const SessionsModal = lazy(() => import("./features/sessions/SessionsModal").then(({ SessionsModal: component }) => ({ default: component })));
const WorkspaceNameDialog = lazy(() => import("./features/sessions/WorkspaceNameDialog").then(({ WorkspaceNameDialog: component }) => ({ default: component })));
const SshEntryDialog = lazy(() => import("./features/sessions/SshEntryDialog").then(({ SshEntryDialog: component }) => ({ default: component })));
const RestEntryDialog = lazy(() => import("./features/sessions/RestEntryDialog").then(({ RestEntryDialog: component }) => ({ default: component })));
const VncEntryDialog = lazy(() => import("./features/sessions/VncEntryDialog").then(({ VncEntryDialog: component }) => ({ default: component })));
const SharePasswordDialog = lazy(() => import("./features/share-links/SharePasswordDialog").then(({ SharePasswordDialog: component }) => ({ default: component })));
const ShareLinksModal = lazy(() => import("./features/share-links/ShareLinksModal").then(({ ShareLinksModal: component }) => ({ default: component })));
const ArchiveFormatDialog = lazy(() => import("./features/queue/ArchiveFormatDialog").then(({ ArchiveFormatDialog: component }) => ({ default: component })));
const SshTerminalPopup = lazy(() => import("./features/terminal/SshTerminalPopup").then(({ SshTerminalPopup: component }) => ({ default: component })));
const SshEntryPane = lazy(() => import("./features/terminal/SshEntryPane").then(({ SshEntryPane: component }) => ({ default: component })));
const isSshTerminalPopup = () => new URLSearchParams(window.location.search).get("sshPopup") === "1";
const WELCOME_TUTORIAL_STORAGE_KEY = "fileapi-welcome-tutorial";

// `Location` here is the REMOTE (API Location) entry type main.tsx has
// used since before the Phase 5 refactor (GitHub issue #229) started;
// it's now an alias of the shared RemoteLocation type so the small piece
// of Phase 5 pulled out early for issue #233 (useRemoteApiActions) and
// the rest of main.tsx, which still owns the REMOTE file browser, agree
// on exactly one definition instead of two structurally-identical ones.
type Location = RemoteLocation;
type Session = {
  host: string;
  port: string;
  token: string;
  localOnly: boolean;
  nativeSessionId?: string;
  locationRevision?: string;
  username: string;
  userId: number | null;
  role: string;
  permissions: string[];
  locationId: string;
  ignoreTlsErrors: boolean;
  saveUserInformation: boolean;
};
type NativeApiResponse = { status: number; body: number[]; headers?: [string, string][] };
/** Immutable target snapshot for one independently owned VNC screen window. */
type VncScreenSession = {
  id: string;
  workspaceId: string;
  entry: ProxmoxVncEntry | null;
  proxmoxSessionId?: string;
  vms: ProxmoxVmSummary[];
  vm?: ProxmoxVmSummary;
  directHost?: string;
  directPort?: number;
};
type UploadSummary = { files: number; directories: number; totalSize: number; sources: { path: string; size: number; modified: number }[] };
type LocalDirectoryChildren = {
  path: string;
  directories: { name: string; path: string }[];
};

type ModalDragId =
  | "log-view"
  | "help"
  | "settings"
  | "sessions"
  | "workspace-name"
  | "ssh-entry"
  | "rest-entry"
  | "vnc-entry"
  | "share-links"
  | "queue"
  | "viewer";
type ModalOffset = { x: number; y: number };
type ModalDragSession = {
  onMove: (event: MouseEvent) => void;
  onUp: () => void;
};
type NamePromptRequest = { title: string; value: string };
type ConfirmRequest = { title: string; message: string; /** Show a single OK button: the dialog only informs. */ infoOnly?: boolean };



// Prepended to an SSH tab's `output` whenever a *new* connection generation
// is about to start writing into it -- i.e. on reconnect, and when a
// session ends. Session output is normally appended across reconnects so
// the terminal keeps showing prior scrollback, but if the previous
// connection was cut off mid-escape-sequence (a truncated OSC/DCS/APC/PM/SOS
// string -- e.g. a shell's own OSC 10/11 "what are your colors?"
// query/response that never got its terminator before the socket closed),
// xterm.js's VT parser is left in an unterminated "collecting a control
// string" state, which would swallow every following byte -- including the
// entire next session's output -- as literal control-string payload until
// it happens to hit a stray BEL/ST (the swallowed bytes look exactly like
// the reported "^[" / "[110;rgb:...]" symptom). `ESC \` (ST) unconditionally
// closes any such open string first (OSC also accepts BEL, but ST closes
// all five string-based sequence types and is a harmless no-op if nothing
// was actually open), and a plain SGR reset (`ESC [0m`) then clears any
// bold/color/underline state so it can't bleed across the boundary either
// -- deliberately *not* a full terminal reset (`ESC c`), which would also
// wipe the visible scrollback the user still expects to see across a
// reconnect. This is written into two places: `output` (the plain-text
// mirror consumed by `startRecording`'s `rawSeed`/`plainSeed`, and used to
// seed a freshly (re)created tab's Terminal -- see
// `useTerminalLifecycle`'s `getInitialOutput`), and directly into that
// tab's own *live*, permanently-mounted Terminal instance (see
// `useSshTerminal`'s `onExit`) so a still-open tab's VT parser is reset the
// same way even though it is never destroyed/recreated on disconnect.


// Upper bound (in characters) on how much of an SSH tab's `output` this
// frontend keeps in memory. Since issue #239's fix, every open tab keeps
// its own live xterm.js `Terminal` mounted for the tab's whole lifetime
// (see `useTerminalLifecycle`) and is written to in real time as bytes
// arrive -- `output` is no longer replayed on every tab switch. It is
// still kept, capped, for: seeding a *freshly (re)created* tab's Terminal
// exactly once (the dock was collapsed and reopened, or output arrived
// before the tab's Terminal existed yet -- see `getInitialOutput`), and
// seeding a new recording's transcript (see `startRecording`'s `rawSeed`/
// `plainSeed`). Every incoming SSH output chunk previously did an
// unconditional `item.output + data` with no cap at all, so a long-running
// session (a `tail -f`, a noisy build, an interactive session left open
// for hours) grew this string without bound -- and every *subsequent*
// chunk's `+` copy cost scaled with the *entire* accumulated history, not
// just the new chunk, so per-chunk cost (and the GC pressure from
// discarding the old, ever-larger string on each append) grew over the
// life of the session. That is the direct cause of a Terminal that starts
// responsive and gets progressively slower over time until it looks like
// it has nearly hung. 512KB comfortably covers many thousands of lines of
// scrollback -- far more than xterm's own default 1000-line scrollback
// buffer will show on a (re)mount anyway -- while keeping the append cost
// bounded.


// Appends `chunk` to `output` and truncates the *front* of the result once
// it exceeds `SSH_TAB_OUTPUT_CAP`, dropping whole lines only (never partial
// ones) so a truncation point can never land in the middle of a multi-byte
// UTF-8 character or, more importantly, in the middle of an ANSI/VT escape
// sequence -- doing so would leave xterm.js's VT parser replaying a
// dangling, unterminated control sequence the exact same way
// `VT_SESSION_BOUNDARY_GUARD` above guards against for reconnects. Cutting
// only at `\n` boundaries keeps every remaining escape sequence intact,
// since a bare `\n` can never appear inside one (VT sequences are
// terminated by their own specific bytes, and any literal `\n` a shell
// program means to display is itself a sequence boundary). This is used
// for every `output` append below, replacing the previous unconditional
// `item.output + data`.



const defaultHost = import.meta.env.VITE_DEFAULT_SERVER_HOST || "";
const defaultPort = import.meta.env.VITE_DEFAULT_SERVER_PORT || "9443";
const appVersion =
  import.meta.env.VITE_APP_VERSION_DISPLAY ||
  import.meta.env.VITE_APP_VERSION ||
  "";
const initialSession: Session = {
  host: defaultHost,
  port: defaultPort,
  token: "",
  localOnly: false,
  username: "",
  userId: null,
  role: "",
  permissions: [],
  locationId: "",
  ignoreTlsErrors: false,
  saveUserInformation: false,
};
const apiCredentialEntryId = (session: Session) => `api-login:https://${session.host.trim().toLowerCase()}:${Number(session.port) || session.port.trim()}:${encodeURIComponent(session.username)}`;

const readError = async (response: {
  status: number;
  text: () => Promise<string>;
}) => {
  const body = await response.text();
  try {
    const data = JSON.parse(body);
    return (
      data.error?.message ||
      data.error ||
      data.message ||
      `HTTP ${response.status}`
    );
  } catch {
    return body || `HTTP ${response.status}`;
  }
};

const parentPath = (path: string) =>
  path.split("/").filter(Boolean).slice(0, -1).join("/");
const joinLocalPath = (directory: string, name: string) =>
  directory ? `${directory.replace(/\/+$/, "")}/${name}` : name;
const serverUrl = (session: Session) =>
  `https://${session.host.trim()}:${session.port.trim()}`;
// Only this exact loopback IPv4 literal selects Local-only mode; other loopback spellings remain API hosts.
const isLocalOnlyHost = (session: Session) => session.host.trim() === "127.0.0.1";

class ApiResponse {
  readonly ok: boolean;
  private readonly bytes: Uint8Array;

  constructor(
    readonly status: number,
    body: number[],
  ) {
    this.ok = status >= 200 && status < 300;
    this.bytes = new Uint8Array(body);
  }

  text = async () => new TextDecoder().decode(this.bytes);
  json = async () => JSON.parse(await this.text());
  arrayBuffer = async () => this.bytes.slice().buffer;
}

const validateServer = (session: Session) => {
  if (!/^[a-zA-Z0-9.-]+$/.test(session.host.trim()))
    throw new UiMessageError("Enter a server address without a protocol, path, or port.");
  const port = Number(session.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UiMessageError("Enter an HTTPS port between 1 and 65535.");
};

type DesktopAppProps = {
  session: Session;
  setSession: React.Dispatch<React.SetStateAction<Session>>;
  password: string;
  setPassword: React.Dispatch<React.SetStateAction<string>>;
  busy: boolean;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  notice: string;
  setNotice: React.Dispatch<React.SetStateAction<string>>;
  // Silently re-authenticates with the API Server using the saved
  // credentials, applies the resulting new token to `session`, and
  // returns that new token string. Resolves null when there is nothing
  // safe to re-authenticate with ("Save user info" is off) or the
  // re-login attempt itself failed -- callers must fall back to signing
  // the user out in that case (#233).
  refreshSessionToken: () => Promise<string | null>;
  logoutSession: () => Promise<void>;
  invalidateCredentials: () => Promise<void>;
};

type LoginScreenProps = {
  session: Session;
  setSession: React.Dispatch<React.SetStateAction<Session>>;
  password: string;
  setPassword: React.Dispatch<React.SetStateAction<string>>;
  busy: boolean;
  notice: string;
  glassMenusEnabled: boolean;
  glassDialogsEnabled: boolean;
  onSubmit: (event: React.FormEvent) => void;
};

function LoginScreen({ session, setSession, password, setPassword, busy, notice, glassMenusEnabled, glassDialogsEnabled, onSubmit }: LoginScreenProps) {
  const { t } = useAppTranslation();
  const updateSaveUserInformation = (enabled: boolean) => {
    setSession((current) => ({ ...current, saveUserInformation: enabled }));
    if (!enabled) {
      void Promise.all([
        invoke("rest_forget_secret", { entryId: apiCredentialEntryId(session), kind: "username" }),
        invoke("rest_forget_secret", { entryId: apiCredentialEntryId(session), kind: "password" }),
      ]).catch(() => undefined);
    }
  };

  return (
    <main className={`login ${glassMenusEnabled ? "" : "glass-menus-off"} ${glassDialogsEnabled ? "" : "glass-dialogs-off"}`}>
      <form onSubmit={onSubmit}>
        <h1>nFterm {appVersion && <small className="login-version">{appVersion}</small>}</h1>
        <label className="login-field-server">{t("Server address")}<input placeholder={t("files.example.internal")} value={session.host} onChange={(event) => setSession((current) => ({ ...current, host: event.target.value }))} /></label>
        <label className="login-field-port">{t("HTTPS port")}<input inputMode="numeric" value={session.port} onChange={(event) => setSession((current) => ({ ...current, port: event.target.value }))} /></label>
        <label className="login-field-username">{t("Username")}<input value={session.username} onChange={(event) => setSession((current) => ({ ...current, username: event.target.value }))} /></label>
        <label className="login-field-password">{t("Password")}<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <div className="login-toggle-row" role="group" aria-label={t("Login options")}>
          <button type="submit" className="login-submit-button" disabled={busy}>{busy ? t("Signing in...") : t("Sign in")}</button>
          <button type="button" className={`login-toggle-button${session.ignoreTlsErrors ? " enabled" : ""}`} aria-pressed={session.ignoreTlsErrors} onClick={() => setSession((current) => ({ ...current, ignoreTlsErrors: !current.ignoreTlsErrors }))} title={t("Disable HTTPS certificate verification for this API server")}>
            <span className="mode-switch-dot" aria-hidden="true" /><span>{t("IGNORE SSL")}</span>
          </button>
          <button type="button" className={`login-toggle-button${session.saveUserInformation ? " enabled" : ""}`} aria-pressed={session.saveUserInformation} onClick={() => updateSaveUserInformation(!session.saveUserInformation)} title={t("Save the API username and password in the OS credential store")}>
            <span className="mode-switch-dot" aria-hidden="true" /><span>{t("SAVE USER INFO")}</span>
          </button>
        </div>
        {notice && <output role="alert">{notice}</output>}
      </form>
    </main>
  );
}

export function App() {
  const { t } = useAppTranslation();
  const [session, setSessionState] = useState<Session>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("nfterm-session") || "null") as Partial<Session> | null;
      return {
        ...initialSession,
        host: saved?.host || defaultHost,
        port: saved?.port || defaultPort,
        username: saved?.saveUserInformation === true ? saved?.username || "" : "",
        ignoreTlsErrors: saved?.ignoreTlsErrors === true,
        saveUserInformation: saved?.saveUserInformation === true,
      };
    } catch {
      return initialSession;
    }
  });
  const sessionRef = useRef(session);
  const authGeneration = useRef(0);
  const credentialsInvalid = useRef(false);
  const setSession: React.Dispatch<React.SetStateAction<Session>> = (update) => {
    const current = sessionRef.current;
    const next = typeof update === "function" ? update(current) : update;
    if ((current.token && !next.token) || current.host !== next.host || current.port !== next.port || current.username !== next.username) {
      authGeneration.current++;
      setPassword("");
    }
    sessionRef.current = next;
    setSessionState(next);
  };
  const [password, setPasswordState] = useState("");
  const passwordRevision = useRef(0);
  const setPassword: React.Dispatch<React.SetStateAction<string>> = (update) => {
    passwordRevision.current++;
    setPasswordState(update);
  };
  useEffect(() => {
    setPassword("");
    if (!session.saveUserInformation) return undefined;
    const revision = passwordRevision.current;
    let cancelled = false;
    void Promise.all([
      invoke<string | null>("rest_load_secret", { entryId: apiCredentialEntryId(session), kind: "username" }),
      invoke<string | null>("rest_load_secret", { entryId: apiCredentialEntryId(session), kind: "password" }),
    ])
      .then(([username, storedPassword]) => {
        if (cancelled || revision !== passwordRevision.current || credentialsInvalid.current || sessionRef.current.token) return;
        if (username === session.username && storedPassword !== null) setPassword(storedPassword);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [session.saveUserInformation, session.host, session.port, session.username]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    localStorage.setItem("nfterm-session", JSON.stringify({
      host: session.host,
      port: session.port,
      username: session.saveUserInformation ? session.username : "",
      ignoreTlsErrors: session.ignoreTlsErrors,
      saveUserInformation: session.saveUserInformation,
      token: "",
    }));
  }, [session.host, session.port, session.username, session.ignoreTlsErrors, session.saveUserInformation]);

  // The one place that actually calls POST /auth/login and applies the
  // result to `session`. Shared by the manual sign-in submit handler below
  // and by `refreshSessionToken`'s silent, background re-login (issue
  // #233) -- both must end up with byte-for-byte the same session update,
  // so this logic must not be duplicated in two places that could drift.
  const performLogin = async (usernameToUse: string, passwordToUse: string, refresh = false) => {
    const captured = sessionRef.current;
    validateServer(captured);
    const generation = refresh ? authGeneration.current : ++authGeneration.current;
    const nativeSessionId = refresh ? captured.nativeSessionId : await invoke<string>("create_api_session", { origin: serverUrl(captured), ignoreTlsErrors: captured.ignoreTlsErrors });
      if (!nativeSessionId) throw new UiMessageError("The native API session is unavailable. Sign in again.");
    try {
      if (generation !== authGeneration.current) throw new UiMessageError("Sign-in was superseded.");
      const responseValue = await invoke<NativeApiResponse>("api_request", {
        url: `${serverUrl(captured)}/auth/login`,
        sessionId: nativeSessionId,
        method: "POST",
        headers: [["Content-Type", "application/json"]],
        body: Array.from(new TextEncoder().encode(JSON.stringify({ username: usernameToUse, password: passwordToUse }))),
        ignoreTlsErrors: captured.ignoreTlsErrors,
      });
      const response = new ApiResponse(responseValue.status, responseValue.body);
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json();
      if (data.success === false || !data.user || !Number.isInteger(data.user.id) || data.user.id < 0 || typeof data.user.username !== "string" || !data.user.username || (data.token != null && (typeof data.token !== "string" || !data.token))) throw new UiMessageError("The server returned an invalid login response.");
      if (refresh && (data.user.id !== captured.userId || data.user.username !== captured.username)) throw new UiMessageError("The refreshed account does not match this session.");
      if (generation !== authGeneration.current) throw new UiMessageError("Sign-in was superseded.");
      const authenticatedUsername = data.user.username;
      // The marker is not a bearer token. Cookies live only in this native session's jar.
      const sessionMarker = typeof data.token === "string" && data.token ? data.token : "cookie";
      setSession((current) => ({ ...current, nativeSessionId, token: sessionMarker, localOnly: false, username: authenticatedUsername, userId: data.user.id, role: data.user.role ?? "user", permissions: data.user.permissions ?? [] }));
      // Return the new token immediately for a retry, without waiting for React's render.
      return { username: authenticatedUsername, token: sessionMarker };
    } catch (error) {
      if (!refresh) await invoke("clear_api_session", { sessionId: nativeSessionId }).catch(() => undefined);
      throw error;
    }
  };

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNotice("");
    try {
      if (isLocalOnlyHost(sessionRef.current)) {
        authGeneration.current++;
        credentialsInvalid.current = false;
        setSession((current) => ({
          ...current,
          host: current.host.trim(),
          token: "",
          nativeSessionId: undefined,
          locationRevision: undefined,
          localOnly: true,
          username: "Local",
          userId: null,
          role: "local",
          permissions: [],
          locationId: "",
          saveUserInformation: false,
        }));
        setPassword("");
        return;
      }
      const { username: authenticatedUsername } = await performLogin(session.username, password);
      credentialsInvalid.current = false;
      const credentialId = apiCredentialEntryId({ ...session, username: authenticatedUsername });
      if (session.saveUserInformation) {
        await Promise.all([
          invoke("rest_save_secret", { entryId: credentialId, kind: "username", value: authenticatedUsername }),
          invoke("rest_save_secret", { entryId: credentialId, kind: "password", value: password }),
        ]);
      } else {
        await Promise.all([
          invoke("rest_forget_secret", { entryId: credentialId, kind: "username" }),
          invoke("rest_forget_secret", { entryId: credentialId, kind: "password" }),
        ]);
      }
      setPassword("");
    } catch (error) {
      setNotice(formatUiError(error, t));
    } finally {
      setBusy(false);
    }
  };

  // Silent re-login, used to keep the app connected to the API Server for
  // as long as it stays open, instead of the token quietly expiring after
  // the backend's fixed 24h JWT lifetime and leaving the user stuck in a
  // half-signed-in state (issue #233). Only possible when the user opted
  // into "Save user info", because that is the only place this app keeps a
  // password around after the login form's own `password` state may have
  // been cleared or gone stale across a long-running session; without a
  // saved password there is nothing to safely re-authenticate with, and
  // callers must fall back to sending the user back to the login screen.
  const refreshSessionToken = async (): Promise<string | null> => {
    const captured = sessionRef.current;
    const generation = authGeneration.current;
    if (!captured.token || !captured.saveUserInformation || credentialsInvalid.current) return null;
    try {
      const [storedUsername, storedPassword] = await Promise.all([
        invoke<string | null>("rest_load_secret", { entryId: apiCredentialEntryId(captured), kind: "username" }),
        invoke<string | null>("rest_load_secret", { entryId: apiCredentialEntryId(captured), kind: "password" }),
      ]);
      if (generation !== authGeneration.current || credentialsInvalid.current || storedUsername !== captured.username || !storedPassword) return null;
      const { token } = await performLogin(storedUsername, storedPassword, true);
      return token;
    } catch {
      return null;
    }
  };

  const invalidateCredentials = async () => {
    credentialsInvalid.current = true;
    authGeneration.current++;
    setPassword("");
    setSession((current) => ({ ...current, saveUserInformation: false }));
    await Promise.all(["username", "password"].map((kind) => invoke("rest_forget_secret", { entryId: apiCredentialEntryId(sessionRef.current), kind })));
  };
  const logoutSession = async () => {
    const captured = sessionRef.current;
    authGeneration.current++;
    setSession({ ...captured, token: "", localOnly: false, nativeSessionId: undefined, userId: null, role: "", permissions: [], locationId: "", locationRevision: undefined });
    setPassword("");
    // Clear the native cookie jar even when the server cannot be reached.
    try {
      if (captured.nativeSessionId) await invoke("api_request", {
        url: `${serverUrl(captured)}/auth/logout`, method: "POST", headers: locationHeaders(captured),
        sessionId: captured.nativeSessionId, ignoreTlsErrors: captured.ignoreTlsErrors,
      });
    } finally {
      if (captured.nativeSessionId) await invoke("clear_api_session", { sessionId: captured.nativeSessionId });
    }
  };

  let savedAppearance = defaultDesktopSettings;
  try {
    savedAppearance = normalizeDesktopSettings(JSON.parse(localStorage.getItem(desktopSettingsKey) || "null"));
  } catch {
    // Keep the same safe defaults used by the settings hook when storage is invalid.
  }
  if (!session.token && !session.localOnly) return <LoginScreen session={session} setSession={setSession} password={password} setPassword={setPassword} busy={busy} notice={notice} glassMenusEnabled={savedAppearance.glassMenusEnabled} glassDialogsEnabled={savedAppearance.glassDialogsEnabled} onSubmit={login} />;
  return <DesktopApp session={session} setSession={setSession} password={password} setPassword={setPassword} busy={busy} setBusy={setBusy} notice={notice} setNotice={setNotice} refreshSessionToken={refreshSessionToken} logoutSession={logoutSession} invalidateCredentials={invalidateCredentials} />;
}

export function DesktopApp({ session, setSession, password, setPassword, busy, setBusy, notice, setNotice, refreshSessionToken, logoutSession, invalidateCredentials }: DesktopAppProps) {
  const { t } = useAppTranslation();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [files, setFiles] = useState<FileItem[]>([]);
  const [remotePage, setRemotePage] = useState<{ offset: number; total: number } | null>(null);
  const listingRequest = useRef(0);
  const [localFiles, setLocalFiles] = useState<FileItem[]>([]);
  const [localPath, setLocalPath] = useState("");
  const [localSelected, setLocalSelected] = useState<string[]>([]);
  const localTreeCacheRef = useRef(new Map<string, FolderNode[]>());
  const localRequestGenerationRef = useRef(0);
  const localFilesFingerprintRef = useRef("");
  // The LOCAL folder-tree "forest": the first entry is always the HOME
  // shortcut (path ""). Windows may append drive roots that the current
  // user can enumerate; the Rust side remains the real ACL and path boundary.
  const [localTrees, setLocalTrees] = useState<FolderNode[]>([
    { path: "", name: "HOMEDIR/", expanded: true, loaded: false, children: [] },
  ]);
  const [isLocalElevated, setIsLocalElevated] = useState(false);
  const [localHomeAbsolute, setLocalHomeAbsolute] = useState("");
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationsLoading, setLocationsLoading] = useState(false);
  const [path, setPath] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const {
    shareUrl, setShareUrl,
    shareLinksOpen, setShareLinksOpen,
    shareLinks, setShareLinks,
    shareLinksLoading, setShareLinksLoading,
    sharePasswordOpen, setSharePasswordOpen,
    sharePasswordDraft, setSharePasswordDraft,
  } = useShareLinksState();
  const selectionAnchorRef = useRef<string | null>(null);
  const localSelectionAnchorRef = useRef<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountMenuStyle, setAccountMenuStyle] = useState<React.CSSProperties>({});
  const [helpOpen, setHelpOpen] = useState(false);
  const [welcomeOpen, setWelcomeOpen] = useState(() => {
    try {
      return localStorage.getItem(WELCOME_TUTORIAL_STORAGE_KEY) !== "dismissed";
    } catch {
      return true;
    }
  });
  const [welcomeOnlyFirstLaunch, setWelcomeOnlyFirstLaunch] = useState(() => {
    try {
      return localStorage.getItem(WELCOME_TUTORIAL_STORAGE_KEY) !== "always";
    } catch {
      return true;
    }
  });
  const dismissWelcome = (onlyFirstLaunch: boolean) => {
    setWelcomeOnlyFirstLaunch(onlyFirstLaunch);
    try {
      localStorage.setItem(WELCOME_TUTORIAL_STORAGE_KEY, onlyFirstLaunch ? "dismissed" : "always");
    } catch {
      /* storage may be unavailable; the guide is still dismissed for this session */
    }
    setWelcomeOpen(false);
  };
  const [logViewOpen, setLogViewOpen] = useState(false);
  const [operationLogRecords, setOperationLogRecords] = useState<OperationLogRecord[]>([]);
  const [selectedHelpPageId, setSelectedHelpPageId] = useState("login");
  const [expandedHelpSections, setExpandedHelpSections] = useState<string[]>(["getting-started"]);
  const [locationMenuOpen, setLocationMenuOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [namePrompt, setNamePrompt] = useState<NamePromptRequest | null>(null);
  const [namePromptDraft, setNamePromptDraft] = useState("");
  const namePromptResolver = useRef<((value: string | null) => void) | null>(null);
  const [confirmPrompt, setConfirmPrompt] = useState<ConfirmRequest | null>(null);
  const confirmPromptResolver = useRef<((value: boolean) => void) | null>(null);
  const requestName = (title: string, value: string) => new Promise<string | null>((resolve) => {
    namePromptResolver.current = resolve;
    setNamePromptDraft(value);
    setNamePrompt({ title, value });
  });
  const finishNamePrompt = (value: string | null) => {
    const resolve = namePromptResolver.current;
    namePromptResolver.current = null;
    setNamePrompt(null);
    setNamePromptDraft("");
    resolve?.(value);
  };
  const requestConfirmation = (message: string, title = "Confirm action") => new Promise<boolean>((resolve) => {
    confirmPromptResolver.current = resolve;
    setConfirmPrompt({ title, message });
  });
  // An information dialog with a single OK button (no choice to make).
  const requestInfo = (message: string, title: string) => new Promise<boolean>((resolve) => {
    confirmPromptResolver.current = resolve;
    setConfirmPrompt({ title, message, infoOnly: true });
  });
  const finishConfirmation = (value: boolean) => {
    const resolve = confirmPromptResolver.current;
    confirmPromptResolver.current = null;
    setConfirmPrompt(null);
    resolve?.(value);
  };
  const {
    settingsOpen, setSettingsOpen,
    settingsPanel, setSettingsPanel,
    themeSnapshotRef,
    desktopSettings, setDesktopSettings,
    themeVariables,
    storageInfo, setStorageInfo,
  } = useDesktopSettings({ setNotice });
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  useEffect(() => {
    if (!logViewOpen) return undefined;
    const refresh = () => {
      void invoke<OperationLogRecord[]>("read_operation_logs")
        .then(setOperationLogRecords)
        .catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 1_000);
    return () => window.clearInterval(timer);
  }, [logViewOpen]);
  const [search, setSearch] = useState("");
  const remoteGeneration = useRef(0);
  const runGeneration = useRef(0);
  const treeGeneration = useRef(0);
  const treeRequests = useRef(new Map<string, number>());
  const remoteMounted = useRef(true);
  const remoteIdentity = JSON.stringify([serverUrl(session), session.nativeSessionId, session.userId, session.locationId, session.locationRevision]);
  const currentRemote = useRef({ identity: remoteIdentity, path });
  currentRemote.current = { identity: remoteIdentity, path };
  const isRemoteCurrent = () => remoteMounted.current && currentRemote.current.identity === remoteIdentity;
  const isViewCurrent = () => isRemoteCurrent() && currentRemote.current.path === path;
  useEffect(() => { remoteMounted.current = true; return () => { remoteMounted.current = false; remoteGeneration.current++; treeGeneration.current++; }; }, []);
  const [searching, setSearching] = useState(false);
  const [pathBeforeSearch, setPathBeforeSearch] = useState("");
  const [viewMode, setViewMode] = useState<"details" | "grid">(() =>
    localStorage.getItem("file-view-mode") === "grid" ? "grid" : "details",
  );
  const [localViewMode, setLocalViewMode] = useState<"details" | "grid">(() =>
    localStorage.getItem("local-file-view-mode") === "grid" ? "grid" : "details",
  );
  // Pane desktop: which windows are open / focused (reported by PaneDesktop).
  // The Local and API Remote windows are two independent panes of the Location
  // browser; the focused one decides what the toolbar and menus act on. Every
  // SFTP window (id `sftp:<entryId>`) is self-contained.
  const [paneOpenIds, setPaneOpenIds] = useState<PaneWindowId[]>([]);
  const [paneActiveId, setPaneActiveId] = useState<PaneWindowId | null>(null);
  const paneOpenWindowRef = useRef<(id: PaneWindowId) => void>(() => undefined);
  const [vncAuthSessions, setVncAuthSessions] = useState<Record<string, string>>({});
  const [vncVmLists, setVncVmLists] = useState<Record<string, ProxmoxVmSummary[]>>({});
  const [vncPickerEntryIds, setVncPickerEntryIds] = useState<string[]>([]);
  const [vncPickerLoading, setVncPickerLoading] = useState<Record<string, boolean>>({});
  const [vncPickerErrors, setVncPickerErrors] = useState<Record<string, string>>({});
  const [vncScreenSessions, setVncScreenSessions] = useState<Record<string, VncScreenSession>>({});
  const [vncFileBrowsers, setVncFileBrowsers] = useState<Record<string, FileBrowserProps>>({});
  const [vncPasswordResumeEntryId, setVncPasswordResumeEntryId] = useState("");
  const [vncPasswordSavedResumeEntryId, setVncPasswordSavedResumeEntryId] = useState("");
  const vncLoginPendingRef = useRef(new Set<string>());
  const localWindowOpen = paneOpenIds.includes("local");
  const handlePaneWindowState = useCallback((ids: PaneWindowId[], active: PaneWindowId | null) => {
    setPaneOpenIds(ids);
    setPaneActiveId(active);
  }, []);
  // Current folder of each open SFTP window, shown in its title bar.
  const [sftpPaths, setSftpPaths] = useState<Record<string, string>>({});
  const handleSftpPathChange = useCallback((entryId: string, nextPath: string) => {
    setSftpPaths((current) => (current[entryId] === nextPath ? current : { ...current, [entryId]: nextPath }));
  }, []);
  const {
    managedSessions, setManagedSessions,
    activeRestEntryId, setActiveRestEntryId,
    restSecrets, setRestSecrets,
    restSessionHeaders, setRestSessionHeaders,
    activeVncEntryId, setActiveVncEntryId,
    sessionsOpen, setSessionsOpen,
    workspaceNameDialogOpen, setWorkspaceNameDialogOpen,
    sessionFormError, setSessionFormError,
    lastSavedSessionId, setLastSavedSessionId,
    sshProfiles, setSshProfiles,
    sshProfileId, setSshProfileId,
    workspaceSessionId, setWorkspaceSessionId,
    selectedSshEntryId, setSelectedSshEntryId,
    sshProfileDraft, setSshProfileDraft,
    sshPasswordSaved, setSshPasswordSaved, sshEntrySaving, setSshEntrySaving,
    sshEntryDraftId, setSshEntryDraftId,
    hostSshPasswordDraft, setHostSshPasswordDraft,
    hostSshPasswordSaved, setHostSshPasswordSaved,
    sessionNameDraft, setSessionNameDraft,
    sshEntryDialogOpen, setSshEntryDialogOpen,
    restEntryDialogOpen, setRestEntryDialogOpen,
    restEntryDraft, setRestEntryDraft,
    vncEntryDialogOpen, setVncEntryDialogOpen,
    vncEntryDraft, setVncEntryDraft,
    vncEntryPasswordDraft, setVncEntryPasswordDraft,
    vncEntryPasswordSaved, setVncEntryPasswordSaved,
    vncEntryPasswordSaving, setVncEntryPasswordSaving,
    vncEntryModalTab, setVncEntryModalTab,
  } = useSessionsState();
  const managedSessionsRef = useRef(managedSessions);
  managedSessionsRef.current = managedSessions;
  // Live state of each open SSH pane (window id `ssh:<entryId>#<n>`), reported by its
  // terminal. An entry can have several panes. It enables SFTP for connected entries,
  // drives the taskbar dot / REC marker and decides whether closing a window needs a
  // confirmation.
  const [sshPaneStates, setSshPaneStates] = useState<Record<string, (SshEntryTerminalState & { entryId: string }) | undefined>>({});
  const sshPaneStatesRef = useRef(sshPaneStates);
  sshPaneStatesRef.current = sshPaneStates;
  const handleSshPaneState = useCallback((windowId: string, entryId: string, state: SshEntryTerminalState | null) => {
    setSshPaneStates((current) => {
      if (state === null) {
        if (!(windowId in current)) return current;
        const { [windowId]: _removed, ...rest } = current;
        return rest;
      }
      const previous = current[windowId];
      if (previous && previous.entryId === entryId && previous.connected === state.connected && previous.connecting === state.connecting && previous.recordingUnsaved === state.recordingUnsaved && previous.recordingIndicator === state.recordingIndicator) return current;
      return { ...current, [windowId]: { ...state, entryId } };
    });
  }, []);
  const [folderPaneWidth, setFolderPaneWidth] = useState(() =>
    Number(localStorage.getItem("fileapi-folder-pane-width")) || 250,
  );
  const [remoteFolderPaneCollapsed, setRemoteFolderPaneCollapsed] = useState(false);
  const [localTreeWidth, setLocalTreeWidth] = useState(() =>
    Number(localStorage.getItem("fileapi-local-tree-width")) || 130,
  );
  // The LOCAL mini folder-tree is collapsed by default: showing it and the
  // file list side by side is a second split *within* the already-split
  // LOCAL pane, which crowded the screen. A small toggle (mirroring the
  // Terminal panel's show/hide button) lets it be opened on demand.
  const [localTreeOpen, setLocalTreeOpen] = useState(false);
  const [columnWidths, setColumnWidths] = useState<Record<ColumnKey, number>>(() =>
    normalizeColumnWidths(readPersistedColumnWidths()),
  );
  const [remoteSortKey, setRemoteSortKey] = useState<SortKey>("name");
  const [remoteSortDirection, setRemoteSortDirection] = useState<SortDirection>("asc");
  const [remoteDirectoriesFirst, setRemoteDirectoriesFirst] = useState(false);
  const [localSortKey, setLocalSortKey] = useState<SortKey>("name");
  const [localSortDirection, setLocalSortDirection] = useState<SortDirection>("asc");
  const [localDirectoriesFirst, setLocalDirectoriesFirst] = useState(false);
  const {
    transferQueue, setTransferQueue,
    queueStoreRef,
    queueOpen, setQueueOpen,
    archiveFormatOpen, setArchiveFormatOpen,
    archiveFormatDraft, setArchiveFormatDraft,
    queueProgressSamplesRef,
    latestQueueProgressRef,
    queueCompletionHandlersRef,
    cancelledQueueItemsRef,
    queueSchedulerRef,
  } = useTransferQueueState();
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerTitle, setViewerTitle] = useState("");
  const [viewerContent, setViewerContent] = useState("");
  const [viewerLocalPath, setViewerLocalPath] = useState("");
  const [viewerRemotePath, setViewerRemotePath] = useState("");
  const viewerGeneration = useRef(0);
  const viewerContextRef = useRef("");
  const closeViewer = () => { viewerGeneration.current++; setViewerOpen(false); };
  const dragExpandTimerRef = useRef<number | undefined>(undefined);
  const dragScrollIntervalRef = useRef<number | null>(null);

  const [pendingRemotePath, setPendingRemotePath] = useState<string | null>(null);
  const [folderTree, setFolderTree] = useState<FolderNode>({
    path: "",
    name: "/",
    expanded: true,
    loaded: false,
    children: [],
  });
  const [dragItems, setDragItems] = useState<FileItem[]>([]);
  const [dragSource, setDragSource] = useState<"local" | "remote" | "">("");
  // The SSH entry of the SFTP window a "remote" drag started in ("" while the
  // drag comes from the API Remote window, or when nothing is being dragged).
  const [dragEntryId, setDragEntryId] = useState("");
  // Which pane the toolbar (New folder/Rename/Delete/View/Select all) acts
  // on when Split mode shows both LOCAL and REMOTE at once. Without this,
  // the toolbar always silently acted on REMOTE even while the user was
  // clicking around in LOCAL, with no indication of where an action would
  // actually apply.
  const [activePane, setActivePane] = useState<"local" | "remote">("remote");
  const localReadOnly = false;
  // `null` means "no active drop target". This must be distinct from `""`,
  // which is a legitimate real path (HOME for LOCAL, and the API-remote
  // storage root) -- using `""` as the sentinel made the HOME/root tree row
  // look permanently "drop-target"-styled any time `dropTarget` was reset,
  // since `dropTarget === node.path` (`"" === ""`) was true even with no
  // drag in progress.
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // Which pane the cursor is *actually* hovering over during a cross-pane
  // drag. `dragSource` alone only tells us a drag started somewhere -- it
  // does not track where the pointer currently is, so pane-wide "you can
  // drop here" highlighting must not be derived from `dragSource` alone or
  // the opposite pane lights up the instant the drag starts, before the
  // cursor has moved there. See onDragEnter/onDragLeave on each pane body.
  const [paneDragHover, setPaneDragHover] = useState<"local" | "remote" | "">("");
  // APP-internal file dragging is intentionally kept on the WebView HTML5
  // drag/drop path. Do not enable Tauri's Windows native drop target here:
  // WebView2 intercepts the same gesture before HTML5 dragover/drop, which
  // breaks LOCAL <-> API Remote and LOCAL <-> SFTP Remote transfers. External
  // Explorer drops are intentionally not supported unless a future Windows
  // implementation can provide separate native and in-app drag channels.
  // Rubber-band/marquee mouse-drag multi-select. `marqueeRect` (viewport/
  // client coordinates, so no CSS containing-block dependency) drives the
  // visible selection-box overlay; `marqueeStateRef` carries the drag's
  // starting point, which pane it belongs to, whether it's additive
  // (Ctrl/Cmd held at drag-start), and the selection to union with.
  const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const marqueeStateRef = useRef<{
    pane: "local" | "remote";
    startX: number;
    startY: number;
    additive: boolean;
    baseSelection: string[];
    container: HTMLElement;
  } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [contextMenuStyle, setContextMenuStyle] = useState<React.CSSProperties>({ visibility: "hidden" });
  const accountControl = useRef<HTMLDivElement>(null);
  const locationControl = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const folderTreeRef = useRef<HTMLDivElement>(null);
  const localFolderTreeRef = useRef<HTMLDivElement>(null);
  const fileAreaRef = useRef<HTMLDivElement>(null);
  const localFileListRef = useRef<HTMLDivElement>(null);
  const dragItemsRef = useRef<FileItem[]>([]);
  const dragSourceRef = useRef<"local" | "remote" | "">("");
  const dragEntryRef = useRef("");
  const dragContextRef = useRef("");
  const noticeTimer = useRef<number | undefined>(undefined);

  const contextMenuPoint = (event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const app = event.currentTarget.closest<HTMLElement>(".explorer");
    if (!app) return null;
    const bounds = app.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) return null;
    return {
      x: Math.max(bounds.left, Math.min(event.clientX, bounds.right)),
      y: Math.max(bounds.top, Math.min(event.clientY, bounds.bottom)),
    };
  };

  useEffect(() => {
    if (!contextMenu) {
      setContextMenuStyle({ visibility: "hidden" });
      return undefined;
    }

    const repositionContextMenu = () => {
      const menu = contextMenuRef.current;
      if (!menu) return;

      const menuRect = menu.getBoundingClientRect();
      const edge = 8;
      const app = menu.closest<HTMLElement>(".explorer");
      const bounds = app?.getBoundingClientRect() || { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const spaceBelow = Math.max(1, bounds.bottom - contextMenu.y - edge);
      const spaceAbove = Math.max(1, contextMenu.y - bounds.top - edge);
      const opensBelow = menuRect.height <= spaceBelow || spaceBelow >= spaceAbove;
      const availableHeight = opensBelow ? spaceBelow : spaceAbove;
      const top = opensBelow
        ? Math.min(contextMenu.y, bounds.bottom - edge - availableHeight)
        : Math.max(bounds.top + edge, contextMenu.y - Math.min(menuRect.height, availableHeight));
      const left = Math.max(bounds.left + edge, Math.min(contextMenu.x, bounds.right - menuRect.width - edge));

      setContextMenuStyle({
        left,
        top,
        maxHeight: availableHeight,
        visibility: "visible",
      });
    };

    const frame = window.requestAnimationFrame(repositionContextMenu);
    window.addEventListener("resize", repositionContextMenu);
    window.addEventListener("scroll", repositionContextMenu, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", repositionContextMenu);
      window.removeEventListener("scroll", repositionContextMenu, true);
    };
  }, [contextMenu]);
  // Dedupes concurrent 401 responses: if several in-flight requests all
  // hit an expired token at once, only the first should trigger a real
  // POST /auth/login -- every other caller awaits that same in-flight
  // promise and reuses its result instead of firing its own extra login
  // request (#233).
  const tokenRefreshPromiseRef = useRef<Promise<string | null> | null>(null);
  const transportRecoveryPromiseRef = useRef<Promise<boolean> | null>(null);
  const remoteRecoveryCountRef = useRef(0);
  const refreshTokenOnce = () => {
    if (!tokenRefreshPromiseRef.current) {
      tokenRefreshPromiseRef.current = refreshSessionToken().finally(() => {
        tokenRefreshPromiseRef.current = null;
      });
    }
    return tokenRefreshPromiseRef.current;
  };
  const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);
  const displayError = (error: unknown) => formatUiError(error, t);
  const isTransportError = (error: unknown) => {
    const message = describeError(error);
    return /10054|connection reset|connection (?:closed|aborted)|broken pipe|timed? ?out|network is unreachable|connection refused|dns|name or service not known/i.test(message);
  };
  const isSafeToRetry = (endpoint: string, init: RequestInit) => {
    const method = (init.method || "GET").toUpperCase();
    return ["GET", "HEAD", "OPTIONS"].includes(method) || endpoint === "/api/files/refresh-cache";
  };
  const recoverApiTransportOnce = () => {
    if (!transportRecoveryPromiseRef.current) {
      transportRecoveryPromiseRef.current = (async () => {
        if (!sessionRef.current.nativeSessionId) return false;
        await invoke("reset_api_session", { sessionId: sessionRef.current.nativeSessionId });
        const refreshedToken = await refreshTokenOnce();
        if (!refreshedToken) return false;
        remoteRecoveryCountRef.current += 1;
        return true;
      })().catch(() => false).finally(() => {
        transportRecoveryPromiseRef.current = null;
      });
    }
    return transportRecoveryPromiseRef.current;
  };
  const locationsLoaded = useRef(false);
  const locationRefreshInProgress = useRef(false);
  const paneResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const localTreeResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const columnResizeRef = useRef<{
    key: ColumnKey;
    startX: number;
    startWidth: number;
  } | null>(null);
  const [modalOffsets, setModalOffsets] = useState<Partial<Record<ModalDragId, ModalOffset>>>({});
  const modalDragRef = useRef<ModalDragSession | null>(null);

  const stopModalDrag = () => {
    const active = modalDragRef.current;
    if (!active) return;
    window.removeEventListener("mousemove", active.onMove);
    window.removeEventListener("mouseup", active.onUp);
    modalDragRef.current = null;
  };

  const beginModalDrag = (id: ModalDragId) => (event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, input, select, textarea, a")) return;

    const modal = event.currentTarget.closest<HTMLElement>(".modal");
    if (!modal) return;
    event.preventDefault();
    event.stopPropagation();
    stopModalDrag();

    const rect = modal.getBoundingClientRect();
    const handleHeight = event.currentTarget.getBoundingClientRect().height;
    const startingOffset = modalOffsets[id] || { x: 0, y: 0 };
    const minVisibleWidth = Math.min(160, rect.width);
    const minLeft = -rect.width + minVisibleWidth;
    const maxLeft = window.innerWidth - minVisibleWidth;
    const minTop = 8;
    const maxTop = Math.max(minTop, window.innerHeight - handleHeight - 8);
    let dragStarted = false;

    const onMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - event.clientX;
      const deltaY = moveEvent.clientY - event.clientY;
      if (!dragStarted && Math.hypot(deltaX, deltaY) < 5) return;
      dragStarted = true;
      const nextLeft = Math.max(minLeft, Math.min(maxLeft, rect.left + moveEvent.clientX - event.clientX));
      const nextTop = Math.max(minTop, Math.min(maxTop, rect.top + moveEvent.clientY - event.clientY));
      setModalOffsets((current) => ({
        ...current,
        [id]: {
          x: startingOffset.x + nextLeft - rect.left,
          y: startingOffset.y + nextTop - rect.top,
        },
      }));
    };
    const onUp = () => stopModalDrag();
    modalDragRef.current = { onMove, onUp };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const modalStyle = (id: ModalDragId): React.CSSProperties => {
    const offset = modalOffsets[id];
    return offset ? { left: `${offset.x}px`, top: `${offset.y}px` } : {};
  };

  useEffect(() => () => stopModalDrag(), []);

  useEffect(() => {
    const openIds: Partial<Record<ModalDragId, boolean>> = {
      "log-view": logViewOpen,
      help: helpOpen,
      settings: settingsOpen,
      sessions: sessionsOpen,
      "workspace-name": workspaceNameDialogOpen,
      "ssh-entry": sshEntryDialogOpen,
      "rest-entry": restEntryDialogOpen,
      "vnc-entry": vncEntryDialogOpen,
      "share-links": shareLinksOpen,
      queue: queueOpen,
      viewer: viewerOpen,
    };
    setModalOffsets((current) => {
      const next = { ...current };
      let changed = false;
      (Object.keys(next) as ModalDragId[]).forEach((id) => {
        if (!openIds[id]) {
          delete next[id];
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, [helpOpen, logViewOpen, queueOpen, restEntryDialogOpen, sessionsOpen, settingsOpen, shareLinksOpen, sshEntryDialogOpen, vncEntryDialogOpen, viewerOpen, workspaceNameDialogOpen]);

  useEffect(() => {
    const closeTopmostOverlay = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      if (sshEntryDialogOpen) {
        setSshEntryDialogOpen(false);
      } else if (restEntryDialogOpen) {
        setRestEntryDialogOpen(false);
      } else if (vncEntryDialogOpen) {
        setVncEntryDialogOpen(false);
      } else if (workspaceNameDialogOpen) {
        setWorkspaceNameDialogOpen(false);
      } else if (sharePasswordOpen) {
        setSharePasswordOpen(false);
      } else if (changePasswordOpen) {
        setChangePasswordOpen(false);
      } else if (shareLinksOpen) {
        setShareLinksOpen(false);
      } else if (sessionsOpen) {
        setSessionsOpen(false);
      } else if (settingsOpen) {
        // T-216: if the theme/accent currently applied differs from what
        // was active when Settings opened (a pending, unconfirmed
        // preview), the first Escape reverts that preview instead of
        // immediately closing the whole Settings window -- matching the
        // Revert button's own behavior and the "or Escape" requirement.
        // A second Escape (nothing left to revert) closes Settings as
        // before.
        const snapshot = themeSnapshotRef.current;
        if (snapshot && (snapshot.theme !== desktopSettings.theme || snapshot.accentColor !== desktopSettings.accentColor)) {
          setDesktopSettings((current) => ({ ...current, theme: snapshot.theme, accentColor: snapshot.accentColor }));
        } else {
          setSettingsOpen(false);
        }
      } else if (helpOpen) {
        setHelpOpen(false);
      } else if (logViewOpen) {
        setLogViewOpen(false);
      } else if (archiveFormatOpen) {
        setArchiveFormatOpen(false);
      } else if (queueOpen) {
        setQueueOpen(false);
      } else if (viewerOpen) {
        closeViewer();
      } else if (contextMenu) {
        setContextMenu(null);
      } else if (locationMenuOpen) {
        setLocationMenuOpen(false);
      } else if (accountOpen) {
        setAccountOpen(false);
      } else {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("keydown", closeTopmostOverlay);
    return () => window.removeEventListener("keydown", closeTopmostOverlay);
  }, [
    accountOpen,
    archiveFormatOpen,
    changePasswordOpen,
    contextMenu,
    desktopSettings.accentColor,
    desktopSettings.theme,
    helpOpen,
    logViewOpen,
    locationMenuOpen,
    queueOpen,
    restEntryDialogOpen,
    sessionsOpen,
    settingsOpen,
    shareLinksOpen,
    sharePasswordOpen,
    sshEntryDialogOpen,
    vncEntryDialogOpen,
    viewerOpen,
    workspaceNameDialogOpen,
  ]);

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  useEffect(() => {
    localStorage.setItem("file-view-mode", viewMode);
  }, [viewMode]);

  useEffect(() => {
    localStorage.setItem("local-file-view-mode", localViewMode);
  }, [localViewMode]);

  useEffect(() => {
    localStorage.setItem("fileapi-folder-pane-width", String(folderPaneWidth));
  }, [folderPaneWidth]);

  useEffect(() => {
    localStorage.setItem("fileapi-local-tree-width", String(localTreeWidth));
  }, [localTreeWidth]);

  useEffect(() => {
    localStorage.setItem("fileapi-column-widths", JSON.stringify(columnWidths));
  }, [columnWidths]);

  useEffect(() => {
    if (!localWindowOpen) return;
    if (!localPath) {
      void run(async () => {
        await loadLocalFiles("");
      });
      return;
    }
    const refreshTimer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshLocalFiles().catch((error) => {
        setNotice(formatUiError(error, t));
      });
    }, 5000);
    return () => window.clearInterval(refreshTimer);
  }, [localWindowOpen, localPath]);

  useEffect(() => {
    const updateViewport = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", updateViewport);
    return () => window.removeEventListener("resize", updateViewport);
  }, []);

  // T-206/T-207: localPaneWidth (Split mode's LOCAL pane) and
  // folderPaneWidth (non-split mode's REMOTE folder tree) were previously
  // clamped only at drag time (resizePane's own Math.min(maxWidth, ...)) --
  // unlike terminalHeight just above, shrinking the window after dragging
  // either pane to a wide value left it pinned at that now-stale width,
  // which could push the sibling pane (REMOTE, or the file list) off
  // screen instead of shrinking together with the window. Mirrors the same
  // maxWidth formula resizePane already uses at drag time.
  useEffect(() => {
    const maxWidth = Math.max(220, Math.min(720, viewport.width - 300));
    setFolderPaneWidth((current) => Math.min(current, maxWidth));
  }, [viewport.width]);

  // T-208: localTreeWidth (the LOCAL mini folder-tree column) had the same
  // drag-time-only clamping gap -- re-clamp it against the current
  // localPaneWidth any time either the window or the LOCAL pane itself
  // shrinks, using the same ceiling formula resizeLocalTree already uses.
  useEffect(() => {
    const maxTreeWidth = Math.max(80, Math.min(Math.max(160, viewport.width / 2 - 160), viewport.width));
    setLocalTreeWidth((current) => Math.min(current, maxTreeWidth));
  }, [viewport.width]);

  useEffect(() => {
    const closeAccountMenu = (event: MouseEvent) => {
      if (!accountControl.current?.contains(event.target as Node) && !(event.target as HTMLElement).closest(".account-menu"))
        setAccountOpen(false);
      if (!locationControl.current?.contains(event.target as Node))
        setLocationMenuOpen(false);
      if (!(event.target as HTMLElement).closest(".context-menu, .account-menu, .context-picker-popover"))
        setContextMenu(null);
    };
    window.addEventListener("click", closeAccountMenu);
    return () => window.removeEventListener("click", closeAccountMenu);
  }, []);

  useEffect(() => {
    if (!accountOpen) return;
    const reposition = () => {
      const rect = accountControl.current?.getBoundingClientRect();
      if (!rect) return;
       const top = rect.bottom + 10;
       setAccountMenuStyle({
         top,
         right: Math.max(12, window.innerWidth - rect.right),
         minWidth: 240,
         maxHeight: Math.max(160, window.innerHeight - top - 12),
       });
    };
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [accountOpen]);

  useEffect(() => {
    if (accountOpen) accountControl.current?.querySelector<HTMLButtonElement>(".account-menu button:not(:disabled)")?.focus();
    if (locationMenuOpen) locationControl.current?.querySelector<HTMLButtonElement>(".location-menu button[aria-selected=\"true\"], .location-menu button:not(:disabled)")?.focus();
    if (contextMenu) contextMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [accountOpen, contextMenu, locationMenuOpen]);

  // Fires one raw HTTP request through the Tauri `api_request` command,
  // using whichever bearer token the caller passes in -- separated from
  // `api()` below so the 401-retry wrapper can call it twice (once with the
  // old token, once with a freshly refreshed one) without duplicating the
  // request-building logic itself.
  const rawApiRequest = async (endpoint: string, init: RequestInit, token: string, locationId: string) => {
    if (!remoteMounted.current || !session.nativeSessionId) throw new UiMessageError("The Location session has ended.");
    const headers = new Headers(init.headers);
    if (token && token !== "cookie") headers.set("Authorization", `Bearer ${token}`);
    if (locationId) headers.set("X-Location-ID", locationId);
    // Preserve the root associated with this render/selection. Never upgrade
    // a pending mutation to a newer root merely because health data refreshed.
    const revision = (locationId === session.locationId ? session.locationRevision : undefined) ?? locations.find((location) => location.id === locationId)?.revision;
    if (revision) headers.set("X-Location-Revision", revision);
    const body =
      init.body === undefined
        ? undefined
        : Array.from(new TextEncoder().encode(String(init.body)));
    const response = await invoke<NativeApiResponse>("api_request", {
      url: `${serverUrl(session)}${endpoint}`,
      sessionId: session.nativeSessionId,
      method: init.method || "GET",
      headers: Array.from(headers.entries()),
      body,
      ignoreTlsErrors: session.ignoreTlsErrors,
    });
    return new ApiResponse(response.status, response.body);
  };

  // Every REST call to the API Server goes through here. The backend signs
  // its JWTs with a fixed 24h lifetime (see src/backend/server.js) and exposes no refresh-token endpoint, so a
  // long-running desktop session eventually gets a 401 on an otherwise
  // completely normal request. Before this fix (#233) that 401 just became
  // a visible error message while `session.token` stayed non-empty --
  // leaving the whole app stuck in a half-signed-in state that neither the
  // login screen's own guard (`!session.token`) nor the user could recover
  // from without restarting the app. Now: on 401, silently try to
  // re-authenticate with the saved credentials and replay the exact same
  // request once with the new token; only surface the 401 (and let
  // `session.token` be cleared so the app falls back to the login screen)
  // if that refresh attempt itself fails or there is nothing saved to
  // refresh with.
  const api = async (endpoint: string, init: RequestInit = {}) => {
    let response: ApiResponse;
    try {
      response = await rawApiRequest(endpoint, init, session.token, session.locationId);
    } catch (error) {
      if (!isTransportError(error) || !isRemoteCurrent()) throw error;
      notify(t("REMOTE connection interrupted. Reconnecting..."));
      const recovered = await recoverApiTransportOnce();
      if (!recovered || !isRemoteCurrent()) {
        throw new UiMessageError("REMOTE API connection could not be restored. Check that the server is reachable.");
      }
      if (!isSafeToRetry(endpoint, init)) {
        throw new UiMessageError("REMOTE connection was interrupted; the operation result is not confirmed. Press Refresh to check the current state.");
      }
      response = await rawApiRequest(endpoint, init, sessionRef.current.token, session.locationId);
    }
    if (response.status !== 401 || endpoint.startsWith("/auth/")) return response;
    if (!isRemoteCurrent()) return response;
    const refreshedToken = await refreshTokenOnce();
    if (!refreshedToken) {
      if (!isRemoteCurrent()) return response;
      void logoutSession().catch(() => undefined);
      notify(t("Your session expired. Please sign in again."));
      return response;
    }
    if (!isRemoteCurrent()) return response;
    const retried = await rawApiRequest(endpoint, init, refreshedToken, session.locationId);
    if (retried.status === 401 && isRemoteCurrent()) void logoutSession().catch(() => undefined);
    return retried;
  };

  const captureRemoteMutation = () => {
    const captured = { ...session };
    const generation = remoteGeneration.current;
    return {
      session: captured,
      isViewCurrent: () => isViewCurrent() && generation === remoteGeneration.current,
      request: async (endpoint: string, method: string, payload: unknown) => {
        if (!captured.nativeSessionId || !isRemoteCurrent()) throw new UiMessageError("The original Location session or root changed. Pending operations were not sent.");
        // api() belongs to the same captured render. It rechecks identity
        // before the single 401 retry, and never retries a lost response/409.
        return api(endpoint, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      },
    };
  };

  // The REMOTE/API connection slice pulled out of main.tsx ahead of the
  // full Phase 5 extraction (GitHub issue #229) while fixing issue #233
  // (token refresh) -- see useRemoteApiActions.ts for why.
  const {
    activeLocation, hasCapability, locationOnline,
    loadLocations, findSshProfileById,
  } = useRemoteApiActions({
    api, readError, session, setSession,
    managedSessions, locations, setLocations, setLocationsLoading,
    locationsLoadedRef: locationsLoaded, locationRefreshInProgressRef: locationRefreshInProgress,
    sessionIdentity: JSON.stringify([serverUrl(session), session.nativeSessionId, session.userId]),
    onLocationInvalidated: () => {
      // SFTP undo entries belong to their own windows and survive an API Location change.
      setUndoStack((current) => current.filter((entry) => entry.source === "ssh"));
      remoteGeneration.current++;
      treeGeneration.current++;
      setRemotePage(null); setFiles([]); setSelected([]); setSearch(""); setSearching(false); setPath("");
      closeViewer(); setSharePasswordOpen(false); setShareUrl("");
      setFolderTree({ path: "", name: "/", expanded: true, loaded: false, children: [] });
    },
  });

  const directoryPage = async (directory: string, offset: number, folders = false) => {
    const params = new URLSearchParams({
      path: directory, offset: String(offset), limit: "500",
      sort: folders ? "name" : remoteSortKey, order: folders ? "asc" : remoteSortDirection,
      directoriesFirst: String(!folders && remoteDirectoriesFirst),
      directoriesOnly: String(folders),
    });
    const response = await api(`/api/files?${params}`);
    if (!response.ok) throw new Error(await readError(response));
    const data = await response.json() as {
      files: FileItem[]; currentPath?: string;
      pagination?: { hasMore: boolean; offset: number; total: number };
    };
    const page = data.pagination;
    if (!Array.isArray(data.files) || (page && (page.offset !== offset || (page.hasMore && !data.files.length)))) {
      throw new UiMessageError("Invalid directory page. Refresh this folder.");
    }
    return { files: data.files, path: data.currentPath ?? directory, status: response.status,
      next: page?.hasMore ? { offset: offset + data.files.length, total: page.total } : null };
  };

  const loadFiles = async (nextPath = path, append = false, all = false) => {
    if (append && (!remotePage || (listingRequest.current && !all))) return;
    if (!isViewCurrent()) return;
    const generation = ++remoteGeneration.current;
    const isCurrent = () => remoteMounted.current && generation === remoteGeneration.current && currentRemote.current.identity === remoteIdentity;
    const operationId = crypto.randomUUID();
    const started = performance.now();
    writeOperationLog("api_browse", "started", "API Remote", nextPath, JSON.stringify({ operationId, path: nextPath, locationId: session.locationId }), "DEBUG");
    listingRequest.current = generation;
    if (!append) setRemotePage(null);
    try {
      const combined = new Map((append ? files : []).map(item => [item.path, item]));
      let offset = append && remotePage ? remotePage.offset : 0;
      let data;
      do {
        data = await directoryPage(nextPath, offset);
        if (!isCurrent()) return;
        for (const file of data.files) combined.set(file.path, file);
        offset = data.next?.offset ?? 0;
      } while (all && offset);
      const entries = Array.from(combined.values());
      setFiles(entries);
      setRemotePage(data.next);
      if (!append) {
        setPath(data.path);
        setSearching(false);
        selectionAnchorRef.current = null;
        setSelected([]);
        if (fileAreaRef.current) fileAreaRef.current.scrollTop = 0;
      } else if (all) {
        setSelected(Array.from(combined.keys()));
      }
      writeOperationLog("api_browse", "completed", "API Remote", data.path, JSON.stringify({ operationId, path: data.path, fileCount: entries.length, durationMs: Math.round(performance.now() - started), locationId: session.locationId, httpStatus: data.status }), "INFO");
    } catch (error) {
      if (!isCurrent()) return;
      writeOperationLog("api_browse", "failed", "API Remote", nextPath, JSON.stringify({ operationId, path: nextPath, durationMs: Math.round(performance.now() - started), failureType: "browse", errorMessage: describeError(error), locationId: session.locationId }), "ERROR");
      throw error;
    } finally {
      if (listingRequest.current === generation) listingRequest.current = 0;
    }
  };

  const remoteOrder = `${remoteSortKey}:${remoteSortDirection}:${remoteDirectoriesFirst}`;
  const lastRemoteOrder = useRef(remoteOrder);
  useEffect(() => {
    if (lastRemoteOrder.current === remoteOrder) return;
    lastRemoteOrder.current = remoteOrder;
    if (!searching && session.token && session.locationId) void run(() => loadFiles(path));
  }, [remoteOrder]);

  const refreshRemoteFiles = async () => {
    const refreshPath = path;
    const recoveryCountBefore = remoteRecoveryCountRef.current;

    const cacheResponse = await api("/api/files/refresh-cache", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: refreshPath }),
    });
    if (!cacheResponse.ok) throw new Error(await readError(cacheResponse));

    await Promise.all([loadLocations(), loadFiles(refreshPath)]);
    if (remoteRecoveryCountRef.current !== recoveryCountBefore) {
      notify(t("REMOTE reconnected and refreshed."));
    } else {
      notify(t("REMOTE refreshed."));
    }
  };

  const refreshActivePane = () =>
    activePane === "local" ? refreshLocalFiles() : refreshRemoteFiles();

  // Where "up" from `path` should go for the LOCAL pane. Non-elevated
  // sessions can enter other Windows drive roots, but HOME remains the only
  // parent of the relative HOME paths. Elevated sessions can also leave HOME.
  const localParentPath = (path: string): string => getLocalParentPath(path, localHomeAbsolute);
  const showLocalUp = (): boolean => canNavigateLocalUp(localPath, localHomeAbsolute);

  const updateLocalTreeNode = (data: LocalDirectory) => {
    const children = (data.files || [])
      .filter((file) => file.isDirectory)
      .map((file) => ({ path: file.path, name: file.name, expanded: false, loaded: false, children: [] }))
      .sort((left, right) => compareFileNames(left.name, right.name));
    setLocalTrees((trees) =>
      trees.map((tree) => tree.path === data.path
        ? { ...tree, expanded: true, loaded: true, children }
        : tree),
    );
  };

  const applyLocalFiles = (data: LocalDirectory) => {
    const files = data.files || [];
    const fingerprint = files.map((file) => `${file.path}\u0000${file.isDirectory ? "d" : "f"}\u0000${file.size}\u0000${file.modified}`).join("\u0001");
    if (fingerprint !== localFilesFingerprintRef.current) {
      localFilesFingerprintRef.current = fingerprint;
      setLocalFiles(files);
      setLocalSelected((current) => current.filter((item) => files.some((file) => file.path === item)));
    }
    setLocalPath(data.path || "");
    updateLocalTreeNode(data);
  };

  const loadLocalFiles = async (nextPath = localPath) => {
    const generation = ++localRequestGenerationRef.current;
    localTreeCacheRef.current.delete(nextPath);
    const operationId = crypto.randomUUID();
    const started = performance.now();
    writeOperationLog("local_browse", "started", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${nextPath || ""}`, JSON.stringify({ operationId, path: nextPath }), "DEBUG");
    try {
      const data = await invoke<LocalDirectory>("local_list_directory", {
        path: nextPath,
      });
      if (generation !== localRequestGenerationRef.current) return;
      applyLocalFiles(data);
      writeOperationLog("local_browse", "completed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${data.path || nextPath || ""}`, JSON.stringify({ operationId, path: data.path || nextPath, fileCount: data.files?.length || 0, durationMs: Math.round(performance.now() - started) }), "INFO");
    } catch (error) {
      writeOperationLog("local_browse", "failed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${nextPath || ""}`, JSON.stringify({ operationId, path: nextPath, durationMs: Math.round(performance.now() - started), failureType: "list", errorMessage: describeError(error) }), "ERROR");
      throw error;
    }
  };

  const refreshLocalFiles = async () => {
    const generation = ++localRequestGenerationRef.current;
    const operationId = crypto.randomUUID();
    const started = performance.now();
    writeOperationLog("local_browse", "started", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${localPath || ""}`, JSON.stringify({ operationId, path: localPath, action: "refresh" }), "DEBUG");
    try {
      const data = await invoke<LocalDirectory>("local_list_directory", {
        path: localPath,
      });
      if (generation !== localRequestGenerationRef.current) return;
      applyLocalFiles(data);
      writeOperationLog("local_browse", "completed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${data.path || localPath || ""}`, JSON.stringify({ operationId, path: data.path || localPath, fileCount: data.files?.length || 0, durationMs: Math.round(performance.now() - started), action: "refresh" }), "INFO");
    } catch (error) {
      writeOperationLog("local_browse", "failed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${localPath || ""}`, JSON.stringify({ operationId, path: localPath, durationMs: Math.round(performance.now() - started), failureType: "refresh", errorMessage: describeError(error) }), "ERROR");
      throw error;
    }
  };

  const loadLocalTreeChildren = async (treePath: string, force = false) => {
    const cachedChildren = !force ? localTreeCacheRef.current.get(treePath) : undefined;
    if (cachedChildren) {
      setLocalTrees((trees) => trees.map((tree) => updateTreeNode(tree, treePath, (node) => ({ ...node, expanded: true, loaded: true, children: cachedChildren }))));
      return;
    }
    const generation = ++localRequestGenerationRef.current;
    const operationId = crypto.randomUUID();
    const started = performance.now();
    writeOperationLog("local_folder_tree", "started", "LOCAL folder tree", `LOCAL: ~/${treePath || ""}`, JSON.stringify({ operationId, path: treePath }), "DEBUG");
    try {
      const data = await invoke<LocalDirectoryChildren>("local_list_directories", { path: treePath });
      if (generation !== localRequestGenerationRef.current) return;
      const children = (data.directories || [])
        .map((directory) => ({ path: directory.path, name: directory.name, expanded: false, loaded: false, children: [] }))
        .sort((left, right) => compareFileNames(left.name, right.name));
      localTreeCacheRef.current.set(treePath, children);
      setLocalTrees((trees) =>
        trees.map((tree) => updateTreeNode(tree, treePath, (node) => ({ ...node, expanded: true, loaded: true, children }))),
      );
      writeOperationLog("local_folder_tree", "completed", "LOCAL folder tree", `LOCAL: ~/${treePath || ""}`, JSON.stringify({ operationId, path: treePath, fileCount: children.length, durationMs: Math.round(performance.now() - started) }), "INFO");
    } catch (error) {
      // `force` is used for background/prefetch expansion where a failure
      // (e.g. a permission-denied subfolder) is tolerated and the tree node
      // is just left collapsed - but it must still be logged, not silently
      // dropped, so ERROR-level browse failures always show up somewhere.
      writeOperationLog("local_folder_tree", "failed", "LOCAL folder tree", `LOCAL: ~/${treePath || ""}`, JSON.stringify({ operationId, path: treePath, durationMs: Math.round(performance.now() - started), failureType: "tree", errorMessage: describeError(error) }), "ERROR");
      if (!force) throw error instanceof Error ? error : new Error(String(error));
    }
  };


  const toggleLocalFolder = (node: FolderNode) => {
    if (!node.expanded && !node.loaded) {
      void run(() => loadLocalTreeChildren(node.path));
      return;
    }
    setLocalTrees((trees) =>
      trees.map((tree) => updateTreeNode(tree, node.path, (item) => ({ ...item, expanded: !item.expanded }))),
    );
  };


  const loadTreeChildren = async (treePath: string, force = false, offset = 0) => {
    if (!isRemoteCurrent()) return;
    const generation = treeGeneration.current;
    const request = (treeRequests.current.get(treePath) || 0) + 1;
    treeRequests.current.set(treePath, request);
    const isCurrent = () => remoteMounted.current && generation === treeGeneration.current && treeRequests.current.get(treePath) === request && currentRemote.current.identity === remoteIdentity;
    try {
      const data = await directoryPage(treePath, offset, true);
      const childFiles = data.files;
      if (!isCurrent()) return;
      const children = childFiles
        .filter((file: FileItem) => file.isDirectory)
        .map((file: FileItem) => ({
          path: file.path,
          name: file.name,
          expanded: false,
          loaded: false,
          children: [],
        }))
        .sort((left: FolderNode, right: FolderNode) =>
          compareFileNames(left.name, right.name),
        );
      setFolderTree((tree) =>
        updateTreeNode(tree, treePath, (node) => ({
          ...node,
          expanded: offset ? node.expanded : true,
          loaded: true,
          nextOffset: data.next?.offset,
          children: offset ? node.children.concat(children) : children,
        })),
      );
    } catch (error) {
      if (isCurrent() && !force) throw error;
    }
  };

  const toggleFolder = (node: FolderNode) => {
    if (!node.expanded && !node.loaded) {
      void run(() => loadTreeChildren(node.path));
      return;
    }
    setFolderTree((tree) =>
      updateTreeNode(tree, node.path, (item) => ({
        ...item,
        expanded: !item.expanded,
      })),
    );
  };

  // Drag-and-drop UX helpers shared by every scrollable drop target (the
  // Folders tree, the file list, and the LOCAL tree/list) so a user can drag
  // a file to any folder -- including ones currently off-screen or
  // collapsed -- without needing a separate "Move" picker dialog.
  const stopDragAutoScroll = () => {
    if (dragScrollIntervalRef.current !== null) {
      window.clearInterval(dragScrollIntervalRef.current);
      dragScrollIntervalRef.current = null;
    }
  };

  const handleDragAutoScroll = (event: React.DragEvent, container: HTMLElement | null) => {
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const threshold = 48;
    const distanceFromTop = event.clientY - rect.top;
    const distanceFromBottom = rect.bottom - event.clientY;
    stopDragAutoScroll();
    if (distanceFromTop >= 0 && distanceFromTop < threshold) {
      const speed = Math.max(2, (threshold - distanceFromTop) / 2);
      dragScrollIntervalRef.current = window.setInterval(() => {
        container.scrollTop -= speed;
      }, 16);
    } else if (distanceFromBottom >= 0 && distanceFromBottom < threshold) {
      const speed = Math.max(2, (threshold - distanceFromBottom) / 2);
      dragScrollIntervalRef.current = window.setInterval(() => {
        container.scrollTop += speed;
      }, 16);
    }
  };

  const scheduleTreeExpand = (node: FolderNode) => {
    if (node.expanded) return;
    window.clearTimeout(dragExpandTimerRef.current);
    dragExpandTimerRef.current = window.setTimeout(() => toggleFolder(node), 650);
  };

  const scheduleLocalTreeExpand = (node: FolderNode) => {
    if (node.expanded) return;
    window.clearTimeout(dragExpandTimerRef.current);
    dragExpandTimerRef.current = window.setTimeout(() => toggleLocalFolder(node), 650);
  };

  useEffect(() => {
    if (session.token) {
      void loadLocations().catch((error) =>
        setNotice(formatUiError(error, t)),
      );
      const healthTimer = window.setInterval(
        () =>
          void loadLocations().catch((error) =>
            setNotice(formatUiError(error, t)),
          ),
        15000,
      );
      return () => window.clearInterval(healthTimer);
    }
    return undefined;
  }, [session.token]);

  // Keeps the app connected to the API Server for as long as it stays
  // open, instead of waiting for a 401 to happen on some future request
  // (issue #233). Computes the JWT's *real* expiry from its own `exp`
  // claim (decodeJwtExpiryMs) rather than assuming the backend's current
  // 24h default, so this keeps working correctly even if the backend's
  // token lifetime configuration ever changes. Schedules one proactive
  // refresh a few minutes before that real expiry; every successful
  // refresh updates `session.token`, which re-runs this same effect and
  // schedules the next one -- so the chain continues automatically until
  // logout/close. If the expiry can't be determined (decodeJwtExpiryMs
  // returned null) or the user didn't opt into "Save user info", there is
  // nothing safe to proactively refresh with, so this effect does
  // nothing and the 401-triggered path in `api()` remains the only
  // fallback.
  useEffect(() => {
    if (!session.token || !session.saveUserInformation) return undefined;
    const expiryMs = decodeJwtExpiryMs(session.token);
    if (expiryMs === null) return undefined;
    const delayMs = clampRefreshDelayMs(expiryMs - Date.now() - tokenRefreshLeadMs);
    // Guards against the timer's async refresh landing *after* this effect
    // was torn down (for example the user clicked "Sign out" while the
    // silent refresh was already in flight) -- without this flag, that
    // stale refresh's `setSession` call would silently sign the user back
    // in right after they explicitly signed out.
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void refreshTokenOnce().then((refreshedToken) => {
        if (cancelled) return;
        if (!refreshedToken) {
          void logoutSession().catch(() => undefined);
          notify(t("Your session expired. Please sign in again."));
        }
      });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [session.token, session.saveUserInformation]);

  useEffect(() => {
    if (!session.token && !session.localOnly) return undefined;
    void (async () => {
      try {
        await loadLocalFiles("");
      } catch (error) {
        setNotice(formatUiError(error, t));
      }
    })();
    return undefined;
  }, [session.token, session.localOnly]);

  useEffect(() => {
    if (!session.token && !session.localOnly) return undefined;
    void (async () => {
      try {
        const elevated = await invoke<boolean>("is_local_elevated");
        setIsLocalElevated(elevated);
        const roots = await invoke<string[]>("list_local_roots");
        if (elevated) setLocalHomeAbsolute(await invoke<string>("local_home_path"));
        setLocalTrees((trees) => [
          ...trees,
          ...roots
            .filter((root) => !trees.some((tree) => tree.path === root))
            .map((root) => ({ path: root, name: root, expanded: false, loaded: false, children: [] })),
        ]);
      } catch {
        // Not fatal -- the LOCAL pane just stays confined to HOME as usual.
      }
    })();
    return undefined;
  }, [session.token, session.localOnly]);

  useEffect(() => {
    if (session.token && session.locationId) {
      const nextPath = pendingRemotePath ?? "";
      if (pendingRemotePath !== null) setPendingRemotePath(null);
      void loadFiles(nextPath).catch((error) => setNotice(formatUiError(error, t)));
      void loadTreeChildren("").catch((error) => setNotice(formatUiError(error, t)));
    }
  }, [session.nativeSessionId, session.locationId, session.locationRevision]);

  const selectLocation = (locationId: string) => {
    remoteGeneration.current++; treeGeneration.current++;
    setRemotePage(null); setFiles([]); closeViewer(); setSharePasswordOpen(false); setShareUrl("");
    writeOperationLog("location", "selected", session.locationId || "none", locationId || "none", "Location selected.", "INFO");
    setPath("");
    setSelected([]);
    setSearch("");
    setSearching(false);
    setPathBeforeSearch("");
    setFolderTree({
      path: "",
      name: "/",
      expanded: true,
      loaded: false,
      children: [],
    });
    if (locationId === session.locationId) {
      // The Location effect does not run when its identifier is unchanged.
      void run(async () => {
        await Promise.all([loadFiles(""), loadTreeChildren("", true)]);
      });
      return;
    }
    setSession((current) => ({ ...current, locationId, locationRevision: locations.find((location) => location.id === locationId)?.revision }));
  };

  const run = async (action: () => Promise<void>) => {
    const generation = ++runGeneration.current;
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch (error) {
      if (generation === runGeneration.current && isViewCurrent()) setNotice(formatUiError(error, t));
    } finally {
      if (generation === runGeneration.current && remoteMounted.current) setBusy(false);
    }
  };

  const notify = (message: string, duration = 4000) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(message);
    if (duration > 0)
      noticeTimer.current = window.setTimeout(() => setNotice(""), duration);
  };

  const stopPaneResize = () => {
    paneResizeRef.current = null;
    window.removeEventListener("pointermove", resizePane);
    window.removeEventListener("pointerup", stopPaneResize);
  };
  const resizePane = (event: PointerEvent) => {
    const start = paneResizeRef.current;
    if (!start) return;
    const maxWidth = Math.min(720, window.innerWidth - 300);
    const nextWidth = Math.max(220, Math.min(maxWidth, start.startWidth + (event.clientX - start.startX)));
    setFolderPaneWidth(nextWidth);
  };
  const beginPaneResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    paneResizeRef.current = { startX: event.clientX, startWidth: folderPaneWidth };
    window.addEventListener("pointermove", resizePane);
    window.addEventListener("pointerup", stopPaneResize);
  };

  const stopLocalTreeResize = () => {
    localTreeResizeRef.current = null;
    window.removeEventListener("pointermove", resizeLocalTree);
    window.removeEventListener("pointerup", stopLocalTreeResize);
  };
  const resizeLocalTree = (event: PointerEvent) => {
    const start = localTreeResizeRef.current;
    if (!start) return;
    setLocalTreeWidth(
      Math.max(80, Math.min(Math.max(160, viewport.width / 2 - 160), start.startWidth + (event.clientX - start.startX))),
    );
  };
  const beginLocalTreeResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    localTreeResizeRef.current = { startX: event.clientX, startWidth: localTreeWidth };
    window.addEventListener("pointermove", resizeLocalTree);
    window.addEventListener("pointerup", stopLocalTreeResize);
  };

  const stopColumnResize = () => {
    columnResizeRef.current = null;
    window.removeEventListener("pointermove", resizeColumn);
    window.removeEventListener("pointerup", stopColumnResize);
  };
  const resizeColumn = (event: PointerEvent) => {
    const start = columnResizeRef.current;
    const area = fileAreaRef.current;
    if (!start || !area) return;
    const delta = ((event.clientX - start.startX) / area.clientWidth) * 100;
    const next = Math.max(12, Math.min(70, start.startWidth + delta));
    setColumnWidths((current) => {
      const otherTotal = Object.entries(current)
        .filter(([key]) => key !== start.key)
        .reduce((total, [, width]) => total + width, 0);
      if (next + otherTotal > 96) return current;
      return { ...current, [start.key]: next };
    });
  };
  const beginColumnResize = (
    key: ColumnKey,
    event: React.PointerEvent<HTMLSpanElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    columnResizeRef.current = {
      key,
      startX: event.clientX,
      startWidth: columnWidths[key],
    };
    window.addEventListener("pointermove", resizeColumn);
    window.addEventListener("pointerup", stopColumnResize);
  };

  const {
    saveWorkspaceName,
    openWorkspaceNameDialog,
    removeSession,
    openSessionsModal,
    startNewWorkspace,
    startNewSshEntry,
    openAddSshEntryDialog,
    openEditSshEntryDialog,
    saveSshEntry,
    forgetSshPassword,
    removeSshEntry,
    removeSshEntryDirect,
    emptyRestEntry,
    openAddRestEntryDialog,
    openEditRestEntryDialog,
    isEditingRestEntry,
    saveRestEntry,
    removeRestEntry,
    removeRestEntryDirect,
    emptyVncEntry,
    openAddVncEntryDialog,
    openEditVncEntryDialog,
    isEditingVncEntry,
    vncEndpointParts,
    vncUsernameParts,
    saveVncEntry,
    forgetVncPassword,
    removeVncEntry,
    removeVncEntryDirect,
    installVncSshKey,
    selectRestWorkspace,
    activeManagedWorkspace,
    restWorkspace,
    ensureRestWorkspaceId,
  } = useSessionsActions({
    run, notify, setNotice,
    managedSessions, setManagedSessions,
    workspaceSessionId, setWorkspaceSessionId,
    sessionNameDraft, setSessionNameDraft,
    setSessionFormError, setLastSavedSessionId,
    setWorkspaceNameDialogOpen, setSessionsOpen,
    sshProfiles, setSshProfiles,
    sshProfileId, setSshProfileId,
    selectedSshEntryId, setSelectedSshEntryId,
    sshProfileDraft, setSshProfileDraft,
    setSshPasswordSaved,
    setSshEntrySaving,
    sshEntryDraftId, setSshEntryDraftId,
    setSshEntryDialogOpen,
    restEntryDraft, setRestEntryDraft, setRestEntryDialogOpen,
    activeRestEntryId, setActiveRestEntryId,
    vncEntryDraft, setVncEntryDraft, setVncEntryDialogOpen, setVncEntryModalTab,
    vncEntryPasswordDraft, setVncEntryPasswordDraft,
    vncEntryPasswordSaved, setVncEntryPasswordSaved, setVncEntryPasswordSaving,
    activeVncEntryId, setActiveVncEntryId,
    hostSshPasswordDraft, setHostSshPasswordDraft, hostSshPasswordSaved, setHostSshPasswordSaved,
    onVncEntrySaved: (entryId) => {
      if (vncPasswordResumeEntryId === entryId) {
        setVncPasswordResumeEntryId("");
        setVncPasswordSavedResumeEntryId(entryId);
        setSessionsOpen(false);
      }
    },
  });

  const beginVncEntryLogin = async (workspaceId: string, entryId: string) => {
    if (!desktopSettings.proxmoxVncModeEnabled) return;
    const workspace = managedSessions.find((item) => item.id === workspaceId);
    const entry = workspace?.proxmoxVncEntries.find((item) => item.id === entryId);
    if (!workspace || !entry) {
      setNotice(t("The selected Proxmox VNC entry is no longer available."));
      return;
    }
    setWorkspaceSessionId(workspace.id);
    setActiveVncEntryId(entry.id);
    const openPicker = () => paneOpenWindowRef.current(vncPickerWindowId(entry.id));
    const currentSession = vncAuthSessions[entry.id];
    if (currentSession && vncVmLists[entry.id]) {
      setVncPickerEntryIds((current) => current.includes(entry.id) ? current : [...current, entry.id]);
      openPicker();
      return;
    }
    if (vncLoginPendingRef.current.has(entry.id)) return;

    const nativeEntry = { ...entry, guestType: entry.guestType, ignoreTlsErrors: entry.ignoreTlsErrors };
    vncLoginPendingRef.current.add(entry.id);
    setVncPickerLoading((current) => ({ ...current, [entry.id]: true }));
    setVncPickerErrors((current) => ({ ...current, [entry.id]: "" }));
    try {
      const { loginProxmoxVncEntry } = await import("./features/vnc/VncWorkspaceController");
      const result = await loginProxmoxVncEntry(nativeEntry, {
        loadPassword: async (targetEntryId) => {
          const password = await invoke<string | null>("proxmox_load_secret", { entryId: targetEntryId, kind: "password" }).catch(() => null);
          if (password) {
            setVncPickerEntryIds((current) => current.includes(entry.id) ? current : [...current, entry.id]);
            openPicker();
          }
          return password;
        },
        login: (targetEntry, password) => invoke<string>("proxmox_login", { entry: targetEntry, password }),
        listVms: (targetEntry, sessionId) => invoke<ProxmoxVmSummary[]>("proxmox_list_vms_session", { entry: targetEntry, sessionId }),
        logout: (sessionId) => invoke("proxmox_logout", { sessionId }),
      });
      if (!desktopSettings.proxmoxVncModeEnabled || !managedSessionsRef.current.some((item) => item.proxmoxVncEntries.some((candidate) => candidate.id === entry.id))) {
        if (result.kind === "ready") await invoke("proxmox_logout", { sessionId: result.sessionId }).catch(() => undefined);
        return;
      }
      if (result.kind === "missing-password") {
        setVncPasswordResumeEntryId(entry.id);
        void openSessionsModal(workspace.id);
        openEditVncEntryDialog(workspace.id, entry);
        return;
      }
      setVncAuthSessions((current) => ({ ...current, [entry.id]: result.sessionId }));
      setVncVmLists((current) => ({ ...current, [entry.id]: result.vms }));
      setVncPickerEntryIds((current) => current.includes(entry.id) ? current : [...current, entry.id]);
      openPicker();
    } catch (loginError) {
      setVncPickerErrors((current) => ({ ...current, [entry.id]: loginError instanceof Error ? loginError.message : String(loginError) }));
    } finally {
      vncLoginPendingRef.current.delete(entry.id);
      setVncPickerLoading((current) => ({ ...current, [entry.id]: false }));
    }
  };

  useEffect(() => {
    if (!vncPasswordSavedResumeEntryId) return;
    const owner = managedSessionsRef.current.find((workspace) => workspace.proxmoxVncEntries.some((entry) => entry.id === vncPasswordSavedResumeEntryId));
    if (owner) void beginVncEntryLogin(owner.id, vncPasswordSavedResumeEntryId);
    setVncPasswordSavedResumeEntryId("");
    // The saved password is loaded again from the credential store by the login routine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vncPasswordSavedResumeEntryId]);

  const logoutVncEntry = async (entryId: string) => {
    const sessionId = vncAuthSessions[entryId];
    setVncAuthSessions((current) => { const next = { ...current }; delete next[entryId]; return next; });
    setVncVmLists((current) => { const next = { ...current }; delete next[entryId]; return next; });
    setVncPickerEntryIds((current) => current.filter((id) => id !== entryId));
    setVncScreenSessions((current) => Object.fromEntries(Object.entries(current).filter(([, screen]) => screen.entry?.id !== entryId)));
    setVncFileBrowsers((current) => Object.fromEntries(Object.entries(current).filter(([screenId]) => vncScreenSessions[screenId]?.entry?.id !== entryId)));
    if (sessionId) await invoke("proxmox_logout", { sessionId }).catch(() => undefined);
  };

  const openDirectVncSetup = () => paneOpenWindowRef.current(vncPickerWindowId("direct"));
  const startDirectVnc = (host: string, port: number) => {
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return;
    const id = crypto.randomUUID();
    setVncScreenSessions((current) => ({ ...current, [id]: { id, workspaceId: "direct", entry: null, vms: [], directHost: host, directPort: port } }));
    paneOpenWindowRef.current(vncScreenWindowId(id));
  };

  const openVncScreen = (entryId: string, vm: ProxmoxVmSummary) => {
    const workspace = managedSessions.find((item) => item.proxmoxVncEntries.some((entry) => entry.id === entryId));
    const entry = workspace?.proxmoxVncEntries.find((item) => item.id === entryId);
    const sessionId = vncAuthSessions[entryId];
    if (!entry || !workspace || !sessionId) {
      setVncPickerErrors((current) => ({ ...current, [entryId]: "The Proxmox login expired. Select this Entry again to reconnect." }));
      return;
    }
    const selectedEntry = { ...entry, node: vm.node, vmid: vm.vmid, guestType: vm.guestType as "qemu" | "lxc" };
    setManagedSessions((current) => current.map((item) => item.id !== workspace.id ? item : {
      ...item,
      proxmoxVncEntries: item.proxmoxVncEntries.map((candidate) => candidate.id === entryId ? selectedEntry : candidate),
    }));
    // Every Connect action gets its own screen id, including repeated Connects
    // to the same VM, so noVNC and Files state never share a window instance.
    const id = crypto.randomUUID();
    setVncScreenSessions((current) => ({ ...current, [id]: { id, workspaceId: workspace.id, entry: selectedEntry, proxmoxSessionId: sessionId, vms: vncVmLists[entryId] || [], vm } }));
    paneOpenWindowRef.current(vncScreenWindowId(id));
  };

  const updateVncPickerEntry = (workspaceId: string, entryId: string, updates: Partial<ProxmoxVncEntry>) => {
    setManagedSessions((current) => current.map((item) => item.id !== workspaceId ? item : {
      ...item,
      proxmoxVncEntries: item.proxmoxVncEntries.map((candidate) => candidate.id === entryId ? { ...candidate, ...updates } : candidate),
    }));
    if (Object.hasOwn(updates, "vmSshProfiles")) {
      setVncScreenSessions((current) => Object.fromEntries(Object.entries(current).map(([screenId, screen]) => [
        screenId,
        screen.entry?.id === entryId ? { ...screen, entry: { ...screen.entry, vmSshProfiles: updates.vmSshProfiles } } : screen,
      ])));
    }
  };

  const updateVncFileTransfer = useCallback((sessionId: string, fileBrowser: FileBrowserProps | null) => {
    setVncFileBrowsers((current) => {
      if (!fileBrowser) {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      }
      const previous = current[sessionId];
      if (previous
        && previous.visible === fileBrowser.visible
        && previous.hasRoute === fileBrowser.hasRoute
        && previous.loading === fileBrowser.loading
        && previous.mode === fileBrowser.mode
        && previous.modeLabel === fileBrowser.modeLabel
        && previous.guestIp === fileBrowser.guestIp
        && previous.filesReady === fileBrowser.filesReady
        && previous.path === fileBrowser.path
        && previous.files === fileBrowser.files
        && previous.filesLoading === fileBrowser.filesLoading
        && previous.filesError === fileBrowser.filesError
        && previous.transferError === fileBrowser.transferError
        && previous.canTryHostJump === fileBrowser.canTryHostJump
        && previous.selectedPaths === fileBrowser.selectedPaths
        && previous.queue === fileBrowser.queue) return current;
      return { ...current, [sessionId]: fileBrowser };
    });
  }, []);

  const vncEntryIdentityKey = managedSessions.map((workspace) => workspace.proxmoxVncEntries.map((entry) => entry.id).join(",")).join("|");
  useEffect(() => {
    if (!desktopSettings.proxmoxVncModeEnabled) {
      vncLoginPendingRef.current.clear();
      Object.values(vncAuthSessions).forEach((sessionId) => { void invoke("proxmox_logout", { sessionId }).catch(() => undefined); });
      setVncAuthSessions({});
      setVncVmLists({});
      setVncPickerEntryIds([]);
      setVncScreenSessions({});
      setVncFileBrowsers({});
      return;
    }
    const liveEntryIds = new Set(managedSessions.flatMap((workspace) => workspace.proxmoxVncEntries.map((entry) => entry.id)));
    for (const entryId of vncLoginPendingRef.current) {
      if (!liveEntryIds.has(entryId)) vncLoginPendingRef.current.delete(entryId);
    }
    for (const [entryId, sessionId] of Object.entries(vncAuthSessions)) {
      if (!liveEntryIds.has(entryId)) void invoke("proxmox_logout", { sessionId }).catch(() => undefined);
    }
    setVncAuthSessions((current) => Object.fromEntries(Object.entries(current).filter(([entryId]) => liveEntryIds.has(entryId))));
    setVncVmLists((current) => Object.fromEntries(Object.entries(current).filter(([entryId]) => liveEntryIds.has(entryId))));
    setVncPickerEntryIds((current) => current.filter((entryId) => liveEntryIds.has(entryId)));
    setVncScreenSessions((current) => Object.fromEntries(Object.entries(current).filter(([, screen]) => !screen.entry || liveEntryIds.has(screen.entry.id))));
    setVncFileBrowsers((current) => Object.fromEntries(Object.entries(current).filter(([sessionId]) => {
      const screen = vncScreenSessions[sessionId];
      return Boolean(screen && (!screen.entry || liveEntryIds.has(screen.entry.id)));
    })));
    // Entry removal logs out and removes its picker and screen panes; editing does not reset sessions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vncEntryIdentityKey, desktopSettings.proxmoxVncModeEnabled]);

  const openSshEntryInNewWindow = async (workspaceId: string, entryId: string) => {
    const workspace = managedSessions.find((item) => item.id === workspaceId);
    const entry = workspace?.sshEntries.find((item) => item.id === entryId);
    if (!entry) {
      setNotice(t("The selected SSH entry is no longer available."));
      return;
    }
    const title = entry.name || `${entry.username}@${entry.host}`;
    const profile = {
      id: entry.id,
      name: entry.name,
      host: entry.host,
      port: entry.port,
      username: entry.username,
      privateKeyPath: entry.privateKeyPath || null,
    };
    const label = `${SSH_POPUP_PREFIX}${entry.id}-${crypto.randomUUID()}`;
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ sshPopup: "1", title, profile: JSON.stringify(profile) }).toString();
    url.hash = "";
    const popup = new WebviewWindow(label, {
      url: url.toString(),
      title,
      width: 1000,
      height: 640,
      minWidth: 640,
      minHeight: 360,
      resizable: true,
      center: true,
    });
    trackSshPopup(popup, { label, title, entryId: entry.id });
    popup.once("tauri://error", (event) => {
      setNotice(t("Unable to open SSH terminal window: {{error}}", { error: String(event.payload) }));
    });
  };

  const openLocalTerminal = (kind: LocalTerminalKind) => {
    const label = kind === "windowsTerminal" ? "Windows Terminal" : "Command Prompt";
    void run(async () => {
      await invoke("open_local_terminal", { kind });
      notify(t("{{label}} opened in C:\\", { label }));
    });
  };

  const operationIds = useRef(new Map<string, { id: string; lastAt: number; startedAt: number }>());
  const writeOperationLog = (operation: string, status: string, sourceLabel: string, destinationLabel: string, detail: string, level: DesktopSettings["operationLogLevel"] = "INFO") => {
    if (!desktopSettings.operationLogEnabled) return;
    const levels = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
    const lifecycleKey = `${operation}|${sourceLabel}|${destinationLabel}`;
    const now = Date.now();
    const previous = operationIds.current.get(lifecycleKey);
    const operationId = previous && now - previous.lastAt < 60_000 ? previous.id : crypto.randomUUID();
    const startedAt = previous && now - previous.lastAt < 60_000 ? previous.startedAt : now;
    operationIds.current.set(lifecycleKey, { id: operationId, lastAt: now, startedAt });
    if (levels[level] < levels[desktopSettings.operationLogLevel]) return;
    const structuredDetail = (() => {
      try {
        const parsed = JSON.parse(detail) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      } catch {
        return {};
      }
    })();
    const errorMessage = typeof structuredDetail.errorMessage === "string"
      ? structuredDetail.errorMessage
      : level === "ERROR" ? detail : undefined;
    const isFailure = level === "ERROR" || ["failed", "retry_exhausted", "save_failed"].includes(status);
    const itemCount = detail.match(/(\d+)\s+(?:item|file)s?/i)?.[1];
    const completedCount = detail.match(/(?:moved|uploaded|downloaded|deleted|extracted|created)\s+(\d+)\s+(?:item|file|folder)/i)?.[1];
    const archiveFormat = detail.match(/\b(zip|tar\.gz|tgz)\b/i)?.[1]?.toLowerCase();
    const archiveName = detail.match(/(?:created|extracted)\s+([^\s.]+(?:\.[a-z0-9.]+)?)/i)?.[1];
    const sourceType = /\b(local|ssh|remote|api)\b/i.exec(sourceLabel)?.[1]?.toUpperCase();
    const destinationType = /\b(local|ssh|remote|api|external)\b/i.exec(destinationLabel)?.[1]?.toUpperCase();
    void invoke("append_structured_operation_log", {
      level,
      mode: "desktop",
      operation,
      event: status,
      status,
      source: sourceLabel,
      destination: destinationLabel,
      detail,
      ...structuredDetail,
      timestamp: new Date().toISOString(),
      operationId: structuredDetail.operationId || operationId,
      correlationId: crypto.randomUUID(),
      ...(errorMessage ? { errorMessage } : {}),
      ...(structuredDetail.sourcePath === undefined ? { sourcePath: sourceLabel } : {}),
      ...(structuredDetail.destinationPath === undefined ? { destinationPath: destinationLabel } : {}),
      ...(itemCount && structuredDetail.itemCount === undefined ? { itemCount: Number(itemCount) } : {}),
      ...(completedCount && structuredDetail.completedCount === undefined ? { completedCount: Number(completedCount) } : {}),
      ...(["move", "rename", "undo"].includes(operation) ? { oldPath: structuredDetail.oldPath || sourceLabel, newPath: structuredDetail.newPath || destinationLabel } : {}),
      ...(sourceType && structuredDetail.sourceType === undefined ? { sourceType } : {}),
      ...(destinationType && structuredDetail.destinationType === undefined ? { destinationType } : {}),
      ...(archiveFormat && structuredDetail.archiveFormat === undefined ? { archiveFormat } : {}),
      ...(["compress", "extract"].includes(operation) ? { archiveName: structuredDetail.archiveName || archiveName || destinationLabel, collisionAttempt: structuredDetail.collisionAttempt ?? 0 } : {}),
      ...(["completed", "failed", "cancelled", "retry_exhausted", "save_failed"].includes(status) && structuredDetail.durationMs === undefined ? { durationMs: now - startedAt } : {}),
      ...(isFailure && !structuredDetail.failureType ? { failureType: "operation_failed" } : {}),
      ...(isFailure && !structuredDetail.errorCategory ? { errorCategory: "unknown" } : {}),
      ...(isFailure && structuredDetail.recoverable === undefined ? { recoverable: false } : {}),
      ...(isFailure && structuredDetail.needsUserAction === undefined ? { needsUserAction: true } : {}),
    }).catch((error) => console.error("Operation log write failed", error));
  };
  // Every file-mutating action below should log both how it finished, success
  // or failure -- an on-screen `notify`/error banner disappears after a few
  // seconds and is gone for good, so without a persisted log entry a failure
  // (e.g. "builder error") leaves no trace to diagnose after the fact.


  const refreshStorageInfo = () => {
    void run(async () => {
      const info = await invoke<OperationStorageInfo>("operation_storage_info");
      setStorageInfo(info);
    });
  };

  const clearHistory = () => {
    if (!window.confirm(t("Clear undo history? This removes only the saved undo records and cannot be undone."))) return;
    void run(async () => {
      await invoke("clear_operation_history");
      refreshStorageInfo();
      notify(t("Undo history cleared."));
    });
  };

  const clearLogs = () => {
    if (!window.confirm(t("Clear operation logs? This removes only nFterm operation logs, not user files or transfer staging data."))) return;
    void run(async () => {
      await invoke("clear_operation_logs");
      refreshStorageInfo();
      notify(t("Operation logs cleared."));
    });
  };

  const toggleSort = (
    column: ColumnKey,
    currentKey: SortKey,
    setKey: React.Dispatch<React.SetStateAction<SortKey>>,
    setDirection: React.Dispatch<React.SetStateAction<SortDirection>>,
    currentDirection: SortDirection,
  ) => {
    if (currentKey === column) {
      setDirection(currentDirection === "asc" ? "desc" : "asc");
      return;
    }
    setKey(column);
    setDirection("asc");
  };

  // Memoized because this component re-renders on every unrelated state
  // change (any input, timer, or resize touching its many other `useState`
  // hooks); without this, a large directory listing would pay for a full
  // array copy + O(n log n) sort on every one of those renders instead of
  // only when the files/sort key/direction/directories-first setting
  // actually changed.
  const sortedFiles = useMemo(
    () => searching ? sortFileItems(files, remoteSortKey, remoteSortDirection, remoteDirectoriesFirst) : files,
    [files, searching, remoteSortKey, remoteSortDirection, remoteDirectoriesFirst],
  );
  const sortedLocalFiles = useMemo(
    () => sortFileItems(localFiles, localSortKey, localSortDirection, localDirectoriesFirst),
    [localFiles, localSortKey, localSortDirection, localDirectoriesFirst],
  );
  const selectedPaths = useMemo(() => new Set(selected), [selected]);
  const selectedItems = useMemo(() => files.filter(file => selectedPaths.has(file.path)), [files, selectedPaths]);
  const localSelectedItems = localFiles.filter((file) => localSelected.includes(file.path));
  const activeTransferQueue = selectActiveQueueItems(transferQueue);
  const transferHistory = selectQueueHistory(transferQueue);
  // Undo entries the toolbars of the Local / API Remote windows act on; SFTP
  // entries ("ssh") belong to their SFTP window.
  const ownUndoStack = undoStack.filter((entry) => entry.source !== "ssh");
  // Whether the REMOTE file list should show an in-list "../" entry to go up
  // one level, mirroring LOCAL's own in-list ".." row instead of a separate
  // toolbar button. API-backed Locations use "" as their root.
  const showRemoteUp = Boolean(path);

  // Each open SFTP window registers a refresh callback here so the transfer
  // queue can reload the folder an upload just finished writing to.
  const sftpRefreshRef = useRef(new Map<string, (folder: string) => void>());
  const registerSftpRefresh = useCallback((entryId: string, refresh: ((folder: string) => void) | null) => {
    if (refresh) sftpRefreshRef.current.set(entryId, refresh);
    else sftpRefreshRef.current.delete(entryId);
  }, []);
  const refreshSftpWindow = (entryId: string, folder: string) => sftpRefreshRef.current.get(entryId)?.(folder);

  const {
    updateQueueItem,
    updateQueueProgress,
    isQueueItemCancelled,
    cancelQueueItem,
    removeQueueItem,
    clearQueueHistory,
    clearQueueStatus,
    clearFinishedQueue,
    executeQueuedSshUpload,
    executeQueuedUpload,
    executeQueuedDownload,
    executeQueuedDownloadSet,
    executeQueuedSshDownload,
    runQueuedSshUpload,
    runQueuedUpload,
    runQueuedDownload,
    runQueuedDownloadSet,
    runQueuedSshDownload,
    retryDesktopQueueItem,
    renderDesktopQueueItem,
    enqueueQueueDownload,
    enqueueDownload,
    enqueueSshDownload,
    enqueueBrowserUpload,
    download,
    downloadToCurrentLocalFolder,
  } = useTransferQueueActions({
    run, notify, setNotice, api, readError,
    session,
    serverUrl: () => serverUrl(session),
    writeOperationLog, describeError,
    path, localPath, loadFiles,
    activeLocationDisplayName: activeLocation?.displayName,
    activeManagedWorkspaceName: activeManagedWorkspace?.name,
    findSshProfileById, refreshSftpWindow, selectedItems,
    transferQueue, setTransferQueue, queueStoreRef,
    setQueueOpen, archiveFormatOpen, setArchiveFormatOpen, setArchiveFormatDraft,
    queueProgressSamplesRef, latestQueueProgressRef, queueCompletionHandlersRef,
    cancelledQueueItemsRef, queueSchedulerRef,
  });

  const toggle = (file: FileItem, checked: boolean) => {
    setActivePane("remote");
    selectionAnchorRef.current = file.path;
    setSelected((current) =>
      checked
        ? [...new Set([...current, file.path])]
        : current.filter((value) => value !== file.path),
    );
  };

  const selectFile = (file: FileItem, event: React.MouseEvent) => {
    setActivePane("remote");
    const index = sortedFiles.findIndex((item) => item.path === file.path);
    const anchorIndex = selectionAnchorRef.current
      ? sortedFiles.findIndex((item) => item.path === selectionAnchorRef.current)
      : -1;
    if (event.shiftKey && anchorIndex >= 0 && index >= 0) {
      const start = Math.min(anchorIndex, index);
      const end = Math.max(anchorIndex, index);
      setSelected(sortedFiles.slice(start, end + 1).map((item) => item.path));
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      selectionAnchorRef.current = file.path;
      setSelected((current) => current.includes(file.path)
        ? current.filter((value) => value !== file.path)
        : [...current, file.path]);
      return;
    }
    selectionAnchorRef.current = file.path;
    setSelected([file.path]);
  };

  // Mirrors `selectFile` above (Shift range-select, Ctrl/Cmd toggle
  // multi-select) for the LOCAL file list, which previously had no
  // multi-select at all -- every click replaced the whole selection with a
  // single item, so more than one LOCAL file could only ever be selected
  // via the "Select all" button.
  const selectLocalFile = (file: FileItem, event: React.MouseEvent) => {
    setActivePane("local");
    const index = sortedLocalFiles.findIndex((item) => item.path === file.path);
    const anchorIndex = localSelectionAnchorRef.current
      ? sortedLocalFiles.findIndex((item) => item.path === localSelectionAnchorRef.current)
      : -1;
    if (event.shiftKey && anchorIndex >= 0 && index >= 0) {
      const start = Math.min(anchorIndex, index);
      const end = Math.max(anchorIndex, index);
      setLocalSelected(sortedLocalFiles.slice(start, end + 1).map((item) => item.path));
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      localSelectionAnchorRef.current = file.path;
      setLocalSelected((current) => current.includes(file.path)
        ? current.filter((value) => value !== file.path)
        : [...current, file.path]);
      return;
    }
    localSelectionAnchorRef.current = file.path;
    setLocalSelected([file.path]);
  };

  // Rubber-band ("marquee") multi-select: click-drag on empty space inside
  // a file list/grid draws a selection box and selects every item it
  // intersects, mirroring the click-based Shift/Ctrl multi-select above.
  // Deliberately ignores clicks that start on an item, a button, or a
  // resize handle so it never fights with the existing row/tile
  // `draggable` HTML5 drag-and-drop.
  const beginMarqueeSelect = (
    event: React.MouseEvent,
    pane: "local" | "remote",
    container: HTMLElement | null,
  ) => {
    if (event.button !== 0 || !container) return;
    const target = event.target as HTMLElement;
    if (
      target.closest(
        ".file-row, .file-tile, .local-file, .file-table th, button, input, a, .column-resize-handle, .pane-resize-handle",
      )
    )
      return;
    // Without this, dragging from empty space also starts the browser's
    // native text/drag selection (since the mousedown lands on a text node
    // inside a row/header), highlighting filenames underneath the marquee
    // box instead of just drawing it. The CSS `user-select: none` on
    // .file-table/.file-grid/.local-file-list (see styles/layout/context-menu.css)
    // covers clicks that land exactly on text; this covers the drag itself.
    event.preventDefault();
    setActivePane(pane);
    const additive = event.ctrlKey || event.metaKey;
    if (!additive) {
      if (pane === "local") {
        localSelectionAnchorRef.current = null;
        setLocalSelected([]);
      } else {
        selectionAnchorRef.current = null;
        setSelected([]);
      }
    }
    marqueeStateRef.current = {
      pane,
      startX: event.clientX,
      startY: event.clientY,
      additive,
      baseSelection: additive ? (pane === "local" ? localSelected : selected) : [],
      container,
    };
    setMarqueeRect({ left: event.clientX, top: event.clientY, width: 0, height: 0 });
  };

  useEffect(() => {
    const intersects = (a: DOMRect, b: { left: number; top: number; right: number; bottom: number }) =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    const handleMove = (event: MouseEvent) => {
      const state = marqueeStateRef.current;
      if (!state) return;
      const left = Math.min(state.startX, event.clientX);
      const top = Math.min(state.startY, event.clientY);
      const right = Math.max(state.startX, event.clientX);
      const bottom = Math.max(state.startY, event.clientY);
      setMarqueeRect({ left, top, width: right - left, height: bottom - top });
      const box = { left, top, right, bottom };
      const nodes = state.container.querySelectorAll<HTMLElement>("[data-path]");
      const hit: string[] = [];
      nodes.forEach((node) => {
        const path = node.getAttribute("data-path");
        if (path && intersects(node.getBoundingClientRect(), box)) hit.push(path);
      });
      const next = state.additive
        ? [...new Set([...state.baseSelection, ...hit])]
        : hit;
      if (state.pane === "local") setLocalSelected(next);
      else setSelected(next);
    };

    const handleUp = () => {
      if (!marqueeStateRef.current) return;
      marqueeStateRef.current = null;
      setMarqueeRect(null);
    };

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
    };
  }, []);

  const canSearchRemote = Boolean(session.token && session.locationId);

  const searchFiles = () => {
    if (!canSearchRemote) return;
    const generation = ++remoteGeneration.current;
    return run(async () => {
      try {
        const query = search.trim().toLocaleLowerCase();
        if (!query) {
          if (searching) await loadFiles(pathBeforeSearch);
          return;
        }
        if (!searching) setPathBeforeSearch(path);
        const response = await api(
          `/api/files/search?query=${encodeURIComponent(query)}`,
        );
        const data = await response.json();
        if (!isViewCurrent() || generation !== remoteGeneration.current) return;
        if (!response.ok || data.indexing)
          throw new Error(data.message || "Search is not available yet.");
        setFiles(
          (data.files || []).filter((file: FileItem) => file.name && file.path),
        );
        setRemotePage(null);
        setSearching(true);
        setSelected([]);
      } catch (error) {
        if (isViewCurrent() && generation === remoteGeneration.current) throw error;
      }
    });
  };

  const clearSearch = () => {
    remoteGeneration.current++;
    setSearch("");
    if (searching) void run(() => loadFiles(pathBeforeSearch));
  };

  const renderSearchControl = () => (
    <div className="search-control">
      <input
        className="search"
        value={search}
        onChange={(event) => { remoteGeneration.current++; setSearch(event.target.value); }}
        onKeyDown={(event) => {
          if (event.key === "Enter") searchFiles();
          if (event.key === "Escape") clearSearch();
        }}
        placeholder={t("Search files")}
      />
      {(search || searching) && (
        <button className="clear-search" onClick={clearSearch} aria-label={t("Clear search")}>
          <CloseIcon size={12} />
        </button>
      )}
    </div>
  );


  // An SFTP-origin drag may also be released on the API Remote window: it is
  // accepted for dragover so the drop can explain that SFTP <-> API transfers
  // need a manual download + upload (see moveItems).
  const canDropOnRemote = (destination: string) =>
    dragSource === "local"
      ? Boolean(dragItems.length && session.locationId)
      : dragSource === "remote" && (dragEntryId !== "" || isValidMoveTarget(dragItems, destination));

  // Whether the current drag may be released on LOCAL. A drag that started in
  // an SFTP window can always be downloaded (SFTP); an API Remote drag only if
  // it's online and the active Location grants read access.
  const canDragRemoteToLocal = dragEntryId !== "" || (locationOnline && hasCapability("read"));
  // Mirror of the above for the opposite direction (LOCAL -> API REMOTE
  // upload), used to gate drag-over/drop-target feedback consistently with
  // `canDropOnRemote`'s own "local" branch.
  const canDragLocalToRemote = Boolean(session.locationId);

  // Undo history is intentionally limited to operations that can be reliably
  // and verifiably reversed: rename and move (a move is just a rename that
  // also changes the parent folder). There is no remote Trash, so delete is
  // never recorded here -- the delete confirmation dialog makes that explicit
  // to the user instead.
  const MAX_UNDO_ENTRIES = 20;

  const recordUndoEntry = (entry: Omit<UndoEntry, "id">) => {
    if (!desktopSettings.undoHistoryEnabled) return;
    const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`;
    if (entry.source === "api" && !isRemoteCurrent()) return;
    setUndoStack((current) => [...current, { ...entry, id, ...(entry.source === "api" ? { context: remoteIdentity } : {}) }].slice(-MAX_UNDO_ENTRIES));
  };

  const recordUndoableRename = (options: { source: "api" | "ssh" | "local"; locationId?: string; entryId?: string; oldPath: string; newPath: string }) =>
    recordUndoEntry({
      description: `Rename ${options.oldPath.split("/").pop()} back to ${options.newPath.split("/").pop()}`,
      ...options,
    });

  const recordUndoableMove = (options: { source: "api" | "ssh" | "local"; locationId?: string; entryId?: string; oldPath: string; newPath: string }) =>
    recordUndoEntry({
      description: `Move ${options.newPath} back to ${options.oldPath}`,
      ...options,
    });

  const undoLastOperation = () =>
    run(async () => {
      // SFTP operations are undone from the window they happened in.
      const entry = ownUndoStack[ownUndoStack.length - 1];
      if (!entry) return;
      const sourceLabel = entry.source === "local"
        ? `LOCAL: ~/${entry.newPath}`
        : `${activeLocation?.displayName || entry.locationId || "Remote"}:${entry.newPath}`;
      const destinationLabel = entry.source === "local"
        ? `LOCAL: ~/${entry.oldPath}`
        : `${activeLocation?.displayName || entry.locationId || "Remote"}:${entry.oldPath}`;
      try {
        if (entry.source === "local") {
          await invoke("local_rename_path", { oldPath: entry.newPath, newPath: entry.oldPath });
          await loadLocalFiles(localPath);
        } else {
          if (entry.context && entry.context !== remoteIdentity) throw new UiMessageError("This undo belongs to a previous Location root or session.");
          if (entry.locationId && entry.locationId !== session.locationId) {
            throw new UiMessageError("Switch LOCATION back to the Remote this operation happened on before undoing it.");
          }
          const oldName = entry.oldPath.split("/").pop() || entry.oldPath;
          const newParent = entry.newPath.split("/").slice(0, -1).join("/");
          const newName = entry.newPath.split("/").pop() || entry.newPath;
          const oldParent = remoteParent(entry.oldPath);
          const moved = oldParent !== newParent;
          const context = captureRemoteMutation();
          const response = await context.request(moved ? "/api/files/move" : "/api/files/rename", moved ? "POST" : "PUT", moved
            ? { sourcePath: entry.newPath, destinationPath: entry.oldPath, sourceLocationId: context.session.locationId, targetLocationId: context.session.locationId }
            : { oldPath: entry.newPath, oldName: newName, newName: oldName, currentPath: newParent });
          const data = await response.json();
          const [outcome] = remoteMutationResults([{ path: entry.newPath, name: newName }], data, response.status);
          if (outcome.success !== true) throw new UiMessageError("Undo was not confirmed. {{detail}} Check the original Location before retrying.", { detail: remoteMutationError(data, response.status) });
        }
        setUndoStack((current) => current.filter((item) => item.id !== entry.id));
        // Only refresh the REMOTE listing for entries that actually
        // happened on the API REMOTE -- the "local" branch above already
        // refreshed LOCAL itself via loadLocalFiles(). Calling loadFiles()
        // unconditionally here used to throw ("builder error: empty host")
        // whenever there was no active API-Remote session, which made a
        // LOCAL undo that had *already succeeded* get logged and reported
        // as "failed" purely because of this unrelated, unnecessary REMOTE
        // refresh.
        if (entry.source === "api") await loadFiles(path);
        writeOperationLog("undo", "completed", sourceLabel, destinationLabel, `Undone: ${entry.description}`);
        notify(t("Undone: {{description}}", { description: entry.description }));
      } catch (error) {
        writeOperationLog("undo", "failed", sourceLabel, destinationLabel, `Failed to undo "${entry.description}": ${describeError(error)}`, "ERROR");
        throw error;
      }
    });


  const moveItems = (items: FileItem[], destination: string, source = dragSourceRef.current) =>
    run(async () => {
      if (source === "remote" && dragEntryRef.current) {
        // Dragged out of an SFTP window onto the API Remote window: not supported.
        showCrossWindowDragNotice();
        return;
      }
      if (source === "remote" && dragContextRef.current !== remoteIdentity) throw new UiMessageError("The dragged files belong to a previous remote view. Select them again.");
      writeOperationLog("drag", "dropped", source === "local" ? "LOCAL" : "REMOTE", destination, JSON.stringify({ itemCount: items.length, sourceType: source === "local" ? "LOCAL" : "REMOTE", destinationType: source === "local" ? "REMOTE" : "LOCAL" }), "INFO");
      if (source === "local") {
        uploadLocalItemsToRemote(items, destination);
        return;
      }
      if (!isValidMoveTarget(items, destination))
        throw new UiMessageError("Choose a folder other than the current folder or a folder inside a selected folder.");
      const sourceLabel = `${items.length} item${items.length === 1 ? "" : "s"}`;
      const destinationLabel = `${activeLocation?.displayName || session.locationId || "Remote"}:${destination}`;
      const context = captureRemoteMutation();
      const targets = items.map(({ name, isDirectory, path: itemPath }) => ({ name, isDirectory, path: itemPath }));
      let completed = 0;
      let failed = 0;
      let undoCount = 0;
      try {
        const response = await context.request("/api/files/paste", "POST", {
          items: targets,
          operation: "cut",
          targetPath: destination,
          sourceLocationId: context.session.locationId,
          targetLocationId: context.session.locationId,
        });
        const data = await response.json();
        const outcomes = remoteMutationResults(targets, data, response.status);
        const targetNames = new Map(targets.map((item) => [item.path, item.name]));
        const moved = outcomes.filter((result) => result.success === true).map((result) => ({
          ...result, targetPath: result.targetPath ?? [destination.replace(/\/+$/, ""), targetNames.get(result.path)!].filter(Boolean).join("/"),
        }));
        const targetCounts = new Map<string, number>();
        for (const result of moved) targetCounts.set(result.targetPath, (targetCounts.get(result.targetPath) || 0) + 1);
        completed = moved.length;
        failed = outcomes.filter((result) => result.success === false).length;
        for (const result of moved) {
          // Two sources mapped to one destination cannot both be undone safely.
          if (targetCounts.get(result.targetPath) !== 1) continue;
          recordUndoableMove({
            source: "api",
            locationId: context.session.locationId,
            oldPath: result.path,
            newPath: result.targetPath,
          });
          undoCount++;
        }
        const errorDetail = remoteMutationError(data, response.status);
        const detail = `${completed}/${targets.length} moves confirmed; ${failed} failed; ${targets.length - completed - failed} unconfirmed.${undoCount < completed ? " Some destinations cannot be undone safely." : ""}${errorDetail ? ` ${errorDetail}.` : ""}${completed < targets.length ? " Review the original Location before retrying." : ""}`;
        writeOperationLog("move", completed === targets.length ? "completed" : "partial", sourceLabel, destinationLabel, detail, completed === targets.length ? "INFO" : "WARN");
        if (context.isViewCurrent()) {
          setDragItems([]); setDropTarget(null); setContextMenu(null);
          notify(detail);
        }
      } catch (error) {
        const rawDetail = `${completed}/${targets.length} moves confirmed; ${failed} failed; ${targets.length - completed - failed} unconfirmed. Check the original Location before retrying. ${describeError(error)}`;
        writeOperationLog("move", "unconfirmed", sourceLabel, destinationLabel, rawDetail, "WARN");
        if (context.isViewCurrent()) notify(t("{{completed}}/{{total}} moves confirmed; {{failed}} failed; {{unconfirmed}} unconfirmed. Check the original Location before retrying. {{error}}", {
          completed, total: targets.length, failed, unconfirmed: targets.length - completed - failed, error: displayError(error),
        }));
      } finally {
        if (context.isViewCurrent()) {
          setFolderTree({ path: "", name: "/", expanded: true, loaded: false, children: [] });
          await Promise.all([loadFiles(path), loadTreeChildren("", true)]).catch(() => {
            if (isViewCurrent()) notify(t("{{completed}}/{{total}} moves confirmed. Refresh failed; check the original Location before retrying.", { completed, total: targets.length }));
          });
        }
      }
    });


  // LOCAL -> LOCAL move, mirroring `moveItems`'s REMOTE -> REMOTE branch:
  // dragging a LOCAL file/folder onto another LOCAL folder (in the file
  // list/grid) or onto a LOCAL folder-tree node renames it into that
  // folder. `local_rename_path` already avoids overwriting an existing
  // same-named item by auto-appending "_(n)".
  const moveLocalItems = (items: FileItem[], destination: string) =>
    run(async () => {
      let movedCount = 0;
      let copiedCount = 0;
      for (const item of items) {
        const newPath = joinLocalPath(destination, item.name);
        const result = await invoke<{ path: string; moved: boolean }>("local_transfer_path", { oldPath: item.path, newPath });
        if (result.moved) {
          movedCount++;
          recordUndoableMove({ source: "local", oldPath: item.path, newPath: result.path });
        } else {
          copiedCount++;
        }
      }
      await loadLocalFiles(localPath);
      if (destination !== localPath) void loadLocalTreeChildren(destination, true);
      const detail = `${movedCount} moved, ${copiedCount} copied locally.`;
      writeOperationLog("move", "completed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${destination || ""}`, detail);
      notify(detail);
    });

  const beginDrag = (event: React.DragEvent, file: FileItem) => {
    const items = selectedPaths.has(file.path) ? selectedItems : [file];
    if (!selectedPaths.has(file.path)) setSelected([file.path]);
    dragItemsRef.current = items;
    dragSourceRef.current = "remote";
    dragEntryRef.current = "";
    dragContextRef.current = remoteIdentity;
    setDragItems(items);
    setDragSource("remote");
    setDragEntryId("");
    writeOperationLog("drag", "started", "REMOTE", file.path, JSON.stringify({ fileCount: items.length, source: "remote" }), "DEBUG");
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("application/x-filetransfer-source", "remote");
  };

  // A drag that starts in an SFTP window. It uses the "remote" source so the
  // Local pane accepts it as a download; `dragEntryRef` records which SSH
  // entry (= which SFTP window) the items belong to.
  const beginSftpDrag = (event: React.DragEvent, entryId: string, items: FileItem[], label: string) => {
    dragItemsRef.current = items;
    dragSourceRef.current = "remote";
    dragEntryRef.current = entryId;
    dragContextRef.current = "";
    setDragItems(items);
    setDragSource("remote");
    setDragEntryId(entryId);
    writeOperationLog("drag", "started", `SSH: ${findSshProfileById(entryId)?.name || entryId}`, label, JSON.stringify({ fileCount: items.length, source: "sftp" }), "DEBUG");
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("application/x-filetransfer-source", "remote");
  };

  const beginLocalDrag = (event: React.DragEvent, file: FileItem) => {
    const items = localSelected.includes(file.path) ? localFiles.filter((item) => localSelected.includes(item.path)) : [file];
    if (!localSelected.includes(file.path)) setLocalSelected([file.path]);
    dragItemsRef.current = items;
    dragSourceRef.current = "local";
    dragEntryRef.current = "";
    setDragItems(items);
    setDragSource("local");
    setDragEntryId("");
    writeOperationLog("drag", "started", "LOCAL", file.path, JSON.stringify({ fileCount: items.length, source: "local" }), "DEBUG");
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("application/x-filetransfer-source", "local");
  };

  const beginRemoteDrag = (event: React.DragEvent, file: FileItem) => {
    beginDrag(event, file);
    // Windows native outbound drag is intentionally disabled. A failed drop
    // outside the app is reported by finishDragAfterDrop, which points the
    // user to the stable Download/Queue path instead.
    if (!event.altKey) return;
    event.preventDefault();
    setNotice(t("External drag-out is disabled on Windows for stability. Use Download to save through the Queue."));
    writeOperationLog("drag_out", "skipped", file.name, "External file manager", "Windows outbound native drag is disabled; use Download/Queue instead.", "WARN");
  };

  const finishDrag = () => {
    dragItemsRef.current = [];
    dragSourceRef.current = "";
    // `dragEntryRef` is deliberately kept: drop handlers call finishDrag()
    // and then start the transfer, which still needs to know which SFTP
    // window the items came from. Every drag start overwrites it, and it is
    // only read while `dragSourceRef` is "remote".
    setDragItems([]);
    setDragSource("");
    setDragEntryId("");
    setDropTarget(null);
    setPaneDragHover("");
  };

  // SFTP <-> another remote window (a different SSH entry, or the API Remote)
  // has no direct transfer path: the user has to download to LOCAL and upload.
  const showCrossWindowDragNotice = () => {
    writeOperationLog("drag", "cancelled", "REMOTE", "REMOTE", JSON.stringify({ reason: "cross_remote_unsupported" }), "WARN");
    void requestInfo(
      t("Files cannot be dragged directly between an SFTP window and another remote window (a different SFTP entry or the API Remote).\n\nPlease download the files to LOCAL first, then upload them to the destination manually."),
      t("Manual transfer required"),
    );
  };

  const finishDragAfterDrop = () => {
    // Windows WebView2 can emit dragend before React receives the target's
    // drop callback. Keep the source payload alive for one event-loop turn so
    // the drop handler can still start the SFTP transfer.
    const source = dragSourceRef.current;
    window.setTimeout(() => {
      if (source === "remote" && dragSourceRef.current === "remote") {
        setNotice(t("Remote files cannot be dragged to Explorer. Use Download to save through the Queue."));
        writeOperationLog("drag", "cancelled", "REMOTE", "External file manager", JSON.stringify({ itemCount: dragItemsRef.current.length, sourceType: "REMOTE", destinationType: "EXTERNAL", reason: "unsupported_target" }), "WARN");
      }
      finishDrag();
    }, 0);
  };

  // Pane-wide "drop here" highlighting must only turn on while the pointer
  // is actually over that pane, not just because a compatible drag started
  // somewhere else. `onDragLeave` fires for every child boundary crossed
  // inside the pane too, so it only clears the hover flag once the related
  // target (where the pointer is going) is no longer inside this pane's
  // container -- otherwise the highlight would flicker off while moving
  // over child elements.
  const isExternalFileDrag = (event: React.DragEvent) =>
    dragSourceRef.current === "" && Array.from(event.dataTransfer.types).includes("Files");
  const notifyExternalFileDrag = (event: React.DragEvent) => {
    if (!isExternalFileDrag(event)) return false;
    setNotice(t("External files cannot be dropped directly. Use Upload to choose files for the current Remote."));
    return true;
  };
  const enterPaneDragHover = (pane: "local" | "remote") => (event: React.DragEvent) => {
    if (notifyExternalFileDrag(event)) return;
    setPaneDragHover((current) => (current === pane ? current : pane));
  };
  const leavePaneDragHover = (pane: "local" | "remote") => (event: React.DragEvent) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setPaneDragHover((current) => (current === pane ? "" : current));
  };


  const openLocalFile = (filePath: string) =>
    void run(async () => {
      const generation = ++viewerGeneration.current;
      viewerContextRef.current = "";
      if (filePath.toLowerCase().endsWith(".pdf")) {
        await invoke("open_local_file", { path: filePath });
        notify(t("Opened the PDF in the default application."));
        return;
      }
      const content = await invoke<string>("read_local_file", { path: filePath });
      if (generation !== viewerGeneration.current) return;
      setViewerTitle(filePath.split(/[\\/]/).pop() || filePath);
      setViewerContent(content);
      setViewerLocalPath(filePath);
      setViewerRemotePath("");
      setViewerOpen(true);
    });

  const openLocalViewer = (filePath: string) => openLocalFile(filePath);

  const openRemoteViewer = (file: FileItem) =>
    void run(async () => {
      const generation = ++viewerGeneration.current;
      if (file.isDirectory) return;
      try {
        const response = await api(`/api/files/content/${downloadPath(file.path)}`);
        if (!response.ok) throw new Error(await readError(response));
        const data = (await response.json()) as { content?: string };
        if (!isViewCurrent() || generation !== viewerGeneration.current) return;
        viewerContextRef.current = remoteIdentity;
        setViewerTitle(file.name);
        setViewerContent(data.content || "");
        setViewerLocalPath("");
        setViewerRemotePath(file.path);
        setViewerOpen(true);
      } catch (error) {
        if (isViewCurrent() && generation === viewerGeneration.current) throw error;
      }
    });

  const editViewerFile = () =>
    void run(async () => {
      const generation = viewerGeneration.current;
      if (viewerRemotePath && viewerContextRef.current !== remoteIdentity) throw new UiMessageError("The viewer belongs to a previous Location. Open the file again.");
      let localPathForEdit = viewerLocalPath;
      if (!localPathForEdit && viewerRemotePath) {
        const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `edit-${Date.now()}`;
        const item: TransferQueueItem = {
          id,
          label: `Prepare ${viewerTitle} for editing`,
          labelMessage: { key: "Prepare {{title}} for editing", values: { title: viewerTitle } },
          kind: "download",
          paths: [],
          destinationPath: "~/Downloads",
          locationId: session.locationId,
          locationName: activeLocation?.displayName || session.locationId,
          status: "queued",
          detail: "Waiting to download editor copy",
          detailMessage: { key: "Waiting to download editor copy" },
          downloadUrl: `${serverUrl(session)}/api/files/download/${downloadPath(viewerRemotePath)}`,
          downloadMethod: "GET",
          downloadHeaders: locationHeaders(session),
          downloadFileName: viewerTitle,
          localDestinationFolder: "Downloads",
          progress: initialQueueProgress(1, null),
        };
        queueCompletionHandlersRef.current.set(id, async (destination) => {
          if (generation !== viewerGeneration.current || !isRemoteCurrent()) return;
          setViewerLocalPath(destination);
          await invoke("edit_local_file", { path: destination });
          notify(t("Opened {{title}} in the default text editor.", { title: viewerTitle }));
        });
        if (isQueueItemCancelled(item.id)) return;
        setTransferQueue((current) => [...current, item]);
        setQueueOpen(true);
        void runQueuedDownload(item);
        return;
      }
      if (!localPathForEdit) throw new UiMessageError("No local file is available for editing.");
      await invoke("edit_local_file", { path: localPathForEdit });
      notify(t("Opened {{title}} in the default text editor.", { title: viewerTitle }));
    });

  const uploadPaths = (paths: string[]) =>
    void run(async () => {
      if (!paths.length) return;
      const summary = await invoke<UploadSummary>("inspect_upload_paths", {
        paths,
      });
      const accepted = await requestConfirmation(
        `${t("Upload {{files}} and {{directories}} to {{path}}?", { files: formatQuantity(summary.files, "file", "files"), directories: formatQuantity(summary.directories, "folder", "folders"), path: path ? `/${path}` : "/" })}${summary.files > 500 ? `\n\n${t("Large uploads are split into child batches. Up to 2 batches can run concurrently; this may use more system/storage resources and can reduce overall efficiency.")}` : ""}`,
        t("Confirm upload"),
      );
      if (!accepted) return;
      const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`;
      const item: TransferQueueItem = {
        id,
        label: `${summary.files} ${summary.files === 1 ? "file" : "files"}, ${summary.directories} ${summary.directories === 1 ? "folder" : "folders"}`,
        labelMessage: { key: "{{fileCount}} {{fileUnit}}, {{folderCount}} {{folderUnit}}", values: { fileCount: summary.files, fileUnit: summary.files === 1 ? "file" : "files", folderCount: summary.directories, folderUnit: summary.directories === 1 ? "folder" : "folders" }, translatedValues: ["fileUnit", "folderUnit"] },
        kind: "upload",
        paths,
        destinationPath: path,
        locationId: session.locationId,
        locationName: activeLocation?.displayName || session.locationId,
        status: "queued",
        detail: "Waiting to start",
        detailMessage: { key: "Waiting to start" },
      };
      setTransferQueue((current) => [...current, item]);
      setQueueOpen(true);
      void runQueuedUpload(item);
    });

  // Picker upload into an SFTP window's folder (queued through ssh_upload_path).
  const uploadPathsToSftp = (entryId: string, paths: string[], destination: string) =>
    void run(async () => {
      if (!paths.length) return;
      const profile = findSshProfileById(entryId);
      if (!profile) throw new UiMessageError("The SSH connection for this remote view is no longer available.");
      const summary = await invoke<UploadSummary>("inspect_upload_paths", { paths });
      const accepted = await requestConfirmation(
        t("Upload {{files}} and {{directories}} to {{path}}?", { files: formatQuantity(summary.files, "file", "files"), directories: formatQuantity(summary.directories, "folder", "folders"), path: destination || "/" }),
        t("Confirm upload"),
      );
      if (!accepted) return;
      const item: TransferQueueItem = {
        id: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`,
        label: `${summary.files} ${summary.files === 1 ? "file" : "files"}, ${summary.directories} ${summary.directories === 1 ? "folder" : "folders"}`,
        labelMessage: { key: "{{fileCount}} {{fileUnit}}, {{folderCount}} {{folderUnit}}", values: { fileCount: summary.files, fileUnit: summary.files === 1 ? "file" : "files", folderCount: summary.directories, folderUnit: summary.directories === 1 ? "folder" : "folders" }, translatedValues: ["fileUnit", "folderUnit"] },
        kind: "upload",
        paths,
        destinationPath: destination,
        locationId: "",
        locationName: `SSH: ${profile.name}`,
        status: "queued",
           detail: "Waiting to start",
           detailMessage: { key: "Waiting to start" },
        sshEntryId: entryId,
      };
      setTransferQueue((current) => [...current, item]);
      setQueueOpen(true);
      void runQueuedSshUpload(item, profile);
    });

  // Drops / downloads into LOCAL. `entryId` is the SFTP window the items came
  // from; "" means they come from the API Remote window.
  const downloadRemoteItemsToLocal = (items: FileItem[], destination: string = localPath, entryId: string = dragEntryRef.current) =>
    void run(async () => {
      if (!entryId && dragContextRef.current && dragContextRef.current !== remoteIdentity) throw new UiMessageError("The dragged files belong to a previous remote view. Select them again.");
      if (!items.length) {
        writeOperationLog(
          "download",
          "skipped",
          "REMOTE",
          `LOCAL: ~/${destination || ""}`,
          "No items were detected in the drag payload; nothing was downloaded.",
          "WARN",
        );
        setNotice(t("No items were detected for this drag; nothing was downloaded."));
        return;
      }
      if (entryId) {
        const profile = findSshProfileById(entryId);
        if (!profile) throw new UiMessageError("The SSH connection for this remote view is no longer available.");
        writeOperationLog(
          "download",
          "started",
          `SSH: ${profile.name}`,
          `LOCAL: ~/${destination || ""}`,
          `Downloading ${items.length} item(s) from SSH to LOCAL.`,
          "DEBUG",
        );
        finishDrag();
        enqueueSshDownload(entryId, items, destination, () => {
          void loadLocalFiles(localPath).catch(() => undefined);
          if (destination !== localPath) void loadLocalTreeChildren(destination, true);
        });
        return;
      }
      // API Remote (not SSH): reuse the same flatten + queued-download
      // machinery the "Download" button/queue already relies on
      // (`runQueuedDownload`/`runQueuedDownloadSet`), so single files,
      // folders, and multi-selects all preserve relative directory
      // structure and get the same progress/collision handling as a
      // button-triggered download, just targeting the drop destination
      // instead of whatever the LOCAL pane happens to be browsing.
      const destinationLabel = `LOCAL: ~/${destination || ""}`;
      if (!locationOnline || !hasCapability("read")) {
        writeOperationLog(
          "download",
          "skipped",
          `${activeLocation?.displayName || session.locationId || "Remote"}`,
          destinationLabel,
          "The active API Remote is offline or does not allow downloads.",
          "WARN",
        );
        setNotice(t("The active REMOTE is offline or doesn't allow downloads right now."));
        return;
      }
      const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`;
      const singleFile = items.length === 1 && !items[0].isDirectory;
      if (singleFile) {
        const headers = locationHeaders(session);
        const queueItem: TransferQueueItem = {
          id,
          label: items[0].name,
          kind: "download",
          paths: [],
          destinationPath: destination ? `~/${destination}` : "~",
          locationId: session.locationId,
          locationName: activeLocation?.displayName || session.locationId,
          status: "queued",
          detail: "Waiting to start",
          detailMessage: { key: "Waiting to start" },
          downloadUrl: `${serverUrl(session)}/api/files/download/${downloadPath(items[0].path)}`,
          downloadMethod: "GET",
          downloadHeaders: headers,
          downloadFileName: items[0].name,
          localDestinationFolder: destination,
        };
        setTransferQueue((current) => [...current, queueItem]);
        setQueueOpen(true);
        finishDrag();
        writeOperationLog("download", "started", `${activeLocation?.displayName || session.locationId || "Remote"}`, destinationLabel, `Drag-downloading ${items[0].name} from the API Remote to LOCAL.`, "DEBUG");
        void runQueuedDownload(queueItem);
        return;
      }
      const setLabel = items.length === 1 ? items[0].name : `${items.length} selected items`;
      const setLabelMessage = items.length > 1 ? {
        key: "{{quantity}} {{unit}} selected",
        values: { quantity: items.length, unit: "items" },
        translatedValues: ["unit"],
      } : undefined;
      try {
        const response = await api("/api/files/flatten", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: items.map(({ name, isDirectory, path: itemPath }) => ({ name, isDirectory, path: itemPath })),
            currentPath: path,
          }),
        });
        if (!response.ok) throw new Error(await readError(response));
        const data = await response.json() as { files?: { relativePath: string; remotePath: string; size: number }[] };
        const files = data.files || [];
        if (!files.length) {
          setNotice(t("The selection has no files to download."));
          return;
        }
        const queueItem: TransferQueueItem = {
          id,
          label: setLabel,
          labelMessage: setLabelMessage,
          kind: "download-set",
          paths: [],
          destinationPath: destination ? `~/${destination}` : "~",
          locationId: session.locationId,
          locationName: activeLocation?.displayName || session.locationId,
          status: "queued",
            detail: `Waiting to start (${files.length} ${files.length === 1 ? "file" : "files"})`,
            detailMessage: { key: "Waiting to start ({{quantity}} {{unit}})", values: { quantity: files.length, unit: files.length === 1 ? "file" : "files" }, translatedValues: ["unit"] },
          setFiles: files,
          setCompleted: 0,
          localDestinationFolder: destination,
        };
        setTransferQueue((current) => [...current, queueItem]);
        setQueueOpen(true);
        finishDrag();
        writeOperationLog("download", "started", `${activeLocation?.displayName || session.locationId || "Remote"}`, destinationLabel, `Drag-downloading ${files.length} file(s) from the API Remote to LOCAL.`, "DEBUG");
        void runQueuedDownloadSet(queueItem);
      } catch (error) {
        writeOperationLog(
          "download",
          "failed",
          `${activeLocation?.displayName || session.locationId || "Remote"}`,
          destinationLabel,
          `Failed to prepare drag download from the API Remote: ${describeError(error)}`,
          "ERROR",
        );
        throw error;
      }
    });

  // Drag / context-menu upload of LOCAL items into an SFTP window's folder.
  const uploadLocalItemsToSftp = (entryId: string, items: FileItem[], destination: string) =>
    void run(async () => {
      if (!items.length) {
        writeOperationLog("upload", "skipped", `LOCAL: ~/${localPath || ""}`, "REMOTE", "No items were detected in the drag payload; nothing was uploaded.", "WARN");
        setNotice(t("No items were detected for this drag; nothing was uploaded."));
        return;
      }
      const profile = findSshProfileById(entryId);
      if (!profile) throw new UiMessageError("The SSH connection for this remote view is no longer available.");
      writeOperationLog("upload", "started", `LOCAL: ~/${localPath || ""}`, `SSH: ${profile.name}:${destination}`, `Uploading ${items.length} item(s) from LOCAL to SSH.`, "DEBUG");
      const queueItem: TransferQueueItem = {
        id: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`,
        label: `${items.length} selected items`,
        labelMessage: {
          key: "{{quantity}} {{unit}} selected",
          values: { quantity: items.length, unit: items.length === 1 ? "item" : "items" },
          translatedValues: ["unit"],
        },
        kind: "upload",
        paths: items.map((item) => item.path),
        destinationPath: destination,
        locationId: "",
        locationName: `SSH: ${profile.name}`,
        status: "queued",
         detail: "Waiting to start",
         detailMessage: { key: "Waiting to start" },
        sshEntryId: entryId,
      };
      setTransferQueue((current) => [...current, queueItem]);
      setQueueOpen(true);
      finishDrag();
      void runQueuedSshUpload(queueItem, profile);
    });

  const uploadLocalItemsToRemote = (items: FileItem[], destination: string) =>
    void run(async () => {
      if (!items.length) {
        writeOperationLog(
          "upload",
          "skipped",
          `LOCAL: ~/${localPath || ""}`,
          "REMOTE",
          "No items were detected in the drag payload; nothing was uploaded.",
          "WARN",
        );
        setNotice(t("No items were detected for this drag; nothing was uploaded."));
        return;
      }
      // API Remote: reuse the exact same queued-upload machinery
      // the button-based Upload already relies on (`runQueuedUpload`) so
      // drag transfer gets the same multipart batching, progress polling,
      // and collision handling instead of a second, divergent code path.
      const destinationLabel = `${activeLocation?.displayName || session.locationId || "Remote"}:${destination || "/"}`;
      if (!locationOnline || !hasCapability("upload")) {
        writeOperationLog(
          "upload",
          "skipped",
          `LOCAL: ~/${localPath || ""}`,
          destinationLabel,
          "The active API Remote is offline or does not allow uploads.",
          "WARN",
        );
        setNotice(t("The active REMOTE is offline or doesn't allow uploads right now."));
        return;
      }
      const summary = await invoke<UploadSummary>("inspect_upload_paths", {
        paths: items.map((item) => item.path),
      });
      if (summary.files > 500) {
      const confirmed = await requestConfirmation(
          t("Drag upload {{files}} files and {{directories}} folders to {{path}}? Up to 2 child batches can run concurrently; this may use more system/storage resources and can reduce overall efficiency.", { files: summary.files, directories: summary.directories, path: destination || "/" }),
          t("Confirm parallel API upload"),
        );
        if (!confirmed) return;
      }
      const id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}`;
      const queueItem: TransferQueueItem = {
        id,
        label: `${summary.files} ${summary.files === 1 ? "file" : "files"}, ${summary.directories} ${summary.directories === 1 ? "folder" : "folders"}`,
        labelMessage: { key: "{{fileCount}} {{fileUnit}}, {{folderCount}} {{folderUnit}}", values: { fileCount: summary.files, fileUnit: summary.files === 1 ? "file" : "files", folderCount: summary.directories, folderUnit: summary.directories === 1 ? "folder" : "folders" }, translatedValues: ["fileUnit", "folderUnit"] },
        kind: "upload",
        paths: items.map((item) => item.path),
        destinationPath: destination,
        locationId: session.locationId,
        locationName: activeLocation?.displayName || session.locationId,
        status: "queued",
         detail: "Waiting to start",
         detailMessage: { key: "Waiting to start" },
      };
      setTransferQueue((current) => [...current, queueItem]);
      setQueueOpen(true);
      finishDrag();
      writeOperationLog(
        "upload",
        "started",
        `LOCAL: ~/${localPath || ""}`,
        destinationLabel,
        `Drag-uploading ${items.length} item(s) from LOCAL to the API Remote.`,
        "DEBUG",
      );
      void runQueuedUpload(queueItem);
    });

  const upload = async () => {
    try {
      const paths = await invoke<string[]>("pick_upload_files");
      if (!paths.length) {
        writeOperationLog("upload", "cancelled", `LOCAL: ~/${localPath || ""}`, "REMOTE", "Upload file picker was cancelled or returned no files.", "INFO");
        return;
      }
      uploadPaths(paths);
    } catch (error) {
      const rawDetail = `Unable to choose upload files: ${describeError(error)}`;
      writeOperationLog("upload", "failed", `LOCAL: ~/${localPath || ""}`, "REMOTE", rawDetail, "ERROR");
      setNotice(t("Unable to choose upload files: {{error}}", { error: displayError(error) }));
    }
  };

  const createFolder = () =>
    run(async () => {
      const folderName = await requestName(t("New folder"), "");
      if (!folderName?.trim()) return;
      const name = folderName.trim();
      if (activePane === "local") {
        const target = joinLocalPath(localPath, name);
        await invoke("local_create_directory", { path: target });
        await loadLocalFiles(localPath);
        writeOperationLog("create_folder", "completed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${target}`, `Created folder ${name} locally.`);
        notify(t("Created {{name}}.", { name }));
        return;
      }
      const destinationLabel = `${activeLocation?.displayName || session.locationId || "Remote"}:${path || "/"}`;
      try {
        const response = await api("/api/folders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            folderName: name,
            currentPath: path,
          }),
        });
        if (!response.ok) throw new Error(await readError(response));
        await loadFiles(path);
        writeOperationLog("create_folder", "completed", destinationLabel, `${destinationLabel}/${name}`, `Created folder ${name} through the API Remote.`);
        notify(t("Created {{name}}.", { name }));
      } catch (error) {
        writeOperationLog("create_folder", "failed", destinationLabel, `${destinationLabel}/${name}`, `Failed to create folder ${name} through the API Remote: ${describeError(error)}`, "ERROR");
        throw error;
      }
    });


  const rename = () =>
    run(async () => {
      const item = activePane === "local" ? localSelectedItems[0] : selectedItems[0];
      if (!item || (activePane === "local" ? localSelectedItems.length !== 1 : selectedItems.length !== 1)) return;
      const newName = await requestName(t("Rename"), item.name);
      if (!newName?.trim() || newName === item.name) return;
      const trimmedName = newName.trim();
      if (activePane === "local") {
        if (/[\\/]/.test(trimmedName) || trimmedName === "." || trimmedName === "..") throw new UiMessageError("Enter a filename, not a path.");
        const newPath = joinLocalPath(parentPath(item.path), trimmedName);
        const finalPath = await invoke<string>("local_rename_path", { oldPath: item.path, newPath });
        recordUndoableRename({ source: "local", oldPath: item.path, newPath: finalPath });
        await loadLocalFiles(localPath);
        writeOperationLog("rename", "completed", `LOCAL: ~/${item.path}`, `LOCAL: ~/${finalPath}`, `Renamed ${item.name} locally.`);
        notify(t("Renamed {{name}}.", { name: item.name }));
        return;
      }
      const sourceLabel = `${activeLocation?.displayName || session.locationId || "Remote"}:${item.path}`;
      if (/[\\/]/.test(trimmedName) || trimmedName === "." || trimmedName === "..") throw new UiMessageError("Enter a filename, not a path.");
      const parent = remoteParent(item.path);
      const newFullPath = parent ? `${parent}/${trimmedName}` : trimmedName;
      const context = captureRemoteMutation();
      try {
        const response = await context.request("/api/files/rename", "PUT", {
          oldName: item.name,
          oldPath: item.path,
          newName: trimmedName,
          currentPath: parent,
        });
        if (!response.ok) throw new Error(await readError(response));
        recordUndoableRename({ source: "api", locationId: session.locationId, oldPath: item.path, newPath: newFullPath });
        await loadFiles(path);
        writeOperationLog("rename", "completed", sourceLabel, `${activeLocation?.displayName || session.locationId || "Remote"}:${newFullPath}`, `Renamed ${item.name} to ${trimmedName} through the API Remote.`);
        notify(t("Renamed {{name}}.", { name: item.name }));
      } catch (error) {
        writeOperationLog("rename", "failed", sourceLabel, `${activeLocation?.displayName || session.locationId || "Remote"}:${newFullPath}`, `Failed to rename ${item.name} through the API Remote: ${describeError(error)}`, "ERROR");
        throw error;
      }
    });

  const remove = () =>
    run(async () => {
      if (activePane === "local") {
        if (!localSelectedItems.length) return;
        if (desktopSettings.confirmations.delete && !await requestConfirmation(t("Delete {{items}}? This cannot be undone.", { items: formatQuantity(localSelectedItems.length, "item", "items") }), t("Delete local items"))) return;
        for (const item of localSelectedItems) await invoke("local_delete_path", { path: item.path, isDirectory: item.isDirectory });
        await loadLocalFiles(localPath);
        writeOperationLog("delete", "completed", `LOCAL: ~/${localPath || ""}`, `LOCAL: ~/${localPath || ""}`, `Deleted ${localSelectedItems.length} item(s) locally.`, "INFO");
        notify(t("Deleted selected local items. This cannot be undone."));
        return;
      }
      if (
        !selectedItems.length ||
        (desktopSettings.confirmations.delete && !await requestConfirmation(
          t("Delete {{items}}? This cannot be undone.", { items: formatQuantity(selectedItems.length, "item", "items") }),
          t("Delete remote items"),
        ))
      )
        return;
      const sourceLabel = `${selectedItems.length} selected item${selectedItems.length === 1 ? "" : "s"}`;
      const destinationLabel = `${activeLocation?.displayName || session.locationId || "Remote"}:${path || "/"}`;
      const context = captureRemoteMutation();
      const groups = groupRemoteDeletes(selectedItems);
      let completed = 0;
      let failed = 0;
      const errors: string[] = [];
      try {
        for (const group of groups) {
          const response = await context.request("/api/files/delete", "DELETE", group);
          const data = await response.json();
          const errorDetail = remoteMutationError(data, response.status);
          if (errorDetail) errors.push(errorDetail);
          const outcomes = remoteMutationResults(group.items, data, response.status);
          completed += outcomes.filter((result) => result.success === true).length;
          failed += outcomes.filter((result) => result.success === false).length;
          if (!response.ok) break;
        }
        const detail = `${completed}/${selectedItems.length} deletions confirmed; ${failed} failed; ${selectedItems.length - completed - failed} unconfirmed. This cannot be undone.${errors.length ? ` ${errors.join("; ")}` : ""}`;
        writeOperationLog("delete", completed === selectedItems.length ? "completed" : "partial", sourceLabel, destinationLabel, detail, completed === selectedItems.length ? "INFO" : "WARN");
        if (context.isViewCurrent()) notify(detail);
      } catch (error) {
        const unconfirmed = selectedItems.length - completed - failed;
        const rawDetail = `${completed}/${selectedItems.length} deletions confirmed; ${failed} failed; ${unconfirmed} unconfirmed. ${describeError(error)}`;
        writeOperationLog("delete", "unconfirmed", sourceLabel, destinationLabel, rawDetail, "WARN");
        if (context.isViewCurrent()) notify(t("{{completed}}/{{total}} deletions confirmed; {{failed}} failed; {{unconfirmed}} unconfirmed. {{error}}", {
          completed, total: selectedItems.length, failed, unconfirmed, error: displayError(error),
        }));
      } finally {
        if (context.isViewCurrent()) await loadFiles(path).catch(() => {
          if (isViewCurrent()) notify(t("{{completed}}/{{total}} deletions confirmed. Refresh failed; check the original Location.", { completed, total: selectedItems.length }));
        });
      }
    });

  const {
    createShareLink,
    loadShareLinks,
    openShareLinks,
    shareLinkUrl,
    copyManagedShareLink,
    revokeManagedShareLink,
    deleteExpiredShareLink,
    deleteRevokedShareLink,
    shareLinkStatus,
    shareLinkGroups,
    share,
  } = useShareLinksActions({
    run, notify, api, readError,
    session,
    serverUrl: () => serverUrl(session),
    activeLocationDisplayName: activeLocation?.displayName,
    writeOperationLog, describeError,
    shareLinkMode: desktopSettings.shareLinkMode,
    shareLinkExpirationDays: desktopSettings.shareLinkExpirationDays,
    isContextCurrent: isRemoteCurrent,
    selectedShareableItem: selectedItems.length === 1 ? selectedItems[0] : undefined,
    shareLinks, setShareLinks, setShareLinksLoading,
    setShareUrl, setShareLinksOpen, setSharePasswordOpen, setSharePasswordDraft,
  });


  // .zip compression/extraction. The archive name is requested through the
  // in-app name dialog (window.prompt is not available in the Tauri
  // webview); Rust appends the collision suffix without prompting.
  const compressLocalItems = () =>
    run(async () => {
      if (!localSelectedItems.length) return;
      const defaultName = localSelectedItems.length === 1
        ? localSelectedItems[0].name.replace(/\.[^./]+$/, "")
        : "Archive";
      const archiveName = await requestName(t("Archive name"), defaultName);
      if (!archiveName?.trim()) return;
      const sourceLabel = `${localSelectedItems.length} selected item${localSelectedItems.length === 1 ? "" : "s"}`;
      const destinationLabel = `LOCAL: ~/${localPath || ""}`;
      try {
        const finalName = await invoke<string>("local_compress_paths", {
          paths: localSelectedItems.map((item) => item.path),
          destinationFolder: localPath,
          archiveName: archiveName.trim(),
        });
        await loadLocalFiles(localPath);
        writeOperationLog("compress", "completed", sourceLabel, destinationLabel, `Created ${finalName} locally.`);
        notify(t("Created {{name}}.", { name: finalName }));
      } catch (error) {
        writeOperationLog("compress", "failed", sourceLabel, destinationLabel, `Failed to create archive locally: ${describeError(error)}`, "ERROR");
        throw error;
      }
    });

  const extractLocalArchive = () =>
    run(async () => {
      if (localSelectedItems.length !== 1) return;
      const item = localSelectedItems[0];
      const sourceLabel = `LOCAL: ~/${item.path}`;
      const destinationLabel = `LOCAL: ~/${localPath || ""}`;
      try {
        const finalName = await invoke<string>("local_extract_archive", {
          path: item.path,
          destinationFolder: localPath,
        });
        await loadLocalFiles(localPath);
        writeOperationLog("extract", "completed", sourceLabel, destinationLabel, `Extracted ${item.name} to ${finalName} locally.`);
        notify(t("Extracted to {{name}}.", { name: finalName }));
      } catch (error) {
        writeOperationLog("extract", "failed", sourceLabel, destinationLabel, `Failed to extract ${item.name} locally: ${describeError(error)}`, "ERROR");
        throw error;
      }
    });

  const isZipFile = (item: FileItem) => !item.isDirectory && /\.zip$/i.test(item.name);

  const changePassword = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const currentPassword = String(form.get("currentPassword") || "");
    const newPassword = String(form.get("newPassword") || "");
    const confirmPassword = String(form.get("confirmPassword") || "");
    void run(async () => {
      if (newPassword !== confirmPassword)
        throw new UiMessageError("The new passwords do not match.");
      const response = await api("/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setChangePasswordOpen(false);
      try { await invalidateCredentials(); }
      finally { await logoutSession().catch(() => undefined); }
      notify(t("Password changed. Please sign in again."));
    });
  };

  const signOut = () => {
    setAccountOpen(false);
    remoteGeneration.current++; treeGeneration.current++;
    void logoutSession().catch(() => setNotice(t("Signed out locally. The server logout request could not be confirmed.")));
  };

  const renderTreeNode = (node: FolderNode) => (
    <div className="folder-tree" key={node.path}>
      <div
        className={`tree-node ${path === node.path ? "active" : ""} ${dropTarget === node.path ? "drop-target" : ""}`}
        onDragOver={(event) => {
          if (canDropOnRemote(node.path)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropTarget(node.path);
            scheduleTreeExpand(node);
            handleDragAutoScroll(event, folderTreeRef.current);
          }
        }}
        onDragLeave={(event) => {
          // `dragleave` fires the instant the pointer crosses onto this
          // row's own child buttons (tree-toggle/tree-folder), which live
          // inside this same `tree-node` div -- without this check
          // `dropTarget` (and the "Move here" label) would flicker off
          // almost immediately while hovering, since the row is mostly
          // covered by those buttons.
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDropTarget(null);
          window.clearTimeout(dragExpandTimerRef.current);
        }}
        onDropCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
          stopDragAutoScroll();
          const items = dragItemsRef.current;
          const source = dragSourceRef.current;
          finishDrag();
          void moveItems(items, node.path, source);
        }}
      >
        <button
          className="tree-toggle"
          aria-label={`${node.expanded ? "Collapse" : "Expand"} ${node.name}`}
          onClick={() => toggleFolder(node)}
        >
          {node.expanded ? "−" : "+"}
        </button>
        <button
          className="tree-folder"
          onClick={() => void run(() => loadFiles(node.path))}
        >
          <span className="folder-mini" />
          {node.name}
        </button>
        {dragItems.length > 0 && dropTarget === node.path && (
          <span className="drop-label">{t("Move here")}</span>
        )}
      </div>
      {node.expanded && (
        <div className="tree-children">
          {node.loaded ? (
            <>
              {node.children.map(renderTreeNode)}
              {node.nextOffset && <button type="button" className="tree-folder"
                onClick={() => void run(() => loadTreeChildren(node.path, false, node.nextOffset))}>
                {t("Load more folders")}
              </button>}
            </>
          ) : (
            <span className="tree-loading">{t("Loading folders...")}</span>
          )}
        </div>
      )}
    </div>
  );

  // The LOCAL folder tree is loaded lazily the first time a Local window opens.
  useEffect(() => {
    if (localWindowOpen && !localTrees[0].loaded) {
      void run(() => loadLocalTreeChildren("", true));
    }
  }, [localWindowOpen]);

  // The focused Location window decides which pane the toolbar, menus and
  // keyboard-less actions (rename, delete, new folder, ...) act on.
  useEffect(() => {
    if (paneActiveId === "local") setActivePane("local");
    else if (paneActiveId === "remote") setActivePane("remote");
  }, [paneActiveId]);

  const renderLocalTreeNode = (node: FolderNode): React.ReactNode => (
    <div className="folder-tree" key={node.path}>
      <div
        className={`tree-node ${localPath === node.path ? "active" : ""} ${dropTarget === node.path ? "drop-target" : ""}`}
        onDragOver={(event) => {
          const localDrop = dragSourceRef.current === "local" && !localReadOnly && isValidMoveTarget(dragItemsRef.current, node.path);
          const remoteDrop = dragSourceRef.current === "remote" && canDragRemoteToLocal;
          if ((localDrop || remoteDrop) && dragItemsRef.current.length) {
            event.preventDefault();
            event.dataTransfer.dropEffect = localDrop ? "move" : "copy";
            setDropTarget(node.path);
            scheduleLocalTreeExpand(node);
            handleDragAutoScroll(event, localFolderTreeRef.current);
           }
        }}
        onDragLeave={(event) => {
          // Same fix as the REMOTE tree above: don't clear `dropTarget`
          // when the pointer only moved onto this row's own tree-toggle/
          // tree-folder buttons.
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDropTarget(null);
          window.clearTimeout(dragExpandTimerRef.current);
        }}
        onDropCapture={(event) => {
          const source = dragSourceRef.current;
          if ((source === "remote" && canDragRemoteToLocal) || (source === "local" && !localReadOnly)) {
            event.preventDefault();
            event.stopPropagation();
            stopDragAutoScroll();
            const items = dragItemsRef.current;
            finishDrag();
            if (source === "remote") downloadRemoteItemsToLocal(items, node.path);
            else void moveLocalItems(items, node.path);
          }
        }}
      >
        <button
          className="tree-toggle"
          aria-label={`${node.expanded ? "Collapse" : "Expand"} ${node.name}`}
          onClick={() => toggleLocalFolder(node)}
        >
          {node.expanded ? "−" : "+"}
        </button>
        <button
          className="tree-folder"
          onClick={() => void run(() => loadLocalFiles(node.path))}
        >
          <span className="folder-mini" />
          {node.name}
        </button>
        {dragItems.length > 0 && dropTarget === node.path && (
          <span className="drop-label">{dragSource === "remote" ? "Download here" : "Move here"}</span>
        )}
      </div>
      {node.expanded && (
        <div className="tree-children">
          {node.loaded ? (
            node.children.map(renderLocalTreeNode)
          ) : (
            <span className="tree-loading">{t("Loading folders...")}</span>
          )}
        </div>
      )}
    </div>
  );

  const renderLocalBreadcrumbs = () => {
    const segments = localBreadcrumbSegments(localPath);
    const rootLabel = segments[0].label;
    const visibleSegments = segments.slice(1);
    return (
      <div className="pane-breadcrumbs crumbs" aria-label={t("LOCAL path")}>
        <button onClick={() => void run(() => loadLocalFiles(segments[0].target))}>
          {rootLabel}
        </button>
        {visibleSegments.map((segment, index) => (
          <React.Fragment key={`local-pane-${segment.target}-${index}`}>
            <span className="crumb-separator">›</span>
            <button onClick={() => void run(() => loadLocalFiles(segment.target))}>
              {segment.label}
            </button>
          </React.Fragment>
        ))}
      </div>
    );
  };

  const renderRemoteBreadcrumbs = () => {
    const parts = path.split("/").filter(Boolean);
    return (
      <div className="pane-breadcrumbs crumbs" aria-label={t("REMOTE path")}>
        <button onClick={() => void run(() => loadFiles(""))}>/</button>
        {parts.map((part, index) => (
          <React.Fragment key={`remote-pane-${part}-${index}`}>
            <span className="crumb-separator">›</span>
            <button
              onClick={() => void run(() => loadFiles(parts.slice(0, index + 1).join("/")))}
            >
              {part}
            </button>
          </React.Fragment>
        ))}
      </div>
    );
  };
  const remoteSourceLabel = `REMOTE (${activeLocation?.id || session.locationId || "Unknown"})`;

  const renderLocalPane = () => (
    <section
      className={`local-pane ${activePane === "local" ? "active-pane" : ""} ${isLocalElevated ? "privileged" : ""}`}
      aria-label={t("Local files")}
      onMouseDownCapture={() => setActivePane("local")}
    >
      <div className="local-pane-heading">
        <span className="sidebar-label">
          LOCAL
          {isLocalElevated && (
            <span className="privileged-badge" title={t("Running elevated: LOCAL is not confined to your home directory.")}>
              {" "}<WarningIcon size={12} /> ROOT
            </span>
          )}
        </span>
        {renderLocalBreadcrumbs()}
      </div>
      <div className="local-pane-actions">
        <button onClick={() => void run(refreshLocalFiles)} disabled={busy}>
          {t("Refresh")}
        </button>
        <button onClick={() => void run(() => loadLocalFiles(""))} disabled={busy}>
          {t("Home")}
        </button>
        <button
          className={`local-tree-toggle ${localTreeOpen ? "active" : ""}`}
          onClick={() => setLocalTreeOpen((open) => !open)}
          aria-pressed={localTreeOpen}
            aria-label={t(localTreeOpen ? "Hide folder tree" : "Show folder tree")}
            title={t(localTreeOpen ? "Hide folder tree" : "Show folder tree")}
        >
          {localTreeOpen ? <ChevronLeftIcon /> : <ChevronRightIcon />}
        </button>
        <span className="view-switch">
          <button
            className={localViewMode === "details" ? "active" : ""}
            onClick={() => setLocalViewMode("details")}
          >
            {t("Details")}
          </button>
          <button
            className={localViewMode === "grid" ? "active" : ""}
            onClick={() => setLocalViewMode("grid")}
          >
            {t("Grid")}
          </button>
        </span>
        <span className="view-switch local-sort-group" role="group" aria-label={t("Sort LOCAL files")}>
          <button
            type="button"
            className={`directory-first-toggle${localDirectoriesFirst ? " active" : ""}`}
            aria-label={t("Keep folders first")}
            aria-pressed={localDirectoriesFirst}
            title={localDirectoriesFirst ? "Folders first: on" : "Folders first: off"}
            onClick={() => setLocalDirectoriesFirst((current) => !current)}
          >
            <span aria-hidden="true" />
          </button>
          {(["name", "modified", "size"] as ColumnKey[]).map((column) => (
            <button
              key={column}
              type="button"
              className={localSortKey === column ? "active" : ""}
              aria-label={`Sort by ${column}`}
              aria-pressed={localSortKey === column}
              onClick={() => toggleSort(
                column,
                localSortKey,
                setLocalSortKey,
                setLocalSortDirection,
                localSortDirection,
              )}
            >
              {column[0].toUpperCase() + column.slice(1)}
              {localSortKey === column && (
                <span className="sort-indicator" aria-hidden="true">
                  {localSortDirection === "asc" ? <SortAscIcon size={11} /> : <SortDescIcon size={11} />}
                </span>
              )}
            </button>
          ))}
        </span>
      </div>
      <div
        className={`local-pane-body ${dragSource === "remote" && canDragRemoteToLocal && paneDragHover === "local" ? "drop-target" : ""}`}
        onDragEnter={enterPaneDragHover("local")}
        onDragOver={(event) => {
          if (notifyExternalFileDrag(event)) return;
          if (dragSourceRef.current === "remote" && canDragRemoteToLocal && dragItemsRef.current.length) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }
        }}
        onDragLeave={leavePaneDragHover("local")}
        onDropCapture={(event) => {
          if (isExternalFileDrag(event)) {
            event.preventDefault();
            event.stopPropagation();
            notifyExternalFileDrag(event);
            return;
          }
          // If the drop landed on a folder-tree node inside the LOCAL tree
          // panel, let it fall through to that node's own onDropCapture
          // (which downloads into that specific folder) instead of always
          // downloading into the currently browsed `localPath` here.
          if ((event.target as HTMLElement).closest(".local-pane-tree")) return;
          if (dragSourceRef.current === "remote" && canDragRemoteToLocal) {
            event.preventDefault();
            event.stopPropagation();
            setPaneDragHover("");
            downloadRemoteItemsToLocal(dragItemsRef.current);
          }
        }}
      >
        {localTreeOpen && (
          <>
            <div
              className="local-pane-tree"
              ref={localFolderTreeRef}
              style={{ flexBasis: `${localTreeWidth}px` }}
              onDragLeave={stopDragAutoScroll}
              onDrop={stopDragAutoScroll}
            >
              {localTrees.map(renderLocalTreeNode)}
            </div>
            <div
              className="pane-resize-handle"
              onPointerDown={beginLocalTreeResize}
              role="separator"
              aria-orientation="vertical"
              aria-label={t("Resize LOCAL folder tree")}
            />
          </>
        )}
        {localViewMode === "grid" ? (
          <div
            className="file-grid local-file-grid"
            ref={localFileListRef}
            onMouseDown={(event) => beginMarqueeSelect(event, "local", localFileListRef.current)}
          >
            {showLocalUp() && (
              <article
                className={`file-tile file-tile-dotdot ${dropTarget === localParentPath(localPath) ? "drop-target" : ""}`}
                onDragOver={(event) => {
                 if (!localReadOnly && dragSourceRef.current === "local" && isValidMoveTarget(dragItemsRef.current, localParentPath(localPath))) {
                    event.preventDefault();
                    setDropTarget(localParentPath(localPath));
                  }
                }}
                onDrop={(event) => {
                 if (!localReadOnly && dragSourceRef.current === "local") {
                    event.preventDefault();
                    event.stopPropagation();
                    const items = dragItemsRef.current;
                    finishDrag();
                    void moveLocalItems(items, localParentPath(localPath));
                  }
                }}
                onClick={() => void run(() => loadLocalFiles(localParentPath(localPath)))}
              >
                <span className="tile-icon glyph-folder" aria-hidden="true" />
                <strong>../</strong>
                <span>{t("Parent folder")}</span>
              </article>
            )}

            {sortedLocalFiles.map((file) => (
              <article
                key={file.path}
                data-path={file.path}
                className={`file-tile ${localSelected.includes(file.path) ? "selected" : ""} ${dropTarget === file.path ? "drop-target" : ""}`}
                draggable
                onDragStart={(event) => beginLocalDrag(event, file)}
                onDragEnd={finishDragAfterDrop}
                onDragOver={(event) => {
                   if (!localReadOnly && file.isDirectory && dragSourceRef.current === "local" && isValidMoveTarget(dragItemsRef.current, file.path)) {
                    event.preventDefault();
                    setDropTarget(file.path);
                  }
                }}
                onDrop={(event) => {
                   if (!localReadOnly && file.isDirectory && dragSourceRef.current === "local") {
                    event.preventDefault();
                    event.stopPropagation();
                    const items = dragItemsRef.current;
                    finishDrag();
                    void moveLocalItems(items, file.path);
                  }
                }}
                onClick={(event) => selectLocalFile(file, event)}
                onDoubleClick={() => {
                  if (file.isDirectory) void run(() => loadLocalFiles(file.path));
                  else openLocalViewer(file.path);
                }}
                onContextMenu={(event) => {
                  const point = contextMenuPoint(event);
                  if (!point) return;
                  setActivePane("local");
                  if (!localSelected.includes(file.path)) setLocalSelected([file.path]);
                  setContextMenuStyle({ visibility: "hidden" });
                  setContextMenu(point);
                }}
              >
                <span className={`tile-icon ${file.isDirectory ? "glyph-folder" : "glyph-file"}`} aria-hidden="true" />
                <strong>{file.name}</strong>
                <span>{t(file.isDirectory ? "File folder" : "File")}</span>
                <small>{file.isDirectory ? "--" : formatSize(file.size, toIntlLocale())}</small>
              </article>
            ))}
            {!localFiles.length && !localPath && <span className="muted">{t("This folder is empty.")}</span>}
          </div>
        ) : (
        <div
          className="local-file-list"
          ref={localFileListRef}
          onMouseDown={(event) => beginMarqueeSelect(event, "local", localFileListRef.current)}
        >
          {showLocalUp() && (
            <button
              className={`local-file local-file-dotdot ${dropTarget === localParentPath(localPath) ? "drop-target" : ""}`}
              onDragOver={(event) => {
                if (!localReadOnly && dragSourceRef.current === "local" && isValidMoveTarget(dragItemsRef.current, localParentPath(localPath))) {
                  event.preventDefault();
                  setDropTarget(localParentPath(localPath));
                }
              }}
              onDrop={(event) => {
                if (!localReadOnly && dragSourceRef.current === "local") {
                  event.preventDefault();
                  event.stopPropagation();
                  const items = dragItemsRef.current;
                  finishDrag();
                  void moveLocalItems(items, localParentPath(localPath));
                }
              }}
              onClick={() => void run(() => loadLocalFiles(localParentPath(localPath)))}
            >
              <span className="glyph-folder" aria-hidden="true" />
              <span className="local-file-name">../</span>
            </button>
          )}

          {sortedLocalFiles.map((file) => (
            <button
              key={file.path}
              data-path={file.path}
              className={`local-file ${localSelected.includes(file.path) ? "selected" : ""} ${dropTarget === file.path ? "drop-target" : ""}`}
              draggable
              onDragStart={(event) => beginLocalDrag(event, file)}
              onDragEnd={finishDragAfterDrop}
              onDragOver={(event) => {
                   if (!localReadOnly && file.isDirectory && dragSourceRef.current === "local" && isValidMoveTarget(dragItemsRef.current, file.path)) {
                  event.preventDefault();
                  setDropTarget(file.path);
                }
              }}
              onDrop={(event) => {
                   if (!localReadOnly && file.isDirectory && dragSourceRef.current === "local") {
                  event.preventDefault();
                  event.stopPropagation();
                  const items = dragItemsRef.current;
                  finishDrag();
                  void moveLocalItems(items, file.path);
                }
              }}
              onClick={(event) => selectLocalFile(file, event)}
              onDoubleClick={() => {
                if (file.isDirectory) void run(() => loadLocalFiles(file.path));
                else openLocalViewer(file.path);
              }}
              onContextMenu={(event) => {
                const point = contextMenuPoint(event);
                if (!point) return;
                setActivePane("local");
                if (!localSelected.includes(file.path)) setLocalSelected([file.path]);
                setContextMenuStyle({ visibility: "hidden" });
                setContextMenu(point);
              }}
            >
              <span className={file.isDirectory ? "glyph-folder" : "glyph-file"} aria-hidden="true" />
              <span className="local-file-name">{file.name}</span>
              <small>{file.isDirectory ? t("Folder") : formatSize(file.size, toIntlLocale())}</small>
            </button>
          ))}
          {!localFiles.length && !localPath && <span className="muted">{t("This folder is empty.")}</span>}
        </div>
        )}
      </div>
      <div className="local-pane-footer">{formatQuantity(localFiles.length, "item", "items")}</div>
    </section>
  );

  const localBar = useCommandbarOverflow();
  const remoteBar = useCommandbarOverflow();
  const [restBarHost, setRestBarHost] = useState<HTMLElement | null>(null);

  const renderRestEntryPicker = () => {
    const groups: ContextPickerGroup[] = managedSessions
      .map((workspace) => ({ label: workspace.name, options: workspace.restApiEntries.map((entry) => ({ id: entry.id, label: entry.name, detail: entry.baseUrl, selected: entry.id === activeRestEntryId })) }))
      .filter((group) => group.options.length);
    const activeEntry = (restWorkspace?.restApiEntries || []).find((entry) => entry.id === activeRestEntryId);
    const select = (id: string) => {
      const owner = managedSessions.find((item) => item.restApiEntries.some((entry) => entry.id === id));
      if (!owner) return;
      setWorkspaceSessionId(owner.id);
      setActiveRestEntryId(id);
    };
    return <ContextPicker label={t("REST Entry")} value={activeEntry?.name || t("No REST Entry")} groups={groups} onSelect={select} disabled={busy} />;
  };

  // What the Functions menu offers: every API Location (offline ones disabled)
  // and every saved SSH entry (openable once it is connected in the Terminal;
  // one SFTP window per entry).
   const paneRemoteChoices: PaneLocationChoice[] = session.localOnly ? [] : locations.map((location) => ({
    id: location.id,
    label: location.displayName,
    detail: location.id,
    available: location.status === "online",
    disabledReason: t("{{name}} is {{status}}", { name: location.displayName, status: t(location.status || "unavailable") }),
    selected: location.id === session.locationId,
  }));
  const sshEntries = managedSessions.flatMap((workspace) => workspace.sshEntries.map((entry) => ({ entry, workspaceName: workspace.name })));
  const sshEntryLabel = (entry: SshProfile) => {
    const base = entry.name || `${entry.username}@${entry.host}`;
    // Two entries with the same name must stay distinguishable in the taskbar.
    return sshEntries.filter((other) => (other.entry.name || `${other.entry.username}@${other.entry.host}`) === base).length > 1
      ? `${base} (${entry.username}@${entry.host})`
      : base;
  };
  // Native "Open in New Window" terminals report their connection state here.
  const sshPopups = useSyncExternalStore(subscribeSshPopups, getSshPopupSnapshot, getSshPopupSnapshot);
  const paneSftpChoices: PaneLocationChoice[] = sshEntries.map(({ entry, workspaceName }) => ({
    id: entry.id,
    label: sshEntryLabel(entry),
    detail: `${workspaceName} · ${entry.username}@${entry.host}`,
    available: isSshEntryConnected(entry.id, sshPaneStates, sshPopups),
    disabledReason: "Not connected - connect it from the Terminal menu (SSH pane or its own SSH window) first",
    selected: paneOpenIds.includes(sftpWindowId(entry.id)),
  }));
  // Terminal menu in the dock: every Workspace (also the empty ones, so the menu
  // can tell "no Workspace" from "no SSH entry") with its entries' live state.
  const paneTerminalWorkspaces: PaneTerminalWorkspace[] = managedSessions.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    entries: workspace.sshEntries.map((entry) => ({
      entryId: entry.id,
      label: sshEntryLabel(entry),
      detail: `${entry.username}@${entry.host}${entry.port && entry.port !== 22 ? `:${entry.port}` : ""}`,
      connected: isSshEntryConnected(entry.id, sshPaneStates, sshPopups),
    })),
  }));
  const vncEntriesByWorkspace = managedSessions.map((workspace) => ({ workspace, entries: workspace.proxmoxVncEntries }));
  const allVncEntries = vncEntriesByWorkspace.flatMap(({ workspace, entries }) => entries.map((entry) => ({ workspace, entry })));
  const vncEntryLabel = (entry: ProxmoxVncEntry) => {
    const duplicates = allVncEntries.filter((candidate) => candidate.entry.name === entry.name);
    return duplicates.length > 1 ? `${entry.name} (${entry.baseUrl})` : entry.name;
  };
  const paneVncWorkspaces: PaneVncWorkspace[] = managedSessions.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    entries: workspace.proxmoxVncEntries.map((entry) => ({
      entryId: entry.id,
      label: vncEntryLabel(entry),
      detail: `${entry.baseUrl} · ${entry.node || t("No node")}/${entry.vmid || t("No VMID")}`,
    })),
  }));
  const vncEntryIds = allVncEntries.map(({ entry }) => entry.id);
  const vncFlowWindowIds: PaneWindowId[] = [
    ...(desktopSettings.proxmoxVncModeEnabled ? [vncPickerWindowId("direct")] : []),
    ...(desktopSettings.proxmoxVncModeEnabled ? vncPickerEntryIds.filter((entryId) => vncEntryIds.includes(entryId)).map(vncPickerWindowId) : []),
    ...(desktopSettings.proxmoxVncModeEnabled ? Object.values(vncScreenSessions).filter((screen) => !screen.entry || vncEntryIds.includes(screen.entry.id)).flatMap((screen) => [vncScreenWindowId(screen.id), ...(screen.entry ? [vncFilesWindowId(screen.id)] : [])]) : []),
  ];
  const vncPickerPaneEntries = allVncEntries;
  const vncScreenPaneSessions = Object.values(vncScreenSessions).map((screen) => {
    if (!screen.entry) return screen;
    const latestEntry = allVncEntries.find(({ entry }) => entry.id === screen.entry!.id)?.entry;
    if (!latestEntry) return screen;
    return {
      ...screen,
      entry: {
        ...screen.entry,
        hostSshUsername: latestEntry.hostSshUsername,
        hostSshPort: latestEntry.hostSshPort,
        hostSshPrivateKeyPath: latestEntry.hostSshPrivateKeyPath,
        vmSshProfiles: latestEntry.vmSshProfiles,
      },
    };
  });
  // Windows Terminal / Command Prompt are launched through the Windows-only `open_local_terminal`.
  const localShellsAvailable = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const remoteWindowTitle = `Remote · ${activeLocation?.displayName || session.locationId || "No Location"}`;
  const entryIds = sshEntries.map(({ entry }) => entry.id);
  const paneTitles: Record<string, string> = { local: "Local", remote: remoteWindowTitle, rest: "RestAPI" };
  const paneSubtitles: Record<string, string> = { local: localPath ? `~/${localPath}` : "~", remote: path ? `/${path}` : "/" };
  for (const { entry } of sshEntries) {
    paneTitles[sftpWindowId(entry.id)] = `SFTP · ${sshEntryLabel(entry)}`;
    paneSubtitles[sftpWindowId(entry.id)] = sftpPaths[entry.id] || "/";
  }
  paneTitles[vncPickerWindowId("direct")] = "Direct VNC Setup";
  paneSubtitles[vncPickerWindowId("direct")] = "Host and port";
  for (const { entry } of allVncEntries) {
    paneTitles[vncPickerWindowId(entry.id)] = `VM · ${vncEntryLabel(entry)}`;
    paneSubtitles[vncPickerWindowId(entry.id)] = entry.baseUrl;
  }
  for (const screen of vncScreenPaneSessions) {
    const title = screen.entry ? vncEntryLabel(screen.entry) : "Direct VNC";
    paneTitles[vncScreenWindowId(screen.id)] = `VNC · ${title}`;
    paneSubtitles[vncScreenWindowId(screen.id)] = screen.vm ? `${screen.vm.node} · VMID ${screen.vm.vmid}` : screen.directHost || "";
    if (screen.entry && screen.vm) {
      paneTitles[vncFilesWindowId(screen.id)] = `Files · ${screen.vm.name || `VM ${screen.vm.vmid}`}`;
      paneSubtitles[vncFilesWindowId(screen.id)] = `${screen.entry.name} · ${screen.vm.node}`;
    }
  }
  // Every "Open SSH" is its own terminal window: `ssh:<entryId>#<n>` is shown as `<entry>_<n>`.
  // PaneDesktop asks for the name of every SSH window it renders, so a new window is titled
  // from its first frame (the list of open ids below only reaches this component afterwards).
  const sshEntryById = new Map(sshEntries.map(({ entry }) => [entry.id, entry]));
  const sshPaneInfo = (entryId: string, instance: number) => {
    const entry = sshEntryById.get(entryId);
    return entry ? { entry, name: `${sshEntryLabel(entry)}_${instance}`, subtitle: `${entry.username}@${entry.host}` } : null;
  };
  const openSshPanes = paneOpenIds.flatMap((id) => {
    const entryId = sshPaneEntryIdOf(id);
    const instance = sshPaneInstanceOf(id);
    const info = entryId === null || instance === null ? null : sshPaneInfo(entryId, instance);
    return info ? [{ id, entry: info.entry, name: info.name }] : [];
  });

  // Closing an SSH pane ends its session; a recording that was never saved is only discarded after a confirmation.
  const requestPaneClose = async (id: PaneWindowId) => {
    const vncSessionId = vncScreenSessionIdOf(id);
    if (vncSessionId) {
      const screen = vncScreenSessions[vncSessionId];
      const entryId = screen?.entry?.id;
      if (entryId) {
        const sessionId = screen.proxmoxSessionId || vncAuthSessions[entryId];
        const anotherScreenUsesSession = Boolean(sessionId && Object.entries(vncScreenSessions).some(
          ([otherScreenId, otherScreen]) => otherScreenId !== vncSessionId && otherScreen.proxmoxSessionId === sessionId,
        ));
        if (!anotherScreenUsesSession) {
          if (sessionId) await invoke("proxmox_logout", { sessionId }).catch(() => undefined);
          setVncAuthSessions((current) => {
            if (sessionId && current[entryId] !== sessionId) return current;
            const next = { ...current };
            delete next[entryId];
            return next;
          });
          if (!sessionId || !vncAuthSessions[entryId] || vncAuthSessions[entryId] === sessionId) {
            setVncVmLists((current) => { const next = { ...current }; delete next[entryId]; return next; });
            setVncPickerEntryIds((current) => current.filter((candidateId) => candidateId !== entryId));
          }
        }
      }
      setVncScreenSessions((current) => { const next = { ...current }; delete next[vncSessionId]; return next; });
      setVncFileBrowsers((current) => { const next = { ...current }; delete next[vncSessionId]; return next; });
      return true;
    }
    if (!sshPaneStatesRef.current[id]?.recordingUnsaved) return true;
    const name = openSshPanes.find((pane) => pane.id === id)?.name;
      return requestConfirmation(t("{{name}} has a recording that was not saved. Close it and discard the recording?", { name: name ? `SSH · ${name}` : t("This SSH window") }), t("Close SSH window"));
  };
  const hasUnsavedPaneRecording = () => Object.values(sshPaneStatesRef.current).some((state) => Boolean(state?.recordingUnsaved));

  // Each Location window has its own toolbar. `pane` replaces the shared
  // `activePane` for what the toolbar *shows*; clicking anywhere in a window
  // also makes it the active pane, so the actions act on the same pane.
  const renderCommandbar = (pane: "local" | "remote") => {
    const activePane = pane;
    const bar = pane === "local" ? localBar : remoteBar;
    const commandBarOverflow = bar.overflow;
    const lastUndo = ownUndoStack[ownUndoStack.length - 1];
    const undoTitle = lastUndo ? `Undo: ${lastUndo.description}` : "No operation to undo";
    const remoteReady = Boolean(session.locationId);
    const viewDisabled = activePane === "local"
      ? busy || localSelectedItems.length !== 1 || localSelectedItems[0].isDirectory
      : busy ||
        !locationOnline ||
        selectedItems.length !== 1 ||
        selectedItems[0].isDirectory ||
        !hasCapability("read");
    const renameDisabled = activePane === "local"
      ? localReadOnly || busy || localSelectedItems.length !== 1
      : busy || selectedItems.length !== 1 || !remoteReady;
    const shareDisabled =
      busy ||
      activePane === "local" ||
      !locationOnline ||
      selectedItems.length !== 1 ||
      selectedItems[0].isDirectory ||
      !hasCapability("share");
    const deleteDisabled = activePane === "local"
      ? true
      : busy || !selectedItems.length || !remoteReady;
    const newFolderDisabled = activePane === "local" ? localReadOnly || busy : busy || !remoteReady;
    const downloadDisabled = busy || !selectedItems.length || !(locationOnline && hasCapability("read"));
    const selectAll = () =>
      activePane === "local"
        ? setLocalSelected(
            localSelected.length === localFiles.length
              ? []
              : sortedLocalFiles.map((file) => file.path),
          )
        : remotePage ? void run(() => loadFiles(path, true, true)) : setSelected(
            selected.length === files.length
              ? []
              : sortedFiles.map((file) => file.path),
          );
    return (
      <nav ref={bar.setRef} className="commandbar" aria-label={t("File actions")} onPointerDownCapture={() => setActivePane(pane)}>
        <button className="primary" onClick={() => void upload()} disabled={busy || !remoteReady}>
          {t("Upload")}
        </button>
        {!commandBarOverflow && <>
          <button onClick={createFolder} disabled={newFolderDisabled}>
            {t("New folder")}
          </button>
          <span className="divider" />
          <button disabled={downloadDisabled} onClick={download}>
            {t("Download")}
          </button>
        </>}
        {commandBarOverflow ? (
          <CommandBarOverflowMenu
            label={t("More actions")}
            actions={[
              { key: "new-folder", label: t("New folder"), disabled: newFolderDisabled, onClick: createFolder },
              { key: "download", label: t("Download"), disabled: downloadDisabled, onClick: download },
              {
                key: "view",
                label: t("View"),
                disabled: viewDisabled,
                onClick: () =>
                  activePane === "local"
                    ? openLocalViewer(localSelectedItems[0].path)
                    : openRemoteViewer(selectedItems[0]),
              },
              { key: "rename", label: t("Rename"), disabled: renameDisabled, onClick: rename },
              { key: "share", label: t("Share"), disabled: shareDisabled, onClick: share },
              { key: "delete", label: t("Delete"), disabled: deleteDisabled, onClick: remove },
              { key: "undo", label: t("Undo"), disabled: busy || !ownUndoStack.length, title: undoTitle, onClick: undoLastOperation },
              { key: "select-all", label: t("Select all"), onClick: selectAll },
              { key: "refresh", label: t("Refresh"), disabled: busy, onClick: () => void run(refreshActivePane) },
            ]}
          />
        ) : (
          <>
            <button
              disabled={viewDisabled}
              onClick={() =>
                activePane === "local"
                  ? openLocalViewer(localSelectedItems[0].path)
                  : openRemoteViewer(selectedItems[0])
              }
            >
              {t("View")}
            </button>
            <button disabled={renameDisabled} onClick={rename}>
              {t("Rename")}
            </button>
            <button disabled={shareDisabled} onClick={share}>
              {t("Share")}
            </button>
            <button disabled={deleteDisabled} onClick={remove}>
              {t("Delete")}
            </button>
            <button disabled={busy || !ownUndoStack.length} onClick={undoLastOperation} title={undoTitle}>
              {t("Undo")}
            </button>
            <span className="divider" />
            <button onClick={selectAll}>
              {t("Select all")}
            </button>
          </>
        )}
        {pane === "remote" && <span className="view-switch">
          <button
            className={viewMode === "details" ? "active" : ""}
            onClick={() => setViewMode("details")}
          >
            {t("Details")}
          </button>
          <button
            className={viewMode === "grid" ? "active" : ""}
            onClick={() => setViewMode("grid")}
          >
            {t("Grid")}
          </button>
        </span>}
        {!commandBarOverflow && <button onClick={() => void run(refreshActivePane)} disabled={busy}>{t("Refresh")}</button>}
      </nav>
    );
  };

  const renderLocalWindow = () => (
    <div className="pane-window-content">
      {renderCommandbar("local")}
      <div className="desktop-workspace pane-local-workspace">
        {renderLocalPane()}
      </div>
    </div>
  );

  const renderRemoteWindow = () => (
    <div className="pane-window-content">
      {renderCommandbar("remote")}
      <div className={`desktop-workspace pane-remote-workspace${desktopSettings.collapseMainPaneEnabled && remoteFolderPaneCollapsed ? " remote-folder-pane-collapsed" : ""}`}>
        <aside aria-hidden={desktopSettings.collapseMainPaneEnabled && remoteFolderPaneCollapsed} className="desktop-folder-tree" style={{ flexBasis: `${folderPaneWidth}px`, width: `${folderPaneWidth}px` }} onMouseDownCapture={() => setActivePane("remote")}>
          <span className="sidebar-label">{t("Folders")}</span>
          <div className="folder-pane">
            <div
              id="folders"
              ref={folderTreeRef}
              className="folder-tree-scroll"
              onDragOver={(event) => handleDragAutoScroll(event, folderTreeRef.current)}
              onDragLeave={stopDragAutoScroll}
              onDrop={stopDragAutoScroll}
            >
              {renderTreeNode(folderTree)}
            </div>
            <PersistentScrollbar targetRef={folderTreeRef} label={t("Folders")} controlsId="folders" />
          </div>
        </aside>
        {desktopSettings.collapseMainPaneEnabled
          ? <div className="remote-main-pane-collapse-controls" role="group" aria-label={t("Remote folder pane visibility")}>
              <button type="button" onClick={() => setRemoteFolderPaneCollapsed(true)} disabled={remoteFolderPaneCollapsed} aria-label={t("Collapse Remote folders pane")} title={t("Collapse Remote folders pane")}><ChevronLeftIcon /></button>
              <button type="button" onClick={() => setRemoteFolderPaneCollapsed(false)} disabled={!remoteFolderPaneCollapsed} aria-label={t("Restore Remote folders pane")} title={t("Restore Remote folders pane")}><ChevronRightIcon /></button>
            </div>
          : <PaneResizeHandle ariaLabel={t("Resize Folders and REMOTE panes")} onStart={beginPaneResize} onMove={(event) => resizePane(event.nativeEvent)} onEnd={stopPaneResize} />}
        <section
          className={`desktop-content ${activePane === "remote" ? "active-pane" : ""}`}
          onMouseDownCapture={() => setActivePane("remote")}
        >
          <div className="content-heading">
            <div>
              <span className="eyebrow">{remoteSourceLabel}</span>
              <div className="remote-navigation-row">
                {searching ? <h1>{t('Search results for "{{query}}"', { query: search })}</h1> : renderRemoteBreadcrumbs()}
                {canSearchRemote && renderSearchControl()}
              </div>
            </div>
          </div>
          <div className="remote-status-row" aria-label={t("Remote status")}>
            {remotePage && <button type="button" disabled={busy} onClick={() => void run(() => loadFiles(path, true))}>
              {t("Load more")} ({files.length}/{remotePage.total})
            </button>}
            <span className="selection-count" aria-live="polite">
              {selectedItems.length > 0 ? t("{{count}} selected", { count: selectedItems.length }) : ""}
            </span>
            {notice && (
              <output className="notice transfer-notice" role="status" title={notice}>
                {notice}
              </output>
            )}
          </div>
          {shareUrl && (
            <div className="share-link">
              <label>
                {t("Share link")}
                <input
                  readOnly
                  value={shareUrl}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
              <button
                onClick={() =>
                  void navigator.clipboard
                    .writeText(shareUrl)
                    .then(() => notify(t("Share link copied.")))
                    .catch((error) => setNotice(formatUiError(error, t)))
                }
              >
                {t("Copy link")}
              </button>
              <button onClick={() => setShareUrl("")}>{t("Close")}</button>
            </div>
          )}
          <div className="file-pane">
            <div
              id="files"
              ref={fileAreaRef}
              onScroll={({ currentTarget: area }) => {
                if (remotePage && !busy && !listingRequest.current && area.scrollHeight - area.scrollTop - area.clientHeight < 240) {
                  void run(() => loadFiles(path, true));
                }
              }}
              className={`file-area ${dragSource === "local" && canDragLocalToRemote && paneDragHover === "remote" ? "drop-target" : ""}`}
              onDragEnter={enterPaneDragHover("remote")}
              onDragOver={(event) => {
                handleDragAutoScroll(event, fileAreaRef.current);
                if (notifyExternalFileDrag(event)) return;
                if (dragSourceRef.current === "local" && canDragLocalToRemote && dragItemsRef.current.length) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "copy";
                }
              }}
              onDragLeave={(event) => {
                stopDragAutoScroll();
                leavePaneDragHover("remote")(event);
              }}
              onMouseDown={(event) => beginMarqueeSelect(event, "remote", fileAreaRef.current)}
              onDropCapture={(event) => {
                stopDragAutoScroll();
                if (isExternalFileDrag(event)) {
                  event.preventDefault();
                  event.stopPropagation();
                  notifyExternalFileDrag(event);
                  return;
                }
                if (dragSourceRef.current === "local" && canDragLocalToRemote) {
                  event.preventDefault();
                  event.stopPropagation();
                  setPaneDragHover("");
                  const items = dragItemsRef.current;
                  uploadLocalItemsToRemote(items, path);
                }
              }}
            >
              {viewMode === "grid" ? (
              <div className="file-grid">
                {showRemoteUp && (
                  <article
                    className={`file-tile file-tile-dotdot ${dropTarget === parentPath(path) ? "drop-target" : ""}`}
                    onDragOver={(event) => {
                      const destination = parentPath(path);
                      if (canDropOnRemote(destination)) {
                        event.preventDefault();
                        setDropTarget(destination);
                      }
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      const destination = parentPath(path);
                      const items = dragItemsRef.current;
                      const source = dragSourceRef.current;
                      finishDrag();
                      void moveItems(items, destination, source);
                    }}
                    onClick={() => void run(() => loadFiles(parentPath(path)))}
                  >
                    <span className="tile-icon glyph-folder" aria-hidden="true" />
                    <strong>../</strong>
                    <span>{t("Parent folder")}</span>
                  </article>
                )}

                {sortedFiles.map((file) => (
                  <article
                    key={file.path}
                    data-path={file.path}
                    className={`file-tile ${selectedPaths.has(file.path) ? "selected" : ""} ${dropTarget === file.path ? "drop-target" : ""}`}
                    draggable
                     onDragStart={(event) => beginRemoteDrag(event, file)}
                    onDragEnd={finishDragAfterDrop}
                    onDragOver={(event) => {
                      if (
                        file.isDirectory &&
                        canDropOnRemote(file.path)
                      ) {
                        event.preventDefault();
                        setDropTarget(file.path);
                      }
                    }}
                    onDrop={(event) => {
                      if (file.isDirectory) {
                        event.preventDefault();
                        event.stopPropagation();
                        const items = dragItemsRef.current;
                        const source = dragSourceRef.current;
                        finishDrag();
                        void moveItems(items, file.path, source);
                      }
                    }}
                     onClick={(event) => selectFile(file, event)}
                    onDoubleClick={() =>
                      file.isDirectory
                        ? void run(() => loadFiles(file.path))
                        : downloadToCurrentLocalFolder()
                    }
                    onContextMenu={(event) => {
                      const point = contextMenuPoint(event);
                      if (!point) return;
                      if (!selectedPaths.has(file.path))
                        setSelected([file.path]);
                      setContextMenuStyle({ visibility: "hidden" });
                      setContextMenu(point);
                    }}
                  >
                    <span className="tile-icon">
                      <span className={file.isDirectory ? "glyph-folder" : "glyph-file"} aria-hidden="true" />
                    </span>
                    <strong>{file.name}</strong>
                    <span>{t(file.isDirectory ? "File folder" : "File")}</span>
                    <small>
                      {file.isDirectory
                        ? t("Drop files here")
                        : formatSize(file.size, toIntlLocale())}
                    </small>
                  </article>
                ))}
              </div>
            ) : (
              <table className="file-table">
                <colgroup>
                  <col className="selection-column" />
                  <col style={{ width: `${columnWidths.name}%` }} />
                  <col style={{ width: `${columnWidths.modified}%` }} />
                  <col style={{ width: `${columnWidths.size}%` }} />
                </colgroup>
                <thead>
                  <tr>
                    <th aria-label={t("Select")} />
                    {(["name", "modified", "size"] as ColumnKey[]).map((column) => (
                      <th
                        key={column}
                        className={`resizable-column sortable-column${remoteSortKey === column ? " active" : ""}`}
                        aria-sort={remoteSortKey === column
                          ? remoteSortDirection === "asc" ? "ascending" : "descending"
                          : "none"}
                      >
                        {column === "name" && (
                          <button
                            type="button"
                            className={`directory-first-toggle${remoteDirectoriesFirst ? " active" : ""}`}
                            aria-label={t("Keep folders first")}
                            aria-pressed={remoteDirectoriesFirst}
                            title={remoteDirectoriesFirst ? "Folders first: on" : "Folders first: off"}
                            onClick={() => setRemoteDirectoriesFirst((current) => !current)}
                          >
                            <span aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => toggleSort(
                            column,
                            remoteSortKey,
                            setRemoteSortKey,
                            setRemoteSortDirection,
                            remoteSortDirection,
                          )}
                          aria-label={`Sort by ${column}`}
                        >
                          <span>{column[0].toUpperCase() + column.slice(1)}</span>
                          {remoteSortKey === column && (
                            <span className="sort-indicator" aria-hidden="true">
                              {remoteSortDirection === "asc" ? <SortAscIcon size={11} /> : <SortDescIcon size={11} />}
                            </span>
                          )}
                        </button>
                        <span
                          className="column-resize-handle"
                          onPointerDown={(event) => beginColumnResize(column, event)}
                          role="separator"
                          aria-label={`Resize ${column} column`}
                        />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {showRemoteUp && (
                    <tr
                      className={`file-row file-row-dotdot ${dropTarget === parentPath(path) ? "drop-target" : ""}`}
                      onDragOver={(event) => {
                        const destination = parentPath(path);
                        if (canDropOnRemote(destination)) {
                          event.preventDefault();
                          setDropTarget(destination);
                        }
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const destination = parentPath(path);
                        const items = dragItemsRef.current;
                        const source = dragSourceRef.current;
                        finishDrag();
                        void moveItems(items, destination, source);
                      }}
                      onClick={() => void run(() => loadFiles(parentPath(path)))}
                    >
                      <td />
                      <td colSpan={3}><span className="glyph-folder" aria-hidden="true" /> ../</td>
                    </tr>
                  )}

                  {sortedFiles.map((file) => (
                    <tr
                      key={file.path}
                      data-path={file.path}
                      draggable
                      className={`file-row ${selectedPaths.has(file.path) ? "selected" : ""} ${dropTarget === file.path ? "drop-target" : ""}`}
                           onDragStart={(event) => beginRemoteDrag(event, file)}
                      onDragEnd={finishDragAfterDrop}
                      onDragOver={(event) => {
                        if (
                          file.isDirectory &&
                          canDropOnRemote(file.path)
                        ) {
                          event.preventDefault();
                          setDropTarget(file.path);
                        }
                      }}
                      onDrop={(event) => {
                        if (file.isDirectory) {
                          event.preventDefault();
                          event.stopPropagation();
                          const items = dragItemsRef.current;
                          const source = dragSourceRef.current;
                          finishDrag();
                          void moveItems(items, file.path, source);
                        }
                      }}
                       onClick={(event) => selectFile(file, event)}
                      onDoubleClick={() =>
                        file.isDirectory
                          ? void run(() => loadFiles(file.path))
                          : downloadToCurrentLocalFolder()
                      }
                      onContextMenu={(event) => {
                        const point = contextMenuPoint(event);
                        if (!point) return;
                        if (!selectedPaths.has(file.path))
                          setSelected([file.path]);
                        setContextMenuStyle({ visibility: "hidden" });
                        setContextMenu(point);
                      }}
                    >
                      <td>
                        <input
                          aria-label={`Select ${file.name}`}
                          type="checkbox"
                          checked={selectedPaths.has(file.path)}
                          onChange={(event) =>
                            toggle(file, event.target.checked)
                          }
                          onClick={(event) => event.stopPropagation()}
                        />
                      </td>
                      <td>
                        <span className="file-name">
                          <span className={file.isDirectory ? "glyph-folder" : "glyph-file"} aria-hidden="true" /> {file.name}
                        </span>
                      </td>
                      <td className="muted">
                        {file.modified
                          ? new Date(file.modified).toLocaleString(toIntlLocale())
                          : "--"}
                      </td>
                      <td className="muted">
                        {file.isDirectory ? "--" : formatSize(file.size, toIntlLocale())}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            </div>
            <PersistentScrollbar targetRef={fileAreaRef} label={t("Files")} controlsId="files" />
          </div>
        </section>
      </div>
      <footer className="statusbar">
        <span>{formatQuantity(files.length, "item", "items")}</span>
        <span>{searching ? t("Search results") : path ? `/${path}` : "/"}</span>
      </footer>
    </div>
  );

  const renderRestWindow = () => (
    <div className="pane-window-content rest-window">
      <nav ref={setRestBarHost} className="commandbar" aria-label={t("REST API actions")}>
        {renderRestEntryPicker()}
      </nav>
      <div className="mode-workspace">
        <Suspense fallback={<div className="pane-loading">{t("Loading REST API…")}</div>}>
          <RestApiWorkspace
            workspaceName={restWorkspace?.name || t("No Workspace")}
            entries={restWorkspace?.restApiEntries || []}
             activeEntryId={activeRestEntryId}
             secrets={restSecrets}
             sessionHeaders={restSessionHeaders}
             toolbarHost={restBarHost}
            collapseMainPaneEnabled={desktopSettings.collapseMainPaneEnabled}
            onSelectEntry={setActiveRestEntryId}
            onChangeEntries={(entries) => {
              if (restWorkspace) {
                setManagedSessions((current) => current.map((workspace) => workspace.id === restWorkspace.id ? { ...workspace, restApiEntries: entries } : workspace));
                return;
              }
              const id = crypto.randomUUID();
      setManagedSessions([{ id, name: "Default", sshEntries: [], restApiEntries: entries, proxmoxVncEntries: [] }]);
              setWorkspaceSessionId(id);
            }}
            onChangeSecret={(entryId, secret) => {
              setRestSecrets((current) => ({ ...current, [entryId]: secret }));
              (Object.keys(secret) as (keyof RestApiSecret)[]).forEach((kind) => {
                const value = secret[kind];
                if (value) {
                  void invoke("rest_save_secret", { entryId, kind, value });
                } else {
                  void invoke("rest_forget_secret", { entryId, kind });
                }
              });
            }}
            onChangeSessionHeaders={(entryId, headers) => {
              const token = headers["X-Auth-Token"] || "";
              setRestSessionHeaders((current) => ({ ...current, [entryId]: token }));
              if (token) void invoke("rest_save_secret", { entryId, kind: "token", value: token });
              else void invoke("rest_forget_secret", { entryId, kind: "token" });
            }}
            onAddEntry={() => openAddRestEntryDialog(ensureRestWorkspaceId())}
            onEditEntry={(entry) => restWorkspace && openEditRestEntryDialog(restWorkspace.id, entry)}
            onRemoveEntry={(entry) => restWorkspace && removeRestEntryDirect(restWorkspace.id, entry)}
          />
        </Suspense>
      </div>
      <footer className="statusbar">
        <span>{t("{{count}} REST API entries", { count: restWorkspace?.restApiEntries.length || 0 })}</span>
        <span>{t("REST API reader")}</span>
      </footer>
    </div>
  );

  const openLogView = () => {
    setAccountOpen(false);
    void run(async () => {
      const records = await invoke<OperationLogRecord[]>("read_operation_logs");
      setOperationLogRecords(records);
      setLogViewOpen(true);
    });
  };

  const exportOperationLog = () => {
    const content = operationLogRecords.map((record) => JSON.stringify(record)).join("\n");
    void invoke<string | null>("save_text_file", { name: "nfterm-operations.jsonl", content })
      .then((savedPath) => { if (savedPath) notify(t("Operation log exported to {{path}}", { path: savedPath })); })
      .catch((error) => setNotice(formatUiError(error, t)));
  };

  const sftpDnd: SftpDndBridge = {
    dragItems,
    itemsRef: dragItemsRef,
    sourceRef: dragSourceRef,
    entryRef: dragEntryRef,
    begin: beginSftpDrag,
    finish: finishDrag,
    finishAfterDrop: finishDragAfterDrop,
    isExternalFileDrag,
    notifyExternalFileDrag,
    showCrossWindowNotice: showCrossWindowDragNotice,
  };
  const sftpTransfer: SftpTransferBridge = {
    uploadPaths: uploadPathsToSftp,
    uploadLocalItems: uploadLocalItemsToSftp,
    downloadToLocal: (entryId, items) => downloadRemoteItemsToLocal(items, localPath, entryId),
  };
  const browserOverlayOpen = accountOpen || Boolean(contextMenu) || changePasswordOpen || sharePasswordOpen
    || settingsOpen || shareLinksOpen || sessionsOpen || workspaceNameDialogOpen
    || sshEntryDialogOpen || restEntryDialogOpen || vncEntryDialogOpen
    || archiveFormatOpen || queueOpen || viewerOpen || logViewOpen || helpOpen
    || Boolean(namePrompt) || Boolean(confirmPrompt);

  return (
    <AppShell style={themeVariables} className={`explorer pane-style ${desktopSettings.glassMainEnabled ? "" : "glass-main-off"} ${desktopSettings.paneShadowEnabled ? "" : "pane-shadow-off"} ${desktopSettings.glassMenusEnabled ? "" : "glass-menus-off"} ${desktopSettings.glassDialogsEnabled ? "" : "glass-dialogs-off"}`}>
      <Suspense fallback={null}>
      <PaneDesktop
        restEnabled={desktopSettings.restApiModeEnabled}
        vncEnabled={desktopSettings.proxmoxVncModeEnabled}
        remoteEnabled={!session.localOnly}
        browserDownloadContext={{
          localFolder: localPath,
          remote: !session.localOnly ? {
            locationId: session.locationId,
            locationName: activeLocation?.displayName || session.locationId || "Remote",
            path,
            canUpload: Boolean(session.nativeSessionId && locationOnline && hasCapability("upload")),
          } : null,
        }}
        onBrowserDownloadToRemote={(downloadItem: BrowserDownloadForRemote) => enqueueBrowserUpload(downloadItem)}
        appOverlayOpen={browserOverlayOpen}
        welcomeOpen={welcomeOpen}
        welcomeOnlyFirstLaunch={welcomeOnlyFirstLaunch}
        onWelcomeDismiss={dismissWelcome}
        openRef={paneOpenWindowRef}
        titles={paneTitles}
        subtitles={paneSubtitles}
        sshPaneInfo={sshPaneInfo}
        remoteChoices={paneRemoteChoices}
        sftpChoices={paneSftpChoices}
        terminalWorkspaces={paneTerminalWorkspaces}
        vncWorkspaces={paneVncWorkspaces}
        vncFlowWindowIds={vncFlowWindowIds}
        localShellsAvailable={localShellsAvailable}
        sshPaneStates={sshPaneStates}
        onOpenLocalShell={openLocalTerminal}
        onOpenSshWindow={(workspaceId, entryId) => { void openSshEntryInNewWindow(workspaceId, entryId); }}
        onSelectVncEntry={(workspaceId, entryId) => { void beginVncEntryLogin(workspaceId, entryId); }}
        onOpenDirectVnc={openDirectVncSetup}
        onOpenEntryManager={(workspaceId) => { void openSessionsModal(workspaceId); }}
        onCreateWorkspace={startNewWorkspace}
        entryIds={entryIds}
        busy={busy}
        topRight={
          <PaneTopRight
            session={session}
            accountOpen={accountOpen}
            accountControl={accountControl}
            accountMenuStyle={accountMenuStyle}
            activeQueueCount={activeTransferQueue.length}
            onOpenQueue={() => setQueueOpen(true)}
            onAccountToggle={(event) => {
              event.stopPropagation();
              setAccountOpen((open) => !open);
            }}
            onOpenSessions={() => { setAccountOpen(false); openSessionsModal(); }}
            onOpenSettings={() => { setAccountOpen(false); setSettingsOpen(true); refreshStorageInfo(); }}
            onChangePassword={() => { setAccountOpen(false); setChangePasswordOpen(true); }}
            onOpenLogView={openLogView}
            onOpenHelp={() => { setAccountOpen(false); setHelpOpen(true); }}
            onOpenWelcomeTutorial={() => { setAccountOpen(false); setWelcomeOpen(true); }}
            onSignOut={signOut}
            locale={getAppLocale()}
            onLocaleChange={(locale) => { void changeAppLocale(locale); }}
          />
        }
        onSelectRemote={(locationId) => { void selectLocation(locationId); }}
        onWindowState={handlePaneWindowState}
        onRequestClose={requestPaneClose}
        hasUnsavedPaneRecording={hasUnsavedPaneRecording}
        confirmDiscardRecordings={() => requestConfirmation(t("An SSH window has a recording that was not saved. Close nFterm and discard it?"), t("Close nFterm"))}
      >
        <PaneBody id="local">{renderLocalWindow()}</PaneBody>
        <PaneBody id="remote">{renderRemoteWindow()}</PaneBody>
        <PaneBody id="rest">{renderRestWindow()}</PaneBody>
        <PaneBody id={vncPickerWindowId("direct")}>
          <Suspense fallback={<div className="pane-loading">{t("Loading Direct VNC…")}</div>}>
            <VncDirectSetupPane onConnect={startDirectVnc} />
          </Suspense>
        </PaneBody>
        {vncPickerPaneEntries.map(({ workspace, entry }) => (
          <PaneBody key={entry.id} id={vncPickerWindowId(entry.id)}>
            <Suspense fallback={<div className="pane-loading">{t("Loading VM picker…")}</div>}>
              <VncVmPickerPane
                entry={entry}
                vms={vncVmLists[entry.id] || []}
                authenticated={Boolean(vncAuthSessions[entry.id])}
                loading={Boolean(vncPickerLoading[entry.id])}
                error={vncPickerErrors[entry.id] || ""}
                onChangeEntry={(updates) => updateVncPickerEntry(workspace.id, entry.id, updates)}
                onConnect={(vm) => openVncScreen(entry.id, vm)}
                onRetry={() => { void beginVncEntryLogin(workspace.id, entry.id); }}
                onLogout={() => void logoutVncEntry(entry.id)}
                onEditEntry={() => { void openSessionsModal(workspace.id); openEditVncEntryDialog(workspace.id, entry); }}
              />
            </Suspense>
          </PaneBody>
        ))}
        {vncScreenPaneSessions.map((screen) => (
          <PaneBody key={screen.id} id={vncScreenWindowId(screen.id)}>
            <Suspense fallback={<div className="pane-loading">{t("Loading VNC display…")}</div>}>
              <ProxmoxVncScreenPane
                screenSessionId={screen.id}
                entry={screen.entry}
                proxmoxSessionId={screen.proxmoxSessionId}
                vms={screen.vms}
                directHost={screen.directHost}
                directPort={screen.directPort}
                onOpenFiles={screen.entry ? () => paneOpenWindowRef.current(vncFilesWindowId(screen.id)) : undefined}
                onFileTransferUpdate={updateVncFileTransfer}
              />
            </Suspense>
          </PaneBody>
        ))}
        {vncScreenPaneSessions.filter((screen) => screen.entry && screen.vm).map((screen) => (
          <PaneBody key={screen.id} id={vncFilesWindowId(screen.id)}>
            <Suspense fallback={<div className="pane-loading">{t("Loading VM files…")}</div>}>
              <VncFileTransferPane
                entry={screen.entry!}
                vmName={screen.vm!.name || `VM ${screen.vm!.vmid}`}
                vmid={screen.vm!.vmid}
                fileBrowser={vncFileBrowsers[screen.id] || {
                  visible: false, hasRoute: false, loading: false, modeLabel: "Not connected", mode: "unknown", guestIp: "", filesReady: false,
                  path: "/", files: [], filesLoading: false, filesError: "", transferError: "", canTryHostJump: false, selectedPaths: new Set(), queue: [],
                  onBack: () => undefined, onReturn: () => undefined, onNavigate: () => undefined, onToggleSelect: () => undefined,
                  onUpload: () => undefined, onDownload: () => undefined, onRefresh: () => undefined, onTryHostJump: () => undefined, onRemoveQueueItem: () => undefined,
                }}
              />
            </Suspense>
          </PaneBody>
        ))}
        {openSshPanes.map(({ id, entry, name }) => (
          <PaneBody key={id} id={id as PaneWindowId}>
            <Suspense fallback={null}>
              <SshEntryPane
                windowId={id}
                profile={entry}
                title={name}
                bracketedPasteControlEnabled={desktopSettings.bracketedPasteControlEnabled}
                onStateChange={handleSshPaneState}
                onOperationLog={writeOperationLog}
              />
            </Suspense>
          </PaneBody>
        ))}
        {sshEntries.map(({ entry }) => (
          <PaneBody key={entry.id} id={sftpWindowId(entry.id)}>
            <Suspense fallback={<div className="pane-loading">{t("Loading SFTP…")}</div>}>
              <SftpWindow
                entryId={entry.id}
                profile={entry}
                writeOperationLog={writeOperationLog}
                describeError={describeError}
                requestName={requestName}
                requestConfirmation={requestConfirmation}
                confirmDelete={desktopSettings.confirmations.delete}
                folderResizeEnabled={!!desktopSettings.collapseMainPaneEnabled}
                undoEnabled={desktopSettings.undoHistoryEnabled}
                undoEntries={undoStack}
                recordUndo={recordUndoEntry}
                removeUndo={(id) => setUndoStack((current) => current.filter((item) => item.id !== id))}
                dnd={sftpDnd}
                transfer={sftpTransfer}
                registerRefresh={registerSftpRefresh}
                onPathChange={handleSftpPathChange}
              />
            </Suspense>
          </PaneBody>
        ))}
      </PaneDesktop>
      {marqueeRect && (
        <div
          className="marquee-select"
          style={{
            position: "fixed",
            left: marqueeRect.left,
            top: marqueeRect.top,
            width: marqueeRect.width,
            height: marqueeRect.height,
            pointerEvents: "none",
            zIndex: 9999,
          }}
        />
      )}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          role="menu"
          aria-label={t("File actions")}
          style={contextMenuStyle}
          onClick={(event) => event.stopPropagation()}
        >
          {activePane === "local" ? (
            <>
              <button
                disabled={!canDragLocalToRemote || !localSelectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  uploadLocalItemsToRemote(localSelectedItems, path);
                }}
              >
                {t("Upload to REMOTE")}
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  void createFolder();
                }}
              >
                {t("New folder")}
              </button>
              <button
                disabled={localSelectedItems.length !== 1}
                onClick={() => {
                  setContextMenu(null);
                  void rename();
                }}
              >
                {t("Rename")}
              </button>
              <hr />
              <button
                disabled={!localSelectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  void compressLocalItems();
                }}
              >
                {t("Compress to .zip")}
              </button>
              <button
                disabled={localSelectedItems.length !== 1 || !isZipFile(localSelectedItems[0])}
                onClick={() => {
                  setContextMenu(null);
                  void extractLocalArchive();
                }}
              >
                {t("Extract here")}
              </button>
              <hr />
              <button
                disabled={!localSelectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  void remove();
                }}
              >
                {t("Delete")}
              </button>
            </>
          ) : (
            <>
              <button
                disabled={!selectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  download();
                }}
              >
                {t("Download")}
              </button>
              <button
                disabled={!selectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  notify(
                    t("Drag selected files to a destination folder to move them."),
                  );
                }}
              >
                {t("Move")}
              </button>
              <button
                disabled={selectedItems.length !== 1}
                onClick={() => {
                  setContextMenu(null);
                  rename();
                }}
              >
                {t("Rename")}
              </button>
              <button
                disabled={
                  selectedItems.length !== 1 || selectedItems[0].isDirectory
                }
                onClick={() => {
                  setContextMenu(null);
                  share();
                }}
              >
                {t("Share")}
              </button>
              <hr />
              <button
                disabled={!selectedItems.length}
                onClick={() => {
                  setContextMenu(null);
                  remove();
                }}
              >
                {t("Delete")}
              </button>
            </>
          )}
        </div>
      )}
       {changePasswordOpen && (
        <div
          className="modal-cover"
          onMouseDown={() => setChangePasswordOpen(false)}
        >
          <div
            className="modal"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <h2>{t("Change password")}</h2>
            <form onSubmit={changePassword}>
              <p>{t("Changing your password signs this device out.")}</p>
              <label>
                {t("Current password")}
                <input
                  name="currentPassword"
                  type="password"
                  autoFocus
                  required
                />
              </label>
              <label>
                {t("New password")}
                <input
                  name="newPassword"
                  type="password"
                  minLength={6}
                  required
                />
              </label>
              <label>
                {t("Confirm new password")}
                <input
                  name="confirmPassword"
                  type="password"
                  minLength={6}
                  required
                />
              </label>
              <div className="modal-actions">
                <button
                  type="button"
                  onClick={() => setChangePasswordOpen(false)}
                >
                  {t("Cancel")}
                </button>
                <button className="confirm" type="submit" disabled={busy}>
                  {t("Change password")}
                </button>
              </div>
            </form>
           </div>
          </div>
        )}
        {sharePasswordOpen && (
          <SharePasswordDialog
            sharePasswordDraft={sharePasswordDraft}
            setSharePasswordDraft={setSharePasswordDraft}
            onClose={() => setSharePasswordOpen(false)}
            onCreate={(password) => void createShareLink(password)}
          />
        )}
        {settingsOpen && (
          <SettingsModal
            desktopSettings={desktopSettings}
            setDesktopSettings={setDesktopSettings}
            settingsPanel={settingsPanel}
            setSettingsPanel={setSettingsPanel}
            themeSnapshot={themeSnapshotRef.current}
            storageInfo={storageInfo}
            modalStyle={modalStyle("settings")}
            onDragStart={beginModalDrag("settings")}
            onClose={() => setSettingsOpen(false)}
            onSave={() => { localStorage.setItem(desktopSettingsKey, JSON.stringify(desktopSettings)); notify(t("Desktop settings saved.")); }}
            onManageShareLinks={() => { setSettingsOpen(false); openShareLinks(); }}
            canManageShareLinks={Boolean(session.token)}
            onClearHistory={clearHistory}
            onClearLogs={clearLogs}
          />
        )}
        {shareLinksOpen && (
          <ShareLinksModal
            shareLinks={shareLinks}
            shareLinksLoading={shareLinksLoading}
            shareLinkGroups={shareLinkGroups}
            isAdmin={session.role === "admin"}
            modalStyle={modalStyle("share-links")}
            onDragStart={beginModalDrag("share-links")}
            onClose={() => setShareLinksOpen(false)}
            onRefresh={() => void loadShareLinks()}
            shareLinkUrl={shareLinkUrl}
            shareLinkStatus={shareLinkStatus}
            onCopyLink={(link, kind) => void copyManagedShareLink(link, kind)}
            onRevokeLink={revokeManagedShareLink}
            onClearRevoked={deleteRevokedShareLink}
            onClearExpired={deleteExpiredShareLink}
          />
        )}
        {sessionsOpen && (
          <SessionsModal
            managedSessions={managedSessions}
            workspaceSessionId={workspaceSessionId}
            activeManagedWorkspace={activeManagedWorkspace}
            sessionFormError={sessionFormError}
            lastSavedSessionId={lastSavedSessionId}
            restApiModeEnabled={desktopSettings.restApiModeEnabled}
            proxmoxVncModeEnabled={desktopSettings.proxmoxVncModeEnabled}
            modalStyle={modalStyle("sessions")}
            onDragStart={beginModalDrag("sessions")}
            onClose={() => setSessionsOpen(false)}
            setWorkspaceSessionId={setWorkspaceSessionId}
            setActiveRestEntryId={setActiveRestEntryId}
            setActiveVncEntryId={setActiveVncEntryId}
            openMode={(mode) => paneOpenWindowRef.current(mode === "location" ? "remote" : mode)}
            onSelectVncEntry={(workspaceId, entryId) => { void beginVncEntryLogin(workspaceId, entryId); }}
            startNewWorkspace={startNewWorkspace}
            openWorkspaceNameDialog={openWorkspaceNameDialog}
            removeSession={removeSession}
            openAddSshEntryDialog={openAddSshEntryDialog}
            openEditSshEntryDialog={openEditSshEntryDialog}
            removeSshEntryDirect={removeSshEntryDirect}
            openAddRestEntryDialog={openAddRestEntryDialog}
            openEditRestEntryDialog={openEditRestEntryDialog}
            removeRestEntryDirect={removeRestEntryDirect}
            openAddVncEntryDialog={openAddVncEntryDialog}
            openEditVncEntryDialog={openEditVncEntryDialog}
            removeVncEntryDirect={removeVncEntryDirect}
          />
        )}
        {workspaceNameDialogOpen && (
          <WorkspaceNameDialog
            isEditing={Boolean(workspaceSessionId)}
            sessionFormError={sessionFormError}
            sessionNameDraft={sessionNameDraft}
            setSessionNameDraft={setSessionNameDraft}
            modalStyle={modalStyle("workspace-name")}
            onDragStart={beginModalDrag("workspace-name")}
            onClose={() => setWorkspaceNameDialogOpen(false)}
            onSave={saveWorkspaceName}
          />
        )}
      {sshEntryDialogOpen && (
        <SshEntryDialog
          isEditing={Boolean(sshEntryDraftId)}
          workspaceName={activeManagedWorkspace?.name}
          sessionFormError={sessionFormError}
          sshProfileDraft={sshProfileDraft}
          setSshProfileDraft={setSshProfileDraft}
           sshPasswordSaved={sshPasswordSaved}
           sshEntrySaving={sshEntrySaving}
          modalStyle={modalStyle("ssh-entry")}
          onDragStart={beginModalDrag("ssh-entry")}
          onClose={() => setSshEntryDialogOpen(false)}
          onForgetPassword={forgetSshPassword}
          onRemove={removeSshEntry}
          onSave={saveSshEntry}
        />
      )}
      {restEntryDialogOpen && restEntryDraft && (
        <RestEntryDialog
          isEditing={isEditingRestEntry(activeManagedWorkspace, restEntryDraft)}
          workspaceName={activeManagedWorkspace?.name}
          sessionFormError={sessionFormError}
          restEntryDraft={restEntryDraft}
          setRestEntryDraft={setRestEntryDraft}
          modalStyle={modalStyle("rest-entry")}
          onDragStart={beginModalDrag("rest-entry")}
          onClose={() => setRestEntryDialogOpen(false)}
          onRemove={removeRestEntry}
          onSave={saveRestEntry}
        />
      )}
      {vncEntryDialogOpen && vncEntryDraft && (
        <VncEntryDialog
          isEditing={isEditingVncEntry(activeManagedWorkspace, vncEntryDraft)}
          workspaceName={activeManagedWorkspace?.name}
          sessionFormError={sessionFormError}
          vncEntryDraft={vncEntryDraft}
          setVncEntryDraft={setVncEntryDraft}
          vncEntryModalTab={vncEntryModalTab}
          setVncEntryModalTab={setVncEntryModalTab}
          vncEntryPasswordDraft={vncEntryPasswordDraft}
          setVncEntryPasswordDraft={setVncEntryPasswordDraft}
          vncEntryPasswordSaved={vncEntryPasswordSaved}
          vncEntryPasswordSaving={vncEntryPasswordSaving}
          vncEntryPasswordRequired={vncPasswordResumeEntryId === vncEntryDraft.id}
          hostSshPasswordDraft={hostSshPasswordDraft}
          setHostSshPasswordDraft={setHostSshPasswordDraft}
          hostSshPasswordSaved={hostSshPasswordSaved}
          modalStyle={modalStyle("vnc-entry")}
          onDragStart={beginModalDrag("vnc-entry")}
          onClose={() => { setVncEntryDialogOpen(false); setVncPasswordResumeEntryId(""); }}
          onInstallHostKey={() => void installVncSshKey()}
          onForgetVncPassword={() => void forgetVncPassword()}
          onRemove={removeVncEntry}
          onSave={() => void saveVncEntry(vncPasswordResumeEntryId === vncEntryDraft.id)}
          vncEndpointParts={vncEndpointParts}
          vncUsernameParts={vncUsernameParts}
        />
      )}
      {archiveFormatOpen && (
        <ArchiveFormatDialog
          archiveFormatDraft={archiveFormatDraft}
          setArchiveFormatDraft={setArchiveFormatDraft}
          onClose={() => setArchiveFormatOpen(false)}
          onConfirm={() => (archiveFormatDraft === "queue" ? enqueueQueueDownload() : enqueueDownload(archiveFormatDraft))}
        />
      )}
      {queueOpen && <QueueModal items={transferQueue} activeItems={activeTransferQueue} historyItems={transferHistory} renderItem={(item) => renderDesktopQueueItem(item as TransferQueueItem)} modalStyle={modalStyle("queue")} onDragStart={beginModalDrag("queue")} onClose={() => setQueueOpen(false)} onClearStatus={clearQueueStatus} onClearHistory={clearFinishedQueue} />}
      {viewerOpen && <ViewerModal title={viewerTitle} content={viewerContent} modalStyle={modalStyle("viewer")} onDragStart={beginModalDrag("viewer")} onClose={closeViewer} onEdit={editViewerFile} onCopy={() => void navigator.clipboard.writeText(viewerContent).then(() => notify(t("File content copied.")))} />}
      {logViewOpen && <LogView records={operationLogRecords} modalStyle={modalStyle("log-view")} onDragStart={beginModalDrag("log-view")} onClose={() => setLogViewOpen(false)} onExport={exportOperationLog} />}
      {helpOpen && <HelpModal selectedPageId={selectedHelpPageId} expandedSections={expandedHelpSections} modalStyle={modalStyle("help")} onDragStart={beginModalDrag("help")} onClose={() => setHelpOpen(false)} onToggleSection={(id) => setExpandedHelpSections((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id])} onSelectPage={setSelectedHelpPageId} />}
      {namePrompt && <FloatingWindow
        ariaLabel={namePrompt.title}
        className="name-prompt-dialog"
        style={modalStyle("workspace-name")}
        header={<h2>{namePrompt.title}</h2>}
        onClose={() => finishNamePrompt(null)}
        footer={<><button type="button" onClick={() => finishNamePrompt(null)}>{t("Cancel")}</button><button type="submit" form="name-prompt-form" className="confirm">{t("Confirm")}</button></>}
      >
        <form id="name-prompt-form" onSubmit={(event) => { event.preventDefault(); finishNamePrompt(namePromptDraft); }}>
          <label>{t("Name")}<input autoFocus value={namePromptDraft} onChange={(event) => setNamePromptDraft(event.target.value)} /></label>
        </form>
      </FloatingWindow>}
      {confirmPrompt && <FloatingWindow
        ariaLabel={confirmPrompt.title}
        className="confirm-prompt-dialog"
        style={modalStyle("workspace-name")}
        header={<h2>{confirmPrompt.title}</h2>}
        onClose={() => finishConfirmation(false)}
        footer={confirmPrompt.infoOnly
          ? <button type="button" className="confirm" onClick={() => finishConfirmation(true)}>{t("OK")}</button>
          : <><button type="button" onClick={() => finishConfirmation(false)}>{t("Cancel")}</button><button type="button" className="confirm" onClick={() => finishConfirmation(true)}>{t("Confirm")}</button></>}
      >
        <p style={{ whiteSpace: "pre-line" }}>{confirmPrompt.message}</p>
      </FloatingWindow>}
      </Suspense>
    </AppShell>
  );
}

void initialLocaleReady.then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nextProvider i18n={i18n}>
      <Suspense fallback={null}>
        {isSshTerminalPopup() ? <SshTerminalPopup /> : <App />}
      </Suspense>
    </I18nextProvider>,
  );
});

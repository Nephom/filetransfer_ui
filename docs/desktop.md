# nFterm Desktop Architecture

This document describes the supported architecture of the nFterm 4.0.7
desktop client. It is an implementation contract for maintainers, not a local
development runbook.

## Runtime Boundaries

nFterm is a Tauri v2 application with a React frontend and a Rust command
backend. The frontend owns presentation, selection, queue state, and user
confirmation. Rust owns network requests that require native TLS behavior,
local filesystem access, SSH/SFTP, archive I/O, and Proxmox relay sockets.

The WebUI and desktop client use the same server API contract, but they do not
share browser storage, transfer executors, or local filesystem permissions.

## Authentication And Secrets

The API client collects a host and HTTPS port separately and uses HTTPS for the
server connection. TLS verification is enabled by default. A user may
explicitly enable the per-entry TLS bypass for a trusted private endpoint.

API bearer tokens are process-lifetime state and are not persisted in WebView
local storage. Workspace definitions contain non-secret connection metadata;
SSH, REST, and Proxmox credentials are stored through the OS credential store.
If the native credential store is unavailable, the operation fails rather than
writing a reversible plaintext or Base64 fallback.

SSH host verification uses a known-hosts file with TOFU semantics: a new host
key is recorded, an existing matching key is accepted, and a changed key is
rejected by default. Compare the saved and new SHA-256 fingerprints with
the server administrator. Accept and Reconnect checks the host, port and
both fingerprints again before updating the file. Cancel preserves the old key.
Settings → Risk confirmations → Confirm SSH host key changes applies to all
hosts. Disabling it automatically accepts replacements and is intended only
for isolated labs. Private key files remain on the local machine.

## Local Filesystem Boundary

The normal local root is the current process user's HOME. On Windows this
prefers `USERPROFILE`, with `HOME` as a fallback. The LOCAL tree also discovers
enumerable drive-letter volumes other than the HOME drive for regular users.
Root identities are canonicalized to match directory listings and deduplicated;
a mapped drive may therefore display its UNC name. A UNC `//server/share` is
one navigation root, with no Up operation above that share.

Frontend path strings are not authorization. Rust read-source resolvers accept
canonical absolute Windows paths, including UNC and paths outside HOME on the
HOME drive, subject to OS/share access permissions. Hiding the HOME drive in
root discovery is not a read-access jail. API, SSH/SFTP, and Guest Agent upload
sources use this read policy. Relative sources remain HOME-relative.

Write destinations retain separate checks: non-elevated Windows writes allow
HOME and qualifying non-HOME drive paths, but reject canonical UNC destinations
outside HOME. Unix non-elevated writes remain HOME-scoped. Expanding readable
upload sources does not expand download or recording-save destination rights.

LOCAL browser create, rename, delete, move, compress, extract, and undo mutations
are available inside the user's home directory (or anywhere when the app is
elevated). `local_compress_paths` and `local_extract_archive` run on a blocking
worker; extraction aborts and removes its partial output once more than 8 GiB
or 200,000 entries have actually been written. Compress/Extract on a REMOTE
pane exist for SSH connections only (they need `zip`/`unzip` on the host) and are
hidden for API Remotes. External editing is different: the viewer's Edit action opens
the original file in Notepad on Windows, without an app-level writability gate,
elevation, or automatic copy. The OS/editor decides whether a save is allowed;
this does not bypass Windows ACLs. The built-in viewer still has its existing
size/encoding limits. Save Log always starts its destination picker at HOME,
not at the current LOCAL browsing path.

For writes below a destination directory, nFterm creates missing parents and
then canonicalizes the parent before opening the file. The canonical parent
must remain below the selected root in a non-elevated process. This protects
against traversal, symlink, and Windows junction/reparse-point escapes.

Downloads use collision-safe names and write through a newly-created file.
Network, cancellation, and write failures remove the partial output. Archive
creation streams file contents rather than loading an entire file into memory.

An elevated process may browse real filesystem roots. Elevation is detected by
the Rust process and is never accepted from a frontend boolean. On Windows,
root discovery filters out drive roots that cannot be enumerated for the
current process; a later ACL failure while browsing or mutating a child is
returned explicitly.

## Transfer Queue

The queue is a client-side state machine. API and SSH/SFTP executors remain
separate, while both use normalized status, progress, retry, cancellation, and
failure categories.

Queue metadata is persisted for visibility across application restarts. Active
items from a previous process are restored as `needs_user_action`; they are not
reported as completed or silently resumed. A resumable API upload can be continued
only after explicit user action under the same server, account, and Location; the
client obtains the active chunk size, reopens source paths, verifies and preflights
chunk manifests before starting a session, skips completed files, and continues only
missing byte ranges. Sensitive request headers, bodies, native
session handles, and download URLs are excluded from persistence. A restored API
download that lacks its runtime request credentials must be added again.

Automatic retry is bounded and limited to network, timeout, and transient
server failures. Authentication, permission, conflict, missing source,
changed source, invalid path, and unavailable destination errors require an
explicit user decision.

## SSH And SFTP

The terminal and SFTP browser use separate authenticated SSH connections. A
connection has a bounded connection/authentication attempt, but an established
interactive session remains available until the user disconnects or the
server closes it.

Each SSH entry opens in its own SFTP window and keeps its own SFTP connection;
several entries can be browsed and transferred at the same time, and a slow
transfer on one entry does not block the others. Closing the window releases
that entry's SFTP connection. Direct transfers between two SFTP windows (or an
SFTP window and the API Remote) are not supported; the UI asks the user to
download to LOCAL and upload manually.

On Windows, while at least one SSH Entry Terminal pane or popup window remains
open, the desktop client watches the interactive session's last keyboard or
mouse input. After 30 seconds without input, it injects a one-pixel cursor move
to an adjacent point on a connected display and returns the cursor to its
original position; it repeats at 30-second idle intervals until real input
resumes. All open Entries share one keep-alive worker and one idle timer; opening
more Entries does not increase the nudge frequency. Closing one Entry leaves it
active while another remains open; closing the last one stops it. A nudge is
deferred while a key or mouse button is held; releasing it starts a fresh
30-second idle interval. This applies even if the SSH session is disconnected,
as long as its Entry Terminal window or pane remains open. The injected input
resets Windows' idle timer, so the
automatic screen saver, inactivity lock, and idle-based display-off or sleep
will be postponed while an Entry remains open. This also works at display
edges and across multi-monitor layouts. Other applications that track system
idle time may also observe the synthetic input as activity. On managed devices,
use this only where policy permits: it deliberately postpones automatic lock,
and synthetic input may affect presence or security monitoring.
Cursor movement is suspended while Windows is showing a locked or secure
desktop; after returning to the normal desktop, a fresh 30-second idle period
is required. Closing the last SSH Entry Terminal stops the keep-alive.
The separately launched local Command Prompt and Windows Terminal do not
acquire a keep-alive lease.

SFTP transfers support directory browsing, create, rename, delete, upload,
download, archive, extraction, and native drag staging. File contents are
transferred in bounded operations appropriate to the selected executor; local
archive creation uses streaming I/O. Remote `zip` and `unzip` availability is
reported as an actionable transfer error when unavailable.

## Proxmox VNC

The VNC workspace also provides a **Direct VNC** card in the top command bar.
It switches the same noVNC display to a direct TCP VNC endpoint, which is useful
for macOS Screen Sharing. The left Proxmox entry pane is hidden while Direct VNC
is active, and the right display expands to use the available workspace width.
Direct VNC first connects with the host and port, then shows the credential
fields requested by the server. Standard VNC needs its viewer password only.
Account authentication needs the server username and account password; macOS
Screen Sharing/ARD uses the Mac account short name and its login password, not
the separate VNC viewer password. The prompt does not infer the server OS from
these fields. Continue explicitly submits the current draft, and Cancel stops
the attempt. Direct VNC does not provide file transfer.

Viewer and account passwords are kept separate in the OS credential store.
Account secrets are scoped by endpoint and username. A legacy saved viewer
password remains available for password-only prompts but is never automatically
used as an account password. Successful authentication saves the submitted
snapshot; typing does not write to the keyring. Host, port, and last username
are non-secret local settings. See `proxmox_vnc_tech.md` for the key contract.

Switching between Proxmox VNC and Direct VNC asks for confirmation when an RFB
connection is active. After switching, neither side reconnects automatically.
Successful Direct VNC sessions have no client-side idle timeout, but a network
or remote-host disconnect still requires an explicit user reconnect. Direct VNC
is intended for a trusted LAN, VPN, Tailscale, or SSH tunnel because ordinary
VNC TCP traffic is not necessarily encrypted.

Each connection attempt owns its handshake timer and cleanup. The 15-second
timer pauses while a credential prompt waits for input and restarts on Continue;
the server can impose its own deadline. Late events from an old connection
cannot cancel a new attempt's timer or overwrite its failure reason. Credential
prompts remain available in fullscreen.

Proxmox credentials are submitted to the Proxmox ticket endpoint and retained
in the OS credential store when the user chooses to save them. The desktop
client keeps the resulting authenticated session in process memory.

The VNC flow is:

1. Authenticate against the configured HTTPS Proxmox base URL.
2. Discover permitted QEMU/LXC guests.
3. Request a VNC proxy ticket for the selected node and VM.
4. Create a loopback WebSocket relay for noVNC.
5. Validate the exact `/vnc/<connection-id>` path and one-time relay token.
6. Relay the browser WebSocket to the Proxmox WSS endpoint with the ticket.

The relay retains the user's Proxmox authentication flow; the local token is
an additional loopback connection boundary, not a replacement for Proxmox
credentials. Switching entries, disconnecting, or unmounting the workspace
cancels a pending relay. There is no fixed idle timeout while the user remains
on the same entry.

### VNC file transfer

Once a VNC session connects, the client probes for a route to move files
into/out of the guest, in this priority order:

1. **direct-sftp** -- the VM's own IP (from the QEMU Guest Agent's network
   interfaces, or the selected VM profile's fallback IP for LXC/agent-less guests) is directly reachable on its SSH port from this
   desktop client. Full SFTP via the same pure-Rust `russh`/`russh-sftp`
   stack LOCATION mode's SSH Remote uses.
2. **jump-sftp** -- the VM isn't directly reachable, but the Proxmox host is;
   SFTP is tunneled through the host via an SSH `direct-tcpip` channel
   (`src-tauri/src/ssh/mod.rs::connect_transport`). Still full SFTP.
3. **guest-agent** -- neither is reachable (or no SSH credentials are
   configured); falls back to the Proxmox QEMU Guest Agent REST API
   (qemu-only, size-limited uploads, no directory download). The guest OS is
   auto-detected (`guest-get-osinfo`, cached per session/VM) so both guest
   families work:
   - **Linux/Unix guests**: directory listing via `find`, upload chunks
     merged with `cat`, all through a POSIX shell.
   - **Windows guests**: directory listing and upload-chunk merging run via
     PowerShell (`-EncodedCommand`, never a hand-quoted command line).
     Windows has no single filesystem root, so the app-internal path `/` is
     presented as a synthetic "This PC" listing of the guest's drives
     (`C:`, `D:`, ...); uploads are rejected with a clear error until the
     user navigates into an actual drive.

Reachability for **direct-sftp** and **jump-sftp** is verified with a real SSH
transport handshake (`ssh_check_transport_reachable`, backed by the exact same
`connect_transport` every real SFTP call uses -- see
`src-tauri/src/ssh/mod.rs`), not a bare TCP connect: for jump-sftp this means
actually authenticating to the Proxmox host and opening a `direct-tcpip`
channel through to the VM's SSH port, so a guest with no SSH server (e.g. a
stock Windows VM) is correctly detected as unreachable via jump-sftp too,
instead of the always-up Proxmox host's own SSH port being mistaken for the
VM being reachable. This is pure-Rust `russh`, never a system
`ssh`/`ping`/`telnet` binary, so behavior is identical across Windows,
macOS, and Linux clients. Host SSH (jump) identity fields remain on the
`ProxmoxVncEntry`; VM SSH identity fields are stored in the selected VM's
profile from the VM picker. Their passwords are never
stored in Session data -- they live in the OS keyring under the VM-scoped and
entry-scoped synthetic profile ids `vncvm:<entryId>:<node>:<vmid>` /
`vncjump:<entryId>` (`vmSshProfileId` /
`hostSshProfileId` in `proxmox-vnc.tsx`), reusing the exact same
`ssh_save_password`/`ssh_forget_password`/`ssh_has_password` commands a
regular Terminal SSH entry uses.

After VNC connects, QEMU guests always get an independent Guest Agent health
check. A green **QEMU Agent** indicator means the agent is responding and the
Windows Guest Agent file-transfer route is available, even when no VM SFTP
profile is saved. A red indicator means the agent is down, not installed, or
unreachable; only green means the Guest Agent Windows file-transfer route is
available. Network-interface discovery is optional for this check, so a
successful agent ping remains usable even when the guest cannot report an IP.

When a VM has a saved VM SFTP profile, the client detects direct SFTP and then
host-jump SFTP after VNC connects. For a VM without a saved profile, direct
SFTP and host-jump probing are not started automatically. The user can
explicitly choose **Try Host Jump** from that VM's independent Files window.
After connecting, a small **Files** button at the upper-left of the VNC display
opens a separate file-transfer pane with the reachability state, multi-select
file table (Upload / Download / Refresh), breadcrumb, and transfer queue.
Closing or reopening that Files pane does not unmount the VNC screen or discard
its transfer queue. Closing the VNC screen closes its associated Files pane.
See
the mode-specific frontend references ([Location](./location_tech.md),
[REST API](./restapi_tech.md), and [Proxmox VNC](./proxmox_vnc_tech.md)) for the
component/state breakdown of this screen.

## HPE IML Monitor

REST API mode includes an HPE IML Monitor for Redfish polling. The monitor
creates one new CSV session file on the user's Desktop after it discovers the
HPE `ComputerSystem.SerialNumber`. Each newly received, de-duplicated IML entry
is appended and flushed immediately. The in-memory display retains at most 50
entries; the CSV retains the entries received during that monitor workflow.

The monitor uses a process-local Redfish session. It saves the session
`Location` and sends `DELETE` during logout or workflow cleanup when the
location is available. Login operations are serialized per workspace. A
transient request failure enters disconnected/reconnecting states and uses
bounded backoff with jitter. A 401 causes one session re-login and one retry of
the failed monitor request. A second authentication failure enters the
`authentication-failed` state and stops automatic login looping.

Manual `Stop` cancels polling, retry timers, pending discovery, and automatic
login. Manual Stop retains the session for up to one minute so the user can
request the complete advertised AHS resource. AHS download has no date-range
selector and the client does not filter the response by date. Dialog close,
entry switch, unmount, AHS completion, and selection-window expiry clean up the
session. AHS discovery accepts only advertised resources on the configured
entry origin.

IML cannot recover events that iLO loses, clears, or overwrites while the client
is disconnected. A suspected snapshot change retains local entries and records
a snapshot boundary; it does not claim recovery of remote history.

## Browser Pane Geometry

The Windows-only Browser pane draws a native WebView2 child view over an empty
anchor element in the HTML pane (`src/features/browser/BrowserPane.tsx`). The
anchor rectangle is read with `getBoundingClientRect()` in CSS pixels, inset by
1 CSS pixel, and sent with `window.devicePixelRatio` to the `browser_create`
and `browser_set_bounds` commands (`src-tauri/src/browser.rs`).

The Rust side converts to physical pixels itself: left/top edges are
`floor(css * dpr)` and right/bottom edges are `ceil((css + size) * dpr)`. The
child is created and moved with `PhysicalPosition`/`PhysicalSize`, in one
`Webview::set_bounds` call. Logical values are not passed to Tauri/wry because
wry converts them with the DPI of the child HWND, which was 96 on a 125%
display: the page was placed and sized at 80% of the pane (issue #264).

The origin is 0: the main WebView is created at the window client origin, so the
DOM viewport and the child coordinates share one origin. Do not subtract
`Window::inner_position()`; it is in screen coordinates and moves the view out
of the window. Both commands return the requested and the native rectangle
(`BrowserBoundsReadback`). The pane pushes the rectangle once more when they
differ by more than one physical pixel, logs a warning if they still differ, and
shows a command failure in the toolbar error line. A scale change of the window
(moving it to another display) triggers a new sync.

## Operation Logs

Operation logs are JSON Lines stored in the application data directory. They
redact values containing password, token, secret, cookie, or private-key
markers, normalize line breaks, cap field length, rotate at 10 MiB, and retain
at most three log files. Logs are diagnostic records, not a credential store.

## In-App Help And Localization

The Help window is opened from the top-right Account menu. Its topic metadata,
inline SVG operation icons, and rich help copy are maintained in
`../fileapi_ui/src/help/help-content.tsx`; the modal renderer and styles live in
`../fileapi_ui/src/features/help/HelpModal.tsx` and `../fileapi_ui/src/help/help.css`.

The Desktop UI supports only `en_US` and `zh_TW`. The application selects an
initial locale from the WebView language when no saved preference exists, then
stores the selected locale as an application preference separate from Desktop
Settings. The Account menu is the only language control. UI-owned copy and
client-generated messages are localized; raw server, OS, SSH, Redfish, and terminal diagnostic content stays
unchanged so technical evidence is not rewritten.

## Related Documentation

- [Location mode architecture](./location_tech.md)
- [REST API mode architecture](./restapi_tech.md)
- [Proxmox VNC frontend architecture](./proxmox_vnc_tech.md)
- [Transfer Queue](./queue.md)
- [Server API Reference](./api/API_REFERENCE.md)

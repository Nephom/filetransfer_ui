import React from 'react';
import { readDirectory, appendPage } from './directory-pages.js';
import { createPortal } from 'react-dom';
import PaneFileWindow from './PaneFileWindow.js';
import PaneTerminalWindow from './PaneTerminalWindow.js';
import PaneTools, { PaneTerminalLauncher } from './PaneTools.js';
import { clearLegacyPaneBackgroundStorage, deletePaneBackground, loadPaneBackground, savePaneBackground } from './pane-background-storage.js';
import { normalisePanePath, paneHeaders, paneItemKey, paneViewModeKey, usePaneMenuPosition } from './pane-workspace-utils.js';
import { sortFiles } from './file-sort-utils.js';

const formatQueueSize = (size) => {
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0)} ${units[index]}`;
};

const BACKGROUND_MAX_FILE_SIZE = 5 * 1024 * 1024;
const BACKGROUND_MIN_SCALE = 0.5;
const BACKGROUND_MAX_SCALE = 2;
const BACKGROUND_SCALE_STEP = 0.1;
const BACKGROUND_POSITION_STEP = 10;
const PANE_THEMES = ['default', 'light', 'silver', 'dos'];
const BACKGROUND_FITS = ['cover', 'left', 'center', 'stretch'];
// Fit presets: CSS background-size for the image layer and the horizontal anchor applied when the preset is chosen.
const BACKGROUND_FIT_LAYOUT = {
    cover: { size: 'cover', x: 50 },
    left: { size: 'auto', x: 0 },
    center: { size: 'auto', x: 50 },
    stretch: { size: '100% 100%', x: 50 }
};
const BACKGROUND_TIP_EDGE_PX = 110; // Half of the widest tooltip, keeps it inside the viewport horizontally.
const BACKGROUND_TIP_LIFT_PX = 16; // Gap between the mouse pointer and the tooltip that floats above it.
const PASTE_PROGRESS_READ_TIMEOUT_MS = 45_000; // Allow three missed 15-second server heartbeats.
const PANE_TRANSFER_FAILURE_PREVIEW_LIMIT = 50; // Keep retained failure details bounded for large batches.
const LOCATION_CARD_3D_OFFSET_PX = 5; // Matches the translated backing layer in Pane Style CSS.
const LOCATION_LAYOUT_EPSILON_PX = 1; // Avoid mode changes from subpixel layout rounding.
const clamp = (value, minimum, maximum) => Math.min(Math.max(value, minimum), maximum);
const roundScale = (value) => Math.round(value * 100) / 100;
const centeredBackgroundPosition = () => ({ x: 50, y: 50 });
const normaliseBackgroundCoordinate = (value) => { const numeric = Number(value); return Number.isFinite(numeric) ? numeric : 50; };
const normaliseBackgroundPosition = (position) => ({ x: clamp(normaliseBackgroundCoordinate(position?.x), 0, 100), y: clamp(normaliseBackgroundCoordinate(position?.y), 0, 100) });
const normaliseBackgroundFit = (fit) => BACKGROUND_FITS.includes(fit) ? fit : 'cover';
const normalisePaneTheme = (theme) => PANE_THEMES.includes(theme) ? theme : 'default';
const normaliseBackgroundScale = (scale) => clamp(roundScale(Number(scale) || 1), BACKGROUND_MIN_SCALE, BACKGROUND_MAX_SCALE);
const consumePasteProgressStream = async (response, onEvent) => {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('The transfer progress stream is unavailable.');
    const decoder = new TextDecoder();
    let buffer = '';
    let terminalEvent = null;
    const dispatch = (block) => {
        let event = 'message';
        const data = [];
        for (const line of block.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue;
            const separator = line.indexOf(':');
            const field = separator < 0 ? line : line.slice(0, separator);
            const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
            if (field === 'event') event = value;
            if (field === 'data') data.push(value);
        }
        if (!data.length) return;
        let payload;
        try {
            payload = JSON.parse(data.join('\n'));
        } catch (error) {
            throw new Error(`Invalid transfer progress data: ${error.message}`);
        }
        onEvent(event, payload);
        if (event === 'complete' || event === 'error') terminalEvent = { event, payload };
    };
    try {
        while (true) {
            let timeout;
            let read;
            try {
                read = await Promise.race([
                    reader.read(),
                    new Promise((resolve, reject) => {
                        timeout = window.setTimeout(() => reject(new Error('Transfer progress was inactive for too long.')), PASTE_PROGRESS_READ_TIMEOUT_MS);
                    })
                ]);
            } finally {
                if (timeout !== undefined) window.clearTimeout(timeout);
            }
            const { done, value } = read;
            buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
            let separator = buffer.match(/\r?\n\r?\n/);
            while (separator) {
                const index = separator.index;
                const block = buffer.slice(0, index);
                buffer = buffer.slice(index + separator[0].length);
                dispatch(block);
                separator = buffer.match(/\r?\n\r?\n/);
            }
            if (done) break;
        }
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
    }
    if (buffer.trim()) dispatch(buffer);
    if (!terminalEvent) throw new Error('The transfer progress stream ended before its final status.');
    return terminalEvent;
};

const emptyPane = (id, locationId, z) => ({ id, locationId, path: '', files: [], selected: [], query: '', loading: true, error: '', mode: localStorage.getItem(paneViewModeKey) || 'details', sortKey: 'name', sortDirection: 'asc', minimized: false, maximized: false, z });

export default function PaneWorkspace({ token, user, onLogout, onStyleChange, onOpenShareLinks, shareManager = null, transferQueue = [], onCancelUpload, onResumeUpload, onRetryUpload, onDiscardUpload, onClearNeedsAction, onClearFinished, onUploadFiles, onDownloadItems, onQueueDownloadItems, onTrackTransfer, onUpdateTransfer, onFinishTransfer, collectDroppedUpload, defaultArchiveFormat = 'tar.gz', onArchiveFormatChange, onDismissTerminalMenu }) {
    const [locations, setLocations] = React.useState([]);
    const [locationRailOverflow, setLocationRailOverflow] = React.useState(false);
    const [locationPickerOpen, setLocationPickerOpen] = React.useState(false);
    const [locationRailPeek, setLocationRailPeek] = React.useState(false);
    const [windows, setWindows] = React.useState([]);
    const [terminalWindows, setTerminalWindows] = React.useState([]);
    const [activeId, setActiveId] = React.useState(null);
    const [accountOpen, setAccountOpen] = React.useState(false);
    const [styleSettingsOpen, setStyleSettingsOpen] = React.useState(false);
    const [theme, setTheme] = React.useState(() => normalisePaneTheme(localStorage.getItem('pane-background-theme')));
    const [customBackground, setCustomBackground] = React.useState(null);
    const [backgroundEditorOpen, setBackgroundEditorOpen] = React.useState(false);
    const [backgroundScale, setBackgroundScale] = React.useState(1);
    const [backgroundPosition, setBackgroundPosition] = React.useState(centeredBackgroundPosition());
    const [backgroundFit, setBackgroundFit] = React.useState('cover');
    const [backgroundTip, setBackgroundTip] = React.useState(null);
    const [backgroundStorageReady, setBackgroundStorageReady] = React.useState(false);
    const [nextId, setNextId] = React.useState(1);
    const [nextTerminalId, setNextTerminalId] = React.useState(1);
    const [toast, setToast] = React.useState('');
    const [uploadQueueOpen, setUploadQueueOpen] = React.useState(false);
    const [uploadQueuePosition, setUploadQueuePosition] = React.useState(null);
    const [uploadQueueSize, setUploadQueueSize] = React.useState(null);
    const [transferProgress, setTransferProgress] = React.useState(null);
    const [downloadDialog, setDownloadDialog] = React.useState(null);
    const [clipboard, setClipboard] = React.useState(null);
    const [contextMenu, setContextMenu] = React.useState(null);
    const menuPosition = usePaneMenuPosition(contextMenu);
    const fileInput = React.useRef(null);
    const locationRailRef = React.useRef(null);
    const locationListRef = React.useRef(null);
    const locationListHeightRef = React.useRef(0);
    const locationCardHeightRef = React.useRef(86);
    const locationPickerTriggerRef = React.useRef(null);
    const dragRef = React.useRef(null);
    const uploadQueuePanelRef = React.useRef(null);
    const uploadQueueDragRef = React.useRef(null);
    const backgroundInput = React.useRef(null);
    const backgroundLoadRef = React.useRef(0);
    const pendingBackgroundUrlRef = React.useRef('');
    const backgroundPersistenceRef = React.useRef(Promise.resolve());
    const transferSequenceRef = React.useRef(0);
    const transferRunningRef = React.useRef(false);
    const transferDismissTimerRef = React.useRef(null);
    const transferMountedRef = React.useRef(true);
    const previousUploadStatusesRef = React.useRef(new Map());
    const windowsRef = React.useRef(windows);
    windowsRef.current = windows;
    const terminalWindowsRef = React.useRef(terminalWindows);
    terminalWindowsRef.current = terminalWindows;
    const activeWindow = windows.find((pane) => pane.id === activeId && !pane.minimized);
    const queueTransfers = transferQueue;
    const activeUploadCount = queueTransfers.filter((item) => ['queued', 'running', 'retrying'].includes(item.status)).length;
    const uploadAttentionCount = queueTransfers.filter((item) => ['failed', 'needs_user_action'].includes(item.status)).length;
    const uploadFinishedCount = queueTransfers.filter((item) => ['completed', 'cancelled'].includes(item.status)).length;
    const uploadTotals = queueTransfers.reduce((totals, item) => {
        const progress = item.progress || {};
        totals.files += Number(progress.totalItems) || 0;
        totals.doneFiles += item.status === 'completed' ? (Number(progress.totalItems) || 0) : (Number(progress.completedItems) || 0);
        totals.bytes += Number(progress.totalBytes) || 0;
        totals.doneBytes += item.status === 'completed' ? (Number(progress.totalBytes) || 0) : Math.min(Number(progress.completedBytes) || 0, Number(progress.totalBytes) || 0);
        return totals;
    }, { files: 0, doneFiles: 0, bytes: 0, doneBytes: 0 });
    const uploadTotalPercent = uploadTotals.bytes ? Math.min(100, uploadTotals.doneBytes / uploadTotals.bytes * 100)
        : (uploadTotals.files ? Math.min(100, uploadTotals.doneFiles / uploadTotals.files * 100) : 0);
    const uploadItemPercent = (item) => {
        if (item.status === 'completed') return 100;
        const progress = item.progress;
        if (!progress) return 0;
        if (item.external) return progress.percentage == null ? 0 : Math.max(0, Math.min(100, Number(progress.percentage) || 0));
        if (Number(progress.totalBytes) > 0) return Math.max(0, Math.min(100, (Number(progress.completedBytes) || 0) / Number(progress.totalBytes) * 100));
        if (Number(progress.totalItems) > 0) return Math.max(0, Math.min(100, (Number(progress.completedItems) || 0) / Number(progress.totalItems) * 100));
        return 0;
    };
    const uploadStatusLabels = { queued: 'Queued', running: 'Transferring', retrying: 'Retrying', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', needs_user_action: 'Needs action' };
    const locationFor = (id) => locations.find((location) => location.id === id);
    const announce = (message) => { setToast(message); window.setTimeout(() => setToast(''), 3000); };
    React.useEffect(() => {
        const previousStatuses = previousUploadStatusesRef.current;
        const shouldOpen = queueTransfers.some((item) => {
            if (item.external) return false;
            const previousStatus = previousStatuses.get(item.id);
            if (previousStatus === item.status) return false;
            return previousStatus === undefined
                ? ['queued', 'running', 'retrying', 'failed', 'needs_user_action'].includes(item.status)
                : ['failed', 'needs_user_action'].includes(item.status);
        });
        previousUploadStatusesRef.current = new Map(queueTransfers.map((item) => [item.id, item.status]));
        if (shouldOpen) setUploadQueueOpen(true);
    }, [transferQueue]);
    React.useLayoutEffect(() => {
        if (!uploadQueueOpen) return;
        const defaultWidth = Math.min(440, Math.max(240, window.innerWidth - 16));
        const defaultHeight = Math.min(420, Math.max(200, window.innerHeight - 16));
        const toolRail = document.querySelector('.pane-tools');
        const railBounds = toolRail?.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - defaultWidth - 8);
        const maxTop = Math.max(8, window.innerHeight - defaultHeight - 8);
        setUploadQueueSize((current) => current || { width: defaultWidth, height: defaultHeight });
        setUploadQueuePosition((current) => current || {
            left: clamp(railBounds ? railBounds.left - defaultWidth - 12 : window.innerWidth - defaultWidth - 20, 8, maxLeft),
            top: clamp(railBounds?.top ?? 84, 8, maxTop)
        });
    }, [uploadQueueOpen]);
    React.useLayoutEffect(() => {
        const panel = uploadQueuePanelRef.current;
        if (!uploadQueueOpen || !panel || typeof ResizeObserver === 'undefined') return undefined;
        const keepPanelOnscreen = () => {
            const bounds = panel.getBoundingClientRect();
            const width = Math.round(bounds.width);
            const height = Math.round(bounds.height);
            setUploadQueueSize((current) => current && Math.abs(current.width - width) < 1 && Math.abs(current.height - height) < 1
                ? current : { width, height });
            setUploadQueuePosition((current) => {
                if (!current) return current;
                const next = {
                    left: clamp(current.left, 8, Math.max(8, window.innerWidth - width - 8)),
                    top: clamp(current.top, 8, Math.max(8, window.innerHeight - height - 8))
                };
                return Math.abs(next.left - current.left) < 1 && Math.abs(next.top - current.top) < 1 ? current : next;
            });
        };
        const observer = new ResizeObserver(keepPanelOnscreen);
        observer.observe(panel);
        window.addEventListener('resize', keepPanelOnscreen);
        keepPanelOnscreen();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', keepPanelOnscreen);
        };
    }, [uploadQueueOpen]);
    const startUploadQueueDrag = (event) => {
        if (event.button !== 0 || event.target.closest?.('button, a, input, select, textarea')) return;
        const panel = uploadQueuePanelRef.current;
        if (!panel || uploadQueueDragRef.current) return;
        const bounds = panel.getBoundingClientRect();
        event.preventDefault();
        uploadQueueDragRef.current = {
            pointerId: event.pointerId,
            offsetX: event.clientX - bounds.left,
            offsetY: event.clientY - bounds.top
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const moveUploadQueue = (event) => {
        const drag = uploadQueueDragRef.current;
        const panel = uploadQueuePanelRef.current;
        if (!drag || drag.pointerId !== event.pointerId || !panel) return;
        const bounds = panel.getBoundingClientRect();
        setUploadQueuePosition({
            left: clamp(event.clientX - drag.offsetX, 8, Math.max(8, window.innerWidth - bounds.width - 8)),
            top: clamp(event.clientY - drag.offsetY, 8, Math.max(8, window.innerHeight - bounds.height - 8))
        });
    };
    const finishUploadQueueDrag = (event) => {
        if (uploadQueueDragRef.current?.pointerId !== event.pointerId) return;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        uploadQueueDragRef.current = null;
    };
    const measureLocationRail = React.useCallback(() => {
        const rail = locationRailRef.current;
        const launcher = rail?.querySelector('.pane-terminal-launch-card');
        const list = locationListRef.current;
        const workspace = rail?.closest('.pane-workspace');
        if (!rail || !launcher || !workspace) return;
        if (list) {
            const firstCard = list.querySelector('.pane-location-card');
            if (firstCard) locationCardHeightRef.current = firstCard.getBoundingClientRect().height;
            locationListHeightRef.current = list.scrollHeight;
        }
        const style = getComputedStyle(rail);
        const maxHeight = Number.parseFloat(style.maxHeight);
        let railCapacity = maxHeight;
        if (!Number.isFinite(railCapacity)) {
            const relativeMaxHeight = style.maxHeight.match(/100%\s*-\s*([\d.]+)px/);
            if (relativeMaxHeight) railCapacity = workspace.clientHeight - Number(relativeMaxHeight[1]);
            else {
                const top = Number.parseFloat(style.top) || 0;
                const bottom = Number.parseFloat(style.bottom);
                railCapacity = workspace.clientHeight - top - (Number.isFinite(bottom) ? bottom : top);
            }
        }
        const railGap = Number.parseFloat(style.rowGap) || 8;
        const listStyle = list ? getComputedStyle(list) : null;
        const listGap = Number.parseFloat(listStyle?.rowGap) || 9;
        const expectedListHeight = locations.length * locationCardHeightRef.current + Math.max(0, locations.length - 1) * listGap + LOCATION_CARD_3D_OFFSET_PX;
        const requiredListHeight = list ? Math.max(list.scrollHeight, expectedListHeight) : Math.max(locationListHeightRef.current, expectedListHeight);
        const availableListHeight = Math.max(0, railCapacity - launcher.getBoundingClientRect().height - railGap);
        const nextOverflow = locations.length > 0 && requiredListHeight > availableListHeight + LOCATION_LAYOUT_EPSILON_PX;
        setLocationRailOverflow(current => current === nextOverflow ? current : nextOverflow);
        if (!nextOverflow) setLocationPickerOpen(false);
    }, [locations.length]);
    const clearTransferDismissTimer = () => {
        if (transferDismissTimerRef.current !== null) window.clearTimeout(transferDismissTimerRef.current);
        transferDismissTimerRef.current = null;
    };
    const dismissTransferProgress = () => {
        clearTransferDismissTimer();
        setTransferProgress((current) => current?.status === 'running' ? current : null);
    };
    React.useEffect(() => {
        transferMountedRef.current = true;
        return () => {
            transferMountedRef.current = false;
            transferRunningRef.current = false;
            clearTransferDismissTimer();
        };
    }, []);
    const openPrivateConsole = async (destination) => {
        try {
            const response = await fetch('/auth/browser-handoff', { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} });
            if (!response.ok) throw new Error('Unable to open the console.');
            const data = await response.json();
            window.location.assign(`${data.url}?destination=${encodeURIComponent(destination)}`);
        } catch (error) { announce(error.message); }
    };
    const patchWindow = (id, patch) => setWindows((current) => current.map((pane) => pane.id === id ? { ...pane, ...patch } : pane));
    const patchTerminalWindow = (id, patch) => setTerminalWindows((current) => current.map((pane) => pane.id === id ? { ...pane, ...patch } : pane));
    const nextZIndex = () => Math.max(...[...windowsRef.current, ...terminalWindowsRef.current].map((pane) => pane.z), 0) + 1;
    const moveWindow = (id, left, top) => {
        const position = left === null ? null : { left, top };
        if (terminalWindowsRef.current.some((pane) => pane.id === id)) patchTerminalWindow(id, { position });
        else patchWindow(id, { position });
    };
    const selectedItems = (pane) => {
        const selected = new Set(pane.selected);
        return pane.files.filter(file => selected.has(paneItemKey(file)));
    };

    const listingRequests = React.useRef(new Map());
    const locationsRef = React.useRef(locations);
    locationsRef.current = locations;
    React.useEffect(() => () => {
        for (const request of listingRequests.current.values()) request.abort();
        listingRequests.current.clear();
    }, []);
    const loadFiles = async (id, path = '', query = '', sortOverride = null, append = false, all = false) => {
        const pane = windowsRef.current.find(item => item.id === id);
        const location = locationFor(pane?.locationId);
        if (!location || !pane) return;
        const pending = listingRequests.current.get(id);
        if (append && (!pane.nextOffset || (pending && !all))) return;
        pending?.abort();
        const request = new AbortController();
        listingRequests.current.set(id, request);
        const current = () => !request.signal.aborted && locationsRef.current.some(item =>
            item.id === location.id && item.revision === location.revision);
        const sort = sortOverride?.sortKey || pane.sortKey || 'name';
        const order = sortOverride?.sortDirection || pane.sortDirection || 'asc';
        const headers = paneHeaders(token, location);
        patchWindow(id, { loading: !append, error: '' });
        try {
            if (query) {
                const response = await fetch(`/api/files/search?query=${encodeURIComponent(query)}`, { headers, signal: request.signal });
                const data = await response.json();
                if (!response.ok || data.indexing) throw new Error(data.message || 'Unable to search this folder.');
                if (current()) patchWindow(id, { files: sortFiles((data.files || []).filter(file => file?.name), sort, order),
                    path, query, loading: false, selected: [], nextOffset: 0 });
                return;
            }
            const data = await readDirectory({ path, sort, order, headers, signal: request.signal,
                offset: append ? pane.nextOffset : 0, all });
            if (!current()) return;
            const files = append ? appendPage(pane.files, data.files) : data.files;
            patchWindow(id, { files, path: data.path, nextOffset: data.nextOffset, total: data.total, loading: false,
                ...(append ? {} : { selected: [], query }), ...(all ? { selected: files.map(paneItemKey) } : {}) });
        } catch (error) {
            if (current()) patchWindow(id, { loading: false, error: error.message });
        } finally {
            if (listingRequests.current.get(id) === request) listingRequests.current.delete(id);
        }
    };
    const loadMore = (pane, all = false) => loadFiles(pane.id, pane.path, '', null, true, all);
    const changeSort = (id, key, direction) => {
        patchWindow(id, { sortKey: key, sortDirection: direction });
        const pane = windowsRef.current.find((item) => item.id === id);
        if (pane) void loadFiles(id, pane.path, pane.query, { sortKey: key, sortDirection: direction });
    };
    const openWindow = (locationId) => {
        const id = `pane-${nextId}`;
        setNextId((value) => value + 1);
        setWindows((current) => [...current, { ...emptyPane(id, locationId, nextZIndex()), position: null }]);
        setActiveId(id);
        window.setTimeout(() => loadFiles(id), 0);
    };
    const openTerminalWindow = () => {
        console.log('[PaneWorkspaceLegacy] openTerminalWindow called');
        const id = `terminal-${nextTerminalId}`;
        setNextTerminalId((value) => value + 1);
        setTerminalWindows((current) => [...current, { id, targetId: '', minimized: false, maximized: false, position: null, z: nextZIndex() }]);
        setActiveId(id);
    };
    window.__paneWorkspaceOpenTerminal = openTerminalWindow;
    console.log('[PaneWorkspaceLegacy] window.__paneWorkspaceOpenTerminal set');
    const closeWindow = (id) => {
        const pane = windows.find((item) => item.id === id);
        if (!pane) return;
        listingRequests.current.get(id)?.abort();
        localStorage.setItem(paneViewModeKey, pane.mode);
        setWindows((current) => current.filter((item) => item.id !== id));
        setActiveId((current) => current === id ? null : current);
    };
    const closeTerminalWindow = (id) => {
        setTerminalWindows((current) => current.filter((item) => item.id !== id));
        setActiveId((current) => current === id ? null : current);
    };
    const focusWindow = (id) => {
        const pane = [...windowsRef.current, ...terminalWindowsRef.current].find((item) => item.id === id);
        if (!pane || pane.minimized) return;
        setActiveId(id);
        const z = nextZIndex();
        setWindows((current) => current.map((item) => item.id === id ? { ...item, z } : item));
        setTerminalWindows((current) => current.map((item) => item.id === id ? { ...item, z } : item));
    };
    const onTitlePointerDown = (paneId) => (event) => {
        if (event.target.closest('button, select, input, textarea')) return;
        const windowElement = event.currentTarget.closest('.pane-window');
        const layer = windowElement?.parentElement;
        if (!windowElement || !layer || dragRef.current) return;
        event.preventDefault();
        focusWindow(paneId);
        const windowRect = windowElement.getBoundingClientRect();
        const layerRect = layer.getBoundingClientRect();
        dragRef.current = { pointerId: event.pointerId, offsetX: event.clientX - windowRect.left, offsetY: event.clientY - windowRect.top, layerRect, paneId };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const onTitlePointerMove = (paneId) => (event) => {
        const drag = dragRef.current;
        const windowElement = event.currentTarget.closest('.pane-window');
        if (!drag || drag.pointerId !== event.pointerId || !windowElement || drag.paneId !== paneId) return;
        const pane = [...windowsRef.current, ...terminalWindowsRef.current].find((item) => item.id === drag.paneId);
        if (!pane) return;
        const newPosition = { left: Math.max(0, Math.min(drag.layerRect.width - windowElement.offsetWidth, event.clientX - drag.layerRect.left - drag.offsetX)), top: Math.max(0, Math.min(drag.layerRect.height - windowElement.offsetHeight, event.clientY - drag.layerRect.top - drag.offsetY)) };
        if (paneId.startsWith('terminal-')) {
            setTerminalWindows(current => current.map(p => p.id === paneId ? { ...p, position: newPosition } : p));
        } else {
            setWindows(current => current.map(p => p.id === paneId ? { ...p, position: newPosition } : p));
        }
    };
    const onTitlePointerUp = (paneId) => (event) => {
        if (dragRef.current?.paneId !== paneId) return;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        dragRef.current = null;
    };
    const minimizeWindow = (id) => {
        setWindows((current) => current.map((pane) => pane.id === id ? { ...pane, minimized: true } : pane));
        setTerminalWindows((current) => current.map((pane) => pane.id === id ? { ...pane, minimized: true } : pane));
    };
    const restoreWindow = (id) => {
        const z = nextZIndex();
        setWindows((current) => {
            return current.map((pane) => pane.id === id ? { ...pane, minimized: false, z } : pane);
        });
        setTerminalWindows((current) => {
            return current.map((pane) => pane.id === id ? { ...pane, minimized: false, z } : pane);
        });
        setActiveId(id);
    };
    const toggleMaximizeWindow = (id) => {
        const pane = [...windowsRef.current, ...terminalWindowsRef.current].find((item) => item.id === id);
        if (!pane || pane.minimized) return;
        focusWindow(id);
        setWindows((current) => current.map((item) => item.id === id ? { ...item, maximized: !item.maximized } : item));
        setTerminalWindows((current) => current.map((item) => item.id === id ? { ...item, maximized: !item.maximized } : item));
    };
    const choose = (id, key, event) => {
        const pane = windows.find((item) => item.id === id); if (!pane) return;
        const selected = event.ctrlKey || event.metaKey ? (pane.selected.includes(key) ? pane.selected.filter((item) => item !== key) : [...pane.selected, key]) : [key];
        patchWindow(id, { selected });
    };
    const moveItems = async (sourceId, destinationId, items, operation = 'cut') => {
        const source = windows.find((pane) => pane.id === sourceId); const destination = windows.find((pane) => pane.id === destinationId);
        const sourceLocation = locationFor(source?.locationId); const destinationLocation = locationFor(destination?.locationId);
        if (!source || !destination || sourceId === destinationId || !sourceLocation || !destinationLocation || !items.length || transferRunningRef.current) return;
        clearTransferDismissTimer();
        transferRunningRef.current = true;
        const transferId = ++transferSequenceRef.current;
        const totalItems = items.length;
        const operationLabel = operation === 'cut' ? 'Move' : 'Copy';
        setTransferProgress({
            id: transferId,
            operation,
            status: 'running',
            phase: 'preparing',
            currentName: items[0].name,
            totalItems,
            completedItems: 0,
            failedItems: 0,
            resolvedItems: 0,
            remainingItems: totalItems,
            failures: [],
            message: `Preparing to ${operation === 'cut' ? 'move' : 'copy'} items...`
        });
        const queueKind = operation === 'cut' ? 'move' : 'copy';
        const trackId = onTrackTransfer?.({
            kind: queueKind,
            label: `${operationLabel} ${totalItems} item${totalItems === 1 ? '' : 's'}`,
            detail: `Preparing to ${queueKind} items...`,
            totalItems,
            locationId: source.locationId,
            locationName: sourceLocation.displayName || sourceLocation.id,
            destinationPath: source.path,
            targetLocationId: destination.locationId,
            targetLocationName: destinationLocation.displayName || destinationLocation.id,
            targetPath: destination.path
        }) || null;
        const trackProgress = (data) => {
            if (!trackId) return;
            onUpdateTransfer?.(trackId, {
                completedItems: data.completedItems,
                resolvedItems: data.resolvedItems,
                totalItems: data.totalItems,
                currentFile: data.currentName,
                detail: data.message
            });
        };
        const updateProgress = (patch) => {
            trackProgress(patch);
            if (!transferMountedRef.current) return;
            setTransferProgress((current) => current?.id === transferId ? { ...current, ...patch } : current);
        };
        const finishProgress = (status, data) => {
            if (trackId) {
                const queueStatus = status === 'completed' ? 'completed' : (status === 'partial' ? 'needs_user_action' : 'failed');
                onFinishTransfer?.(trackId, queueStatus, data.message || `${operationLabel} ${status}.`, {
                    totalItems: data.totalItems, completedItems: data.completedItems, resolvedItems: data.resolvedItems
                });
            }
            if (!transferMountedRef.current) return;
            clearTransferDismissTimer();
            updateProgress({
                ...data,
                status,
                phase: 'finished',
                currentName: data.currentName || data.results?.at(-1)?.name || items[0].name
            });
            if (status === 'completed') {
                transferDismissTimerRef.current = window.setTimeout(() => {
                    setTransferProgress((current) => current?.id === transferId ? null : current);
                    transferDismissTimerRef.current = null;
                }, 1800);
            }
        };
        try {
            const response = await fetch('/api/files/paste', {
                method: 'POST',
                headers: { ...paneHeaders(token, sourceLocation), 'Accept': 'text/event-stream', 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: items.map((item) => ({ name: item.name, isDirectory: item.isDirectory, path: normalisePanePath(item.path || `${source.path}/${item.name}`), sourceLocationId: source.locationId })), operation, sourceLocationId: source.locationId, sourceLocationRevision: sourceLocation.revision, targetLocationId: destination.locationId, targetLocationRevision: destinationLocation.revision, targetPath: destination.path })
            });
            let finalData;
            let finalEvent = 'complete';
            if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
                const terminal = await consumePasteProgressStream(response, (event, data) => {
                    if (event === 'start') {
                        updateProgress({ ...data, phase: 'preparing', status: 'running' });
                    } else if (event === 'item-start') {
                        updateProgress({ ...data, phase: 'transferring', status: 'running' });
                    } else if (event === 'item-result') {
                        trackProgress(data);
                        setTransferProgress((current) => {
                            if (!transferMountedRef.current || current?.id !== transferId) return current;
                            const previousFailures = (current.failures || []).filter((result) => result.itemIndex !== data.itemIndex);
                            const failures = data.result?.success === false
                                ? [...previousFailures, { ...data.result, itemIndex: data.itemIndex }].slice(0, PANE_TRANSFER_FAILURE_PREVIEW_LIMIT)
                                : previousFailures;
                            return { ...current, ...data, failures, phase: 'transferring', status: 'running' };
                        });
                    }
                });
                finalEvent = terminal.event;
                finalData = terminal.payload;
            } else {
                finalData = await response.json();
                if (!response.ok && !finalData.error) finalData.error = `${operationLabel} request failed (${response.status}).`;
            }
            const results = Array.isArray(finalData.results) ? finalData.results : [];
            const failures = results.filter((result) => result?.success === false).slice(0, PANE_TRANSFER_FAILURE_PREVIEW_LIMIT);
            const completedItems = Number.isInteger(finalData.completedItems) ? finalData.completedItems : results.filter((result) => result?.success === true).length;
            const failedItems = Number.isInteger(finalData.failedItems) ? finalData.failedItems : results.filter((result) => result?.success === false).length;
            const resolvedItems = Number.isInteger(finalData.resolvedItems) ? finalData.resolvedItems : results.length;
            const remainingItems = Number.isInteger(finalData.remainingItems) ? finalData.remainingItems : Math.max(0, totalItems - resolvedItems);
            // Only a successful terminal event and HTTP response may auto-dismiss the panel.
            const succeeded = finalEvent === 'complete' && finalData.success === true && response.ok;
            const status = succeeded ? 'completed' : (finalData.status === 'partial' || completedItems > 0 ? 'partial' : 'failed');
            finishProgress(status, {
                currentName: results.at(-1)?.name,
                totalItems,
                completedItems,
                failedItems,
                resolvedItems,
                remainingItems,
                failures,
                message: status === 'completed'
                    ? `${operationLabel} complete.`
                    : finalData.error || finalData.message || `${operationLabel} did not complete. Check the source and destination Locations before retrying.`
            });
            if (completedItems > 0 && transferMountedRef.current) {
                await Promise.all([loadFiles(sourceId, source.path, source.query), loadFiles(destinationId, destination.path, destination.query)]);
            }
        } catch (error) {
            clearTransferDismissTimer();
            const unconfirmedMessage = `${operationLabel} outcome is unconfirmed: ${error.message}. Check both Locations before retrying.`;
            if (trackId) onFinishTransfer?.(trackId, 'failed', unconfirmedMessage, { totalItems });
            if (transferMountedRef.current) updateProgress({
                status: 'unconfirmed',
                phase: 'finished',
                message: unconfirmedMessage
            });
        } finally {
            transferRunningRef.current = false;
        }
    };
    const runAction = async (id, action) => {
        const pane = windows.find((item) => item.id === id); const location = locationFor(pane?.locationId); const items = pane ? selectedItems(pane) : [];
        if (!pane || !location) return;
        const headers = paneHeaders(token, location);
        try {
            if (action === 'refresh') return loadFiles(id, pane.path, pane.query);
            if (action === 'upload') return fileInput.current?.click();
            if (action === 'select-all') return pane.nextOffset ? loadMore(pane, true) : patchWindow(id, { selected: pane.files.map(paneItemKey) });
            if (action === 'new-folder') { const name = window.prompt('Folder name'); if (!name?.trim()) return; const response = await fetch('/api/folders', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ folderName: name.trim(), currentPath: pane.path }) }); if (!response.ok) throw new Error('Could not create folder.'); }
            if (action === 'rename') { if (items.length !== 1) return announce('Select one item to rename.'); const name = window.prompt('New name', items[0].name); if (!name?.trim()) return; const oldPath = normalisePanePath(items[0].path || `${pane.path}/${items[0].name}`); const response = await fetch('/api/files/rename', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ oldPath, oldName: items[0].name, newName: name.trim(), currentPath: oldPath.split('/').slice(0, -1).join('/') }) }); if (!response.ok) throw new Error('Rename failed.'); }
            if (action === 'delete') { if (!items.length || !window.confirm(`Delete ${items.length} selected item${items.length === 1 ? '' : 's'}?`)) return; const groups = new Map(); items.forEach((item) => { const path = normalisePanePath(item.path || `${pane.path}/${item.name}`); const parent = path.split('/').slice(0, -1).join('/'); if (!groups.has(parent)) groups.set(parent, []); groups.get(parent).push({ name: path.split('/').pop(), path, isDirectory: item.isDirectory }); }); for (const [currentPath, group] of groups) { const response = await fetch('/api/files/delete', { method: 'DELETE', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPath, items: group }) }); if (!response.ok) throw new Error('Delete failed.'); } }
            if (action === 'download') {
                if (!items.length) return announce('Select files to download.');
                if (typeof onDownloadItems !== 'function') throw new Error('The Transfer Queue is unavailable.');
                const context = { locationId: pane.locationId, locationName: location.displayName || location.id, path: pane.path };
                // A folder or several items need an archive/queue choice, exactly like the Classical browser.
                if (items.length > 1 || items[0].isDirectory) { setDownloadDialog({ paneId: id, items, context, mode: defaultArchiveFormat || 'tar.gz' }); return; }
                onDownloadItems(items, context);
                setUploadQueueOpen(true);
                return announce('Download added to the Transfer Queue.');
            }
            if (action === 'share') { if (items.length !== 1 || items[0].isDirectory) return announce('Select one file to share.'); const response = await fetch('/api/files/share', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ locationId: pane.locationId, filePath: items[0].path, expiresIn: 86400, maxDownloads: 0 }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Share failed.'); if (data.data?.fullUrl) await navigator.clipboard.writeText(data.data.fullUrl); announce('Secure share link copied.'); return; }
            if (action === 'copy' || action === 'move') { if (!items.length) return announce(`Select files to ${action}.`); setClipboard({ sourceId: id, items, operation: action === 'copy' ? 'copy' : 'cut' }); return announce(`${action === 'copy' ? 'Copied' : 'Moved'} items are ready. Drop them into another open window.`); }
            announce(`${action.replace('-', ' ')} complete.`); await loadFiles(id, pane.path, pane.query);
        } catch (error) { patchWindow(id, { error: error.message }); }
    };
    const showLocationContextMenu = (event, locationId) => { event.preventDefault(); event.stopPropagation(); setContextMenu({ type: 'location', x: event.clientX, y: event.clientY, locationId }); };
    const showWindowContextMenu = (event, windowId) => { event.preventDefault(); event.stopPropagation(); setContextMenu({ type: 'window', x: event.clientX, y: event.clientY, windowId }); };
    const closeContextMenu = () => setContextMenu(null);
    const closeAccountMenu = () => { setAccountOpen(false); setStyleSettingsOpen(false); };
    const upload = async (event) => {
        const pane = activeWindow; const location = locationFor(pane?.locationId); const files = Array.from(event.target.files || []); event.target.value = '';
        if (!pane || !location || !files.length) return;
        const warning = files.length > 500
            ? '\n\nLarge uploads are split into child batches. Up to 2 batches can run concurrently; this may use more system/storage resources and can reduce overall efficiency.'
            : '';
        if (!window.confirm(`Upload ${files.length} file${files.length === 1 ? '' : 's'} to ${pane.path ? `/${pane.path}` : '/'}?${warning}`)) return;
        if (typeof onUploadFiles !== 'function') { patchWindow(pane.id, { error: 'Resumable API upload queue is unavailable.' }); return; }
        const items = files.map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
        onUploadFiles(items, [], {
            path: pane.path, locationId: pane.locationId, locationName: location.displayName || location.id,
        }, () => loadFiles(pane.id, pane.path, pane.query));
        setUploadQueueOpen(true);
        announce('Resumable upload added to the Transfer Queue.');
    };
    const hasExternalFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files') && !Array.from(event.dataTransfer?.types || []).includes('application/x-pane-file');
    const dropExternalFiles = async (event, destinationId) => {
        const pane = windowsRef.current.find((item) => item.id === destinationId); const location = locationFor(pane?.locationId);
        if (!pane || !location) return;
        if (typeof onUploadFiles !== 'function' || typeof collectDroppedUpload !== 'function') { patchWindow(pane.id, { error: 'Resumable API upload queue is unavailable.' }); return; }
        const dropped = await collectDroppedUpload(event.dataTransfer);
        if (!dropped.files.length && !dropped.directories.length) return;
        const warning = dropped.files.length > 500
            ? '\n\nLarge uploads are split into child batches. Up to 2 batches can run concurrently; this may use more system/storage resources and can reduce overall efficiency.'
            : '';
        if (!window.confirm(`Upload ${dropped.files.length} file${dropped.files.length === 1 ? '' : 's'} and ${dropped.directories.length} folder${dropped.directories.length === 1 ? '' : 's'} to ${pane.path ? `/${pane.path}` : '/'}?${warning}`)) return;
        onUploadFiles(dropped.files, dropped.directories, {
            path: pane.path, locationId: pane.locationId, locationName: location.displayName || location.id,
        }, () => loadFiles(pane.id, pane.path, pane.query));
        setUploadQueueOpen(true);
        announce('Resumable upload added to the Transfer Queue.');
    };
    const handleDrop = (event, destinationId) => {
        if (hasExternalFiles(event)) { event.preventDefault(); event.stopPropagation(); void dropExternalFiles(event, destinationId); return; }
        let payload; try { payload = JSON.parse(event.dataTransfer.getData('application/x-pane-file') || '{}'); } catch { return; }
        const source = windows.find((pane) => pane.id === payload.windowId); if (!source) return;
        const pending = clipboard?.sourceId === source.id ? clipboard : null;
        const items = pending?.items || (selectedItems(source).length ? selectedItems(source) : source.files.filter((file) => paneItemKey(file) === payload.key));
        void moveItems(source.id, destinationId, items, pending?.operation || 'cut');
        if (pending) setClipboard(null);
    };
    React.useEffect(() => { fetch('/api/locations', { headers: token ? { Authorization: `Bearer ${token}` } : {} }).then((response) => response.json()).then((data) => setLocations((data.locations || []).filter((location) => location?.id))).catch(() => announce('Unable to load Locations.')); }, [token]);
    React.useLayoutEffect(() => {
        const rail = locationRailRef.current;
        const launcher = rail?.querySelector('.pane-terminal-launch-card');
        const workspace = rail?.closest('.pane-workspace');
        if (!rail || !launcher || !workspace) return undefined;
        const observer = new ResizeObserver(measureLocationRail);
        observer.observe(rail);
        observer.observe(launcher);
        observer.observe(workspace);
        if (locationListRef.current) observer.observe(locationListRef.current);
        window.addEventListener('resize', measureLocationRail);
        measureLocationRail();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', measureLocationRail);
        };
    }, [locationRailOverflow, locations.length, measureLocationRail]);
    React.useEffect(() => {
        const close = (event) => {
            if (event.target.closest?.('.pane-account-menu, .account')) return;
            closeAccountMenu();
            setContextMenu(null);
            if (!event.target.closest?.('.pane-location-picker, .pane-location-picker-trigger')) setLocationPickerOpen(false);
        };
        window.addEventListener('click', close);
        return () => window.removeEventListener('click', close);
    }, []);
    React.useEffect(() => {
        if (!locationPickerOpen) return undefined;
        const closeOnEscape = (event) => {
            if (event.key !== 'Escape') return;
            setLocationPickerOpen(false);
            locationPickerTriggerRef.current?.focus();
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [locationPickerOpen]);
    const hasMaximizedWindow = [...windows, ...terminalWindows].some((pane) => pane.maximized && !pane.minimized);
    const locationRailPeekVisible = hasMaximizedWindow && locationRailPeek;
    React.useEffect(() => {
        if (!hasMaximizedWindow) setLocationRailPeek(false);
    }, [hasMaximizedWindow]);
    React.useEffect(() => {
        if (!locationRailPeekVisible) return undefined;
        const closeOnOutsidePointer = (event) => {
            if (event.target.closest?.('.pane-locations, .pane-rail-handle, .pane-location-picker, .pane-context-menu')) return;
            setLocationRailPeek(false);
        };
        const closeOnEscape = (event) => {
            if (event.key === 'Escape') setLocationRailPeek(false);
        };
        window.addEventListener('pointerdown', closeOnOutsidePointer);
        window.addEventListener('keydown', closeOnEscape);
        return () => {
            window.removeEventListener('pointerdown', closeOnOutsidePointer);
            window.removeEventListener('keydown', closeOnEscape);
        };
    }, [locationRailPeekVisible]);
    React.useEffect(() => {
        const allWindows = [...windows, ...terminalWindows];
        const active = allWindows.find((pane) => pane.id === activeId);
        if (activeId && (!active || active.minimized)) setActiveId(allWindows.filter((pane) => !pane.minimized).sort((left, right) => right.z - left.z)[0]?.id || null);
    }, [windows, terminalWindows, activeId]);
    React.useEffect(() => { if (!accountOpen) setStyleSettingsOpen(false); }, [accountOpen]);
    React.useEffect(() => { if (!backgroundEditorOpen || !customBackground) setBackgroundTip(null); }, [backgroundEditorOpen, customBackground]);
    React.useEffect(() => { localStorage.setItem('pane-background-theme', theme); }, [theme]);
    React.useEffect(() => {
        let active = true;
        let restoredUrl = '';
        backgroundLoadRef.current += 1;
        const loadId = backgroundLoadRef.current;
        setCustomBackground(null);
        setBackgroundEditorOpen(false);
        setBackgroundScale(1);
        setBackgroundPosition(centeredBackgroundPosition());
        setBackgroundFit('cover');
        setBackgroundStorageReady(false);
        Promise.allSettled([clearLegacyPaneBackgroundStorage(), loadPaneBackground(token)]).then(([, backgroundResult]) => {
            if (!active) return;
            if (backgroundResult.status === 'rejected') {
                setBackgroundStorageReady(true);
                return;
            }
            const record = backgroundResult.value;
            if (!record?.blob || !(record.blob instanceof Blob)) {
                setBackgroundStorageReady(true);
                return;
            }
            restoredUrl = URL.createObjectURL(record.blob);
            const image = new Image();
            image.onload = () => {
                if (!active || loadId !== backgroundLoadRef.current) {
                    URL.revokeObjectURL(restoredUrl);
                    restoredUrl = '';
                    if (active) setBackgroundStorageReady(true);
                    return;
                }
                setCustomBackground({ url: restoredUrl, blob: record.blob, name: record.name || 'Background image', width: image.naturalWidth, height: image.naturalHeight, size: record.size || record.blob.size });
                setBackgroundScale(normaliseBackgroundScale(record.scale));
                setBackgroundPosition(normaliseBackgroundPosition(record.position));
                setBackgroundFit(normaliseBackgroundFit(record.fit));
                setBackgroundStorageReady(true);
            };
            image.onerror = () => {
                URL.revokeObjectURL(restoredUrl);
                restoredUrl = '';
                setBackgroundStorageReady(true);
            };
            image.src = restoredUrl;
        });
        return () => {
            active = false;
            if (restoredUrl) URL.revokeObjectURL(restoredUrl);
        };
    }, [token]);
    const persistBackground = (background, scale, position, fit) => {
        if (!backgroundStorageReady || !background?.blob) return Promise.resolve(false);
        const record = {
            blob: background.blob,
            name: background.name,
            width: background.width,
            height: background.height,
            size: background.size,
            scale,
            position,
            fit
        };
        const pending = backgroundPersistenceRef.current
            .catch(() => {})
            .then(() => savePaneBackground(record, token));
        backgroundPersistenceRef.current = pending.catch(() => {});
        return pending;
    };
    React.useEffect(() => {
        void persistBackground(customBackground, backgroundScale, backgroundPosition, backgroundFit);
    }, [backgroundStorageReady, customBackground, backgroundScale, backgroundPosition, backgroundFit, token]);
    React.useEffect(() => () => {
        if (customBackground?.url) URL.revokeObjectURL(customBackground.url);
        if (pendingBackgroundUrlRef.current) URL.revokeObjectURL(pendingBackgroundUrlRef.current);
    }, [customBackground]);
    const selectBackground = (event) => {
        const [file] = event.target.files || [];
        event.target.value = '';
        if (!file || !file.type.startsWith('image/')) return announce('Choose an image file.');
        if (file.size > BACKGROUND_MAX_FILE_SIZE) return announce('Background image must be 5MB or smaller.');
        const objectUrl = URL.createObjectURL(file);
        const loadId = backgroundLoadRef.current + 1;
        backgroundLoadRef.current = loadId;
        if (pendingBackgroundUrlRef.current) URL.revokeObjectURL(pendingBackgroundUrlRef.current);
        pendingBackgroundUrlRef.current = objectUrl;
        const image = new Image();
        image.onload = () => {
            if (loadId !== backgroundLoadRef.current) {
                URL.revokeObjectURL(objectUrl);
                return;
            }
            pendingBackgroundUrlRef.current = '';
            setCustomBackground({ url: objectUrl, blob: file, name: file.name, width: image.naturalWidth, height: image.naturalHeight, size: file.size });
            setBackgroundScale(1);
            setBackgroundPosition(centeredBackgroundPosition());
            setBackgroundFit('cover');
            closeAccountMenu();
            setBackgroundEditorOpen(true);
            announce(`${file.name} is now the background.`);
        };
        image.onerror = () => {
            if (loadId !== backgroundLoadRef.current) {
                URL.revokeObjectURL(objectUrl);
                return;
            }
            pendingBackgroundUrlRef.current = '';
            URL.revokeObjectURL(objectUrl);
            announce('The background image could not be loaded.');
        };
        image.src = objectUrl;
    };
    const moveBackground = (axis, direction) => setBackgroundPosition((current) => ({ ...current, [axis]: clamp(current[axis] + direction * BACKGROUND_POSITION_STEP, 0, 100) }));
    const centerBackground = () => setBackgroundPosition(centeredBackgroundPosition());
    const changeBackgroundScale = (direction) => setBackgroundScale((current) => clamp(roundScale(current + direction * BACKGROUND_SCALE_STEP), BACKGROUND_MIN_SCALE, BACKGROUND_MAX_SCALE));
    const resetBackgroundPlacement = () => { setBackgroundScale(1); setBackgroundPosition(centeredBackgroundPosition()); setBackgroundFit('cover'); };
    const applyBackgroundFit = (fit) => {
        const layout = BACKGROUND_FIT_LAYOUT[normaliseBackgroundFit(fit)];
        setBackgroundFit(normaliseBackgroundFit(fit));
        setBackgroundScale(1);
        setBackgroundPosition({ x: layout.x, y: 50 });
    };
    const showBackgroundTip = (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-tip]') : null;
        if (!target || !event.currentTarget.contains(target)) { setBackgroundTip(null); return; }
        let x = event.clientX;
        let y = event.clientY;
        if (event.type === 'focus') { // Keyboard focus has no pointer, so anchor the tip above the focused button.
            const rect = target.getBoundingClientRect();
            x = rect.left + rect.width / 2;
            y = rect.top - 4;
        }
        const next = { text: target.dataset.tip, x: clamp(x, BACKGROUND_TIP_EDGE_PX, Math.max(BACKGROUND_TIP_EDGE_PX, window.innerWidth - BACKGROUND_TIP_EDGE_PX)), y, below: y < 44 };
        // Follow the pointer, but skip re-renders for sub-4px jitter so the whole workspace is not repainted on every mousemove.
        setBackgroundTip((current) => current && current.text === next.text && current.below === next.below && Math.abs(current.x - next.x) < 4 && Math.abs(current.y - next.y) < 4 ? current : next);
    };
    const hideBackgroundTip = () => setBackgroundTip(null);
    const clearBackground = () => {
        backgroundLoadRef.current += 1;
        if (pendingBackgroundUrlRef.current) {
            URL.revokeObjectURL(pendingBackgroundUrlRef.current);
            pendingBackgroundUrlRef.current = '';
        }
        setCustomBackground(null);
        setBackgroundEditorOpen(false);
        resetBackgroundPlacement();
        backgroundPersistenceRef.current = backgroundPersistenceRef.current
            .catch(() => {})
            .then(() => deletePaneBackground(token))
            .catch(() => {});
        announce('Using the default background.');
    };
    const saveBackgroundPlacement = async () => {
        try {
            if (!await persistBackground(customBackground, backgroundScale, backgroundPosition, backgroundFit)) throw new Error('Background storage is unavailable.');
            setBackgroundEditorOpen(false);
            announce('Background placement saved.');
        } catch {
            announce('Unable to save background placement.');
        }
    };
    const backgroundStyle = customBackground ? {
        '--pane-background-image': `url("${customBackground.url}")`,
        '--pane-background-scale': backgroundScale,
        '--pane-background-size': BACKGROUND_FIT_LAYOUT[backgroundFit].size,
        '--pane-background-position': `${backgroundPosition.x}% ${backgroundPosition.y}%`
    } : undefined;
    const transferVerb = transferProgress?.operation === 'copy' ? 'copy' : 'move';
    const transferTotal = Math.max(0, Number(transferProgress?.totalItems) || 0);
    const transferResolved = Math.min(transferTotal, Math.max(0, Number(transferProgress?.resolvedItems) || 0));
    const transferPercent = transferTotal ? transferResolved / transferTotal * 100 : 0;
    const windowSwitchItems = [
        ...windows.map((pane) => ({
            id: pane.id,
            label: locationFor(pane.locationId)?.displayName || pane.locationId,
            minimized: pane.minimized,
            active: activeId === pane.id && !pane.minimized
        })),
        ...terminalWindows.map((pane, index) => ({
            id: pane.id,
            label: `SSH Terminal ${index + 1}`,
            minimized: pane.minimized,
            active: activeId === pane.id && !pane.minimized
        }))
    ];
    const renderLocationCards = () => locations.map((location) => <button type="button" key={location.id} className={`pane-location-card${windows.some((pane) => pane.locationId === location.id) ? ' is-open' : ''}`} onClick={() => { openWindow(location.id); setLocationPickerOpen(false); setLocationRailPeek(false); }} onContextMenu={(event) => showLocationContextMenu(event, location.id)}><span className="folder-icon" aria-hidden="true">▰</span><span><strong>{location.displayName || location.id}</strong><small>{location.status || 'online'}</small></span></button>);
    return <div className={`pane-explorer${customBackground ? ' has-custom-background' : ''}`} data-theme={theme} style={backgroundStyle} onContextMenu={(event) => event.preventDefault()}>
        {customBackground && <div className="pane-custom-background-clip" aria-hidden="true"><div className="pane-custom-background" /></div>}
        <header className="pane-titlebar">
            <span className="app-mark" />
            <span className="app-name">LAB File Manager</span>
            <span className="connection-status">SECURE STORAGE</span>
            <div className="account-control">
                <button className="account" onClick={(event) => { event.stopPropagation(); setAccountOpen((open) => !open); }} aria-expanded={accountOpen}>
                    {user.username}
                    <span className="account-role">{user.role === 'admin' ? 'Admin' : user.role === 'superuser' ? 'Superuser' : 'User'}</span>
                    <span className="account-chevron">⌄</span>
                </button>
                {accountOpen && <div className="account-menu pane-account-menu">
                    <div className="account-summary"><strong>{user.username}</strong><span>{user.role === 'admin' ? 'System administrator' : user.role === 'superuser' ? 'Superuser' : 'Standard user'}</span></div>
                    {['admin', 'superuser'].includes(user.role) && <button type="button" onClick={() => { setAccountOpen(false); void openPrivateConsole('/dashboard'); }}>Dashboard</button>}
                    {user.role === 'admin' && <button type="button" onClick={() => { setAccountOpen(false); void openPrivateConsole('/admin'); }}>Admin console</button>}
                    {user.role === 'superuser' && <button type="button" onClick={() => { setAccountOpen(false); void openPrivateConsole('/super'); }}>Super panel</button>}
                    <button type="button" className="pane-account-share-manager" onClick={() => { closeAccountMenu(); onOpenShareLinks?.(); }}>Share Manager</button>
                    <button type="button" className="style-settings-trigger" aria-expanded={styleSettingsOpen} onClick={() => setStyleSettingsOpen((open) => !open)}>Style settings <span aria-hidden="true">⌄</span></button>
                    {styleSettingsOpen && <div className="pane-account-style">
                        <h2>Interface style</h2>
                        <p>Choose the central workspace appearance.</p>
                        <label>Interface mode<select aria-label="Interface style" value="pane" onChange={(event) => onStyleChange(event.target.value)}><option value="classical">Classical Style</option><option value="pane">Pane Style</option></select></label>
                        <label>Central background<select aria-label="Central background" value={theme} onChange={(event) => setTheme(event.target.value)}><option value="default">Default Gradient</option><option value="light">Clean Light</option><option value="silver">Silver Gray</option><option value="dos">MS-DOS</option></select></label>
                        <button type="button" className="pane-background-button" onClick={() => backgroundInput.current?.click()}>▧ Choose background image</button>
                        {customBackground && <button type="button" className="pane-background-edit-button" onClick={() => setBackgroundEditorOpen(true)}>▣ Edit background placement</button>}
                        <input ref={backgroundInput} className="pane-hidden-file" type="file" accept="image/*" onChange={selectBackground} />
                        {customBackground && <button type="button" className="pane-reset-background" onClick={clearBackground}>Use default background</button>}
                    </div>}
                    <hr />
                    <button type="button" className="danger" onClick={onLogout}>Log out</button>
                </div>}
            </div>
        </header>
        {shareManager}
        {customBackground && backgroundEditorOpen && <aside className="pane-background-editor" data-background-editor aria-label="Background image placement" onMouseOver={showBackgroundTip} onMouseMove={showBackgroundTip} onMouseLeave={hideBackgroundTip} onFocus={showBackgroundTip} onBlur={hideBackgroundTip} onClick={hideBackgroundTip}><div className="pane-background-editor-header"><div><span className="pane-background-eyebrow">BACKGROUND PLACEMENT</span><strong title={customBackground.name}>{customBackground.name}</strong></div><button type="button" className="pane-background-close" onClick={() => setBackgroundEditorOpen(false)} aria-label="Close background editor" data-tip="Close background editor">×</button></div><div className="pane-background-meta"><span>{customBackground.width} × {customBackground.height}px</span><span>{Math.round(customBackground.size / 1024)} KB</span></div><div className="pane-background-section"><span className="pane-background-label">Layout</span><div className="pane-background-fit-controls" role="group" aria-label="Background layout"><button type="button" className={backgroundFit === 'left' ? 'is-active' : ''} aria-pressed={backgroundFit === 'left'} onClick={() => applyBackgroundFit('left')} aria-label="Align image left" data-tip="Align left: original size, pinned to the left edge"><svg viewBox="0 0 24 18" aria-hidden="true"><rect className="fit-frame" x="1" y="1" width="22" height="16" rx="1.5" /><rect className="fit-image" x="3" y="4" width="9" height="10" rx="1" /></svg><span>Left</span></button><button type="button" className={backgroundFit === 'center' ? 'is-active' : ''} aria-pressed={backgroundFit === 'center'} onClick={() => applyBackgroundFit('center')} aria-label="Center image" data-tip="Center: original size, centered"><svg viewBox="0 0 24 18" aria-hidden="true"><rect className="fit-frame" x="1" y="1" width="22" height="16" rx="1.5" /><rect className="fit-image" x="7.5" y="4" width="9" height="10" rx="1" /></svg><span>Center</span></button><button type="button" className={backgroundFit === 'stretch' ? 'is-active' : ''} aria-pressed={backgroundFit === 'stretch'} onClick={() => applyBackgroundFit('stretch')} aria-label="Expand image to fill" data-tip="Expand: stretch to fill the whole central area"><svg viewBox="0 0 24 18" aria-hidden="true"><rect className="fit-frame" x="1" y="1" width="22" height="16" rx="1.5" /><rect className="fit-image" x="2.5" y="2.5" width="19" height="13" rx="1" /></svg><span>Expand</span></button></div></div><div className="pane-background-section"><span className="pane-background-label">Position</span><div className="pane-background-position-controls"><span /><button type="button" onClick={() => moveBackground('y', -1)} disabled={backgroundFit === 'stretch' || backgroundPosition.y <= 0} aria-label="Move background up" data-tip="Move background up">↑</button><span /><button type="button" onClick={() => moveBackground('x', -1)} disabled={backgroundFit === 'stretch' || backgroundPosition.x <= 0} aria-label="Move background left" data-tip="Move background left">←</button><button type="button" className="is-center" onClick={centerBackground} disabled={backgroundFit === 'stretch'} aria-label="Center background" data-tip="Center background">◎</button><button type="button" onClick={() => moveBackground('x', 1)} disabled={backgroundFit === 'stretch' || backgroundPosition.x >= 100} aria-label="Move background right" data-tip="Move background right">→</button><span /><button type="button" onClick={() => moveBackground('y', 1)} disabled={backgroundFit === 'stretch' || backgroundPosition.y >= 100} aria-label="Move background down" data-tip="Move background down">↓</button><span /></div></div><div className="pane-background-section"><span className="pane-background-label">Scale</span><div className="pane-background-scale-controls"><button type="button" onClick={() => changeBackgroundScale(-1)} disabled={backgroundScale <= BACKGROUND_MIN_SCALE} aria-label="Shrink background" data-tip="Shrink background">-</button><output aria-label="Background scale">{Math.round(backgroundScale * 100)}%</output><button type="button" onClick={() => changeBackgroundScale(1)} disabled={backgroundScale >= BACKGROUND_MAX_SCALE} aria-label="Expand background" data-tip="Expand background">+</button></div></div><div className="pane-background-editor-actions"><button type="button" onClick={resetBackgroundPlacement}>Reset placement</button><button type="button" className="danger" onClick={clearBackground}>Remove image</button><button type="button" className="save" onClick={() => void saveBackgroundPlacement()}>Save</button></div></aside>}{backgroundTip && createPortal(<div className={`pane-tip${backgroundTip.below ? ' is-below' : ''}`} data-theme={theme} role="tooltip" style={{ left: backgroundTip.x, top: backgroundTip.below ? backgroundTip.y + BACKGROUND_TIP_LIFT_PX + 14 : backgroundTip.y - BACKGROUND_TIP_LIFT_PX }}>{backgroundTip.text}</div>, document.body)}
        <nav className="pane-window-switcher" aria-label="Open panes">
            {windowSwitchItems.map((item) => <button
                type="button"
                key={item.id}
                className={`pane-window-switcher-item${item.active ? ' is-active' : ''}${item.minimized ? ' is-minimized' : ''}`}
                aria-pressed={item.active}
                title={`${item.label}${item.minimized ? ' (minimized)' : ''}`}
                onClick={() => item.minimized ? restoreWindow(item.id) : focusWindow(item.id)}
            ><span>{item.label}</span>{item.minimized && <small>Minimized</small>}</button>)}
            {!windowSwitchItems.length && <span className="pane-window-switcher-empty">No open panes</span>}
        </nav>
        <main className={`pane-workspace${hasMaximizedWindow ? ' has-maximized' : ''}${locationRailPeekVisible ? ' is-rail-peek' : ''}`}>
            {hasMaximizedWindow && <button type="button" className="pane-rail-handle" aria-label={locationRailPeekVisible ? 'Hide Locations' : 'Show Locations'} aria-expanded={locationRailPeekVisible} title={locationRailPeekVisible ? 'Hide Locations' : 'Show Locations'} onClick={() => setLocationRailPeek((open) => !open)}>
                {locationRailPeekVisible
                    ? <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true"><path d="M8 2 L3 8 L8 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    : <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true"><path d="M2 2 V14 M5 2 V14 M8 2 V14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>}
            </button>}
            <aside className="pane-side pane-locations" aria-label="Locations" ref={locationRailRef}>
                <div className="pane-heading" aria-hidden="true">LOCATIONS</div>
                <PaneTerminalLauncher onOpenTerminal={() => { openTerminalWindow(); setLocationRailPeek(false); }} />
                {locationRailOverflow ? <button ref={locationPickerTriggerRef} type="button" className="pane-location-picker-trigger" aria-haspopup="dialog" aria-expanded={locationPickerOpen} onClick={() => setLocationPickerOpen((open) => !open)}>
                    <span className="folder-icon" aria-hidden="true">▰</span><span><strong>Locations</strong><small>{locations.length} available</small></span>
                </button> : <div className="pane-location-list" ref={locationListRef}>{renderLocationCards()}</div>}
            </aside>
            {locationPickerOpen && locationRailOverflow && <section className="pane-location-picker" role="dialog" aria-labelledby="pane-location-picker-title">
                <header className="pane-location-picker-header"><div><span>LOCATION SELECTOR</span><strong id="pane-location-picker-title">Choose a Location</strong></div><button type="button" aria-label="Close Locations" onClick={() => setLocationPickerOpen(false)}>×</button></header>
                <div className="pane-location-list pane-location-picker-grid">{renderLocationCards()}</div>
            </section>}
            <section className="pane-center">
                <div className="pane-window-layer">
                    {windows.map((pane) => <PaneFileWindow key={pane.id} window={pane} location={locationFor(pane.locationId)} active={activeId === pane.id && !pane.minimized} selectedItems={selectedItems(pane)} onFocus={focusWindow} onClose={closeWindow} onMinimize={minimizeWindow} onToggleMaximize={toggleMaximizeWindow} onAction={runAction} onModeChange={(id, mode) => patchWindow(id, { mode })} onSortChange={changeSort} onQueryChange={(id, query) => patchWindow(id, { query })} onLoadFiles={loadFiles} onMore={loadMore} onChoose={choose} onDrop={handleDrop} onMove={moveWindow} onContextMenu={showWindowContextMenu} />)}
                    {terminalWindows.map((pane) => <PaneTerminalWindow key={pane.id} window={pane} token={token} active={activeId === pane.id && !pane.minimized} onFocus={focusWindow} onClose={closeTerminalWindow} onMinimize={minimizeWindow} onToggleMaximize={toggleMaximizeWindow} onMove={moveWindow} onTitlePointerDown={onTitlePointerDown(pane.id)} onTitlePointerMove={onTitlePointerMove(pane.id)} onTitlePointerUp={onTitlePointerUp(pane.id)} />)}
                </div>
                {(windows.some((pane) => pane.minimized) || terminalWindows.some((pane) => pane.minimized)) && <div className="pane-minimized-dock" aria-label="Minimized windows">
                    {windows.filter((pane) => pane.minimized).map((pane) => <div className="pane-minimized-item" data-window-id={pane.id} key={pane.id}><button type="button" className="pane-minimized-restore" onClick={() => restoreWindow(pane.id)} aria-label={`Restore ${locationFor(pane.locationId)?.displayName || pane.locationId}`} title="點擊還原">{locationFor(pane.locationId)?.displayName || pane.locationId}</button><button type="button" className="pane-minimized-close" onClick={() => closeWindow(pane.id)} aria-label={`Close minimized ${locationFor(pane.locationId)?.displayName || pane.locationId}`} title="Close window">×</button></div>)}
                    {terminalWindows.filter((pane) => pane.minimized).map((pane) => <div className="pane-minimized-item" data-window-id={pane.id} key={pane.id}><button type="button" className="pane-minimized-restore" onClick={() => restoreWindow(pane.id)} aria-label={`Restore terminal ${pane.id}`} title="點擊還原">SSH Terminal</button><button type="button" className="pane-minimized-close" onClick={() => closeTerminalWindow(pane.id)} aria-label={`Close minimized terminal ${pane.id}`} title="Close window">×</button></div>)}
                </div>}
                {!windows.length && !terminalWindows.length && <div className="pane-empty-state"><strong>Open a Location</strong><span>Each Location opens as an independent floating file explorer.</span></div>}
            </section>
            <PaneTools
                active={activeWindow}
                onUpload={() => fileInput.current?.click()}
                onAction={(action) => activeId && void runAction(activeId, action)}
                onToggleQueue={() => setUploadQueueOpen((open) => !open)}
                queueOpen={uploadQueueOpen}
                activeUploadCount={activeUploadCount}
                uploadAttentionCount={uploadAttentionCount}
            />
        </main>
        <input ref={fileInput} type="file" multiple hidden onChange={upload} />
        {downloadDialog && <div className="pane-download-mode-cover" onClick={() => setDownloadDialog(null)}>
            <section className="pane-download-mode" role="dialog" aria-modal="true" aria-labelledby="pane-download-mode-title" onClick={(event) => event.stopPropagation()}>
                <h2 id="pane-download-mode-title">Choose download mode</h2>
                <p>Download {downloadDialog.items.length} selected item{downloadDialog.items.length === 1 ? '' : 's'} as a single archive, or queue every file individually.</p>
                {[['tar.gz', 'tar.gz archive', ''], ['zip', 'zip archive', ''], ['queue', 'Queue (one file at a time)', "Files are downloaded individually using the browser's download settings."]].map(([mode, title, hint]) =>
                    <label className="pane-download-mode-option" key={mode}>
                        <input type="radio" name="paneDownloadMode" checked={downloadDialog.mode === mode} onChange={() => setDownloadDialog((current) => current && { ...current, mode })} />
                        <span><strong>{title}</strong>{hint && <small>{hint}</small>}</span>
                    </label>)}
                <div className="pane-download-mode-actions">
                    <button type="button" className="pane-download-mode-confirm" onClick={() => {
                        const { items, context, mode } = downloadDialog;
                        setDownloadDialog(null);
                        if (mode === 'queue') {
                            if (typeof onQueueDownloadItems !== 'function') { announce('The Transfer Queue is unavailable.'); return; }
                            void onQueueDownloadItems(items, context);
                        } else {
                            onArchiveFormatChange?.(mode);
                            onDownloadItems(items, context, mode);
                        }
                        setUploadQueueOpen(true);
                        announce('Download added to the Transfer Queue.');
                    }}>Start download</button>
                    <button type="button" onClick={() => setDownloadDialog(null)}>Cancel</button>
                </div>
            </section>
        </div>}
        {transferProgress && <div className="pane-transfer-cover" data-status={transferProgress.status}>
            <section className="pane-transfer-panel" role="dialog" aria-modal={transferProgress.status === 'running' ? 'true' : 'false'} aria-labelledby="pane-transfer-title" aria-describedby="pane-transfer-message">
                <header className="pane-transfer-header">
                    <div><span className="pane-transfer-eyebrow">FILE TRANSFER</span><h2 id="pane-transfer-title">{transferVerb === 'move' ? 'Move items' : 'Copy items'}</h2></div>
                    <span className="pane-transfer-indicator" aria-hidden="true">{transferProgress.status === 'completed' ? '✓' : transferProgress.status === 'running' ? '↻' : '!'}</span>
                </header>
                <div className="pane-transfer-current">
                    <span>{transferProgress.status === 'running' ? transferProgress.phase === 'preparing' ? 'Preparing transfer' : `${transferVerb === 'move' ? 'Moving' : 'Copying'} now` : 'Last item'}</span>
                    <strong title={transferProgress.currentName || ''}>{transferProgress.currentName || 'Selected items'}</strong>
                </div>
                <div className="pane-transfer-progress" role="progressbar" aria-label="Transfer progress" aria-valuemin="0" aria-valuemax={transferTotal} aria-valuenow={transferResolved} aria-valuetext={`${transferProgress.completedItems || 0} completed, ${transferProgress.remainingItems || 0} remaining`}>
                    <span style={{ width: `${transferPercent}%` }} />
                    {transferProgress.status === 'running' && <span className="pane-transfer-scan" aria-hidden="true" />}
                </div>
                <div className="pane-transfer-counts">
                    <strong>{transferProgress.completedItems || 0} of {transferTotal} items {transferVerb === 'move' ? 'moved' : 'copied'}</strong>
                    <span>{transferProgress.remainingItems || 0} remaining</span>
                    {transferProgress.failedItems > 0 && <span className="pane-transfer-failed-count">{transferProgress.failedItems} failed</span>}
                </div>
                <p id="pane-transfer-message" className="pane-transfer-message" role="status" aria-live="polite">{transferProgress.message}</p>
                {(transferProgress.failures || []).length > 0 && <ul className="pane-transfer-errors" aria-label="Failed items">
                    {(transferProgress.failures || []).map((result, index) => <li key={`${result.path || result.name}-${index}`}><strong>{result.name || result.path}</strong><span>{result.error || 'The item could not be transferred.'}</span></li>)}
                </ul>}
                {transferProgress.failedItems > (transferProgress.failures || []).length && <p className="pane-transfer-message">Showing {transferProgress.failures.length} of {transferProgress.failedItems} failed items.</p>}
                {transferProgress.status !== 'running' && <div className="pane-transfer-actions"><button type="button" onClick={dismissTransferProgress}>Close</button></div>}
            </section>
        </div>}
        <footer className="pane-statusbar">
            <span>{windows.length} open window{windows.length === 1 ? '' : 's'}</span>
            <span className="pane-statusbar-active">{activeWindow ? `Active: ${locationFor(activeWindow.locationId)?.displayName || activeWindow.locationId}` : 'Open a Location to begin'}</span>
        </footer>
        {uploadQueueOpen && <aside
            ref={uploadQueuePanelRef}
            id="pane-transfer-queue-panel"
            className="pane-upload-queue"
            role="dialog"
            aria-modal="false"
            aria-labelledby="pane-transfer-queue-title"
            style={{
                ...(uploadQueuePosition ? { left: `${uploadQueuePosition.left}px`, top: `${uploadQueuePosition.top}px`, right: 'auto', bottom: 'auto' } : {}),
                ...(uploadQueueSize ? { width: `${uploadQueueSize.width}px`, height: `${uploadQueueSize.height}px` } : {})
            }}
        >
            <div
                className="pane-upload-queue-heading"
                onPointerDown={startUploadQueueDrag}
                onPointerMove={moveUploadQueue}
                onPointerUp={finishUploadQueueDrag}
                onPointerCancel={finishUploadQueueDrag}
            >
                <strong id="pane-transfer-queue-title">Transfer Queue</strong>
                <button type="button" className="pane-upload-queue-close" onClick={() => setUploadQueueOpen(false)} aria-label="Close Transfer Queue">×</button>
            </div>
            <div className="pane-upload-queue-summary" role="status" aria-live="polite">
                <span className="pane-upload-queue-total"><b>{uploadTotals.doneFiles}/{uploadTotals.files}</b> files · {Math.round(uploadTotalPercent)}%</span>
                <span>{activeUploadCount} active</span>
                {uploadAttentionCount > 0 && <span className="pane-upload-queue-warn">{uploadAttentionCount} need attention</span>}
                <span className="pane-upload-queue-summary-actions">
                    {queueTransfers.some((item) => item.status === 'needs_user_action') &&
                        <button type="button" onClick={() => onClearNeedsAction?.()}>Clear needs action</button>}
                    <button type="button" disabled={uploadFinishedCount === 0} onClick={() => void onClearFinished?.()}
                        title="Clears every Completed and Cancelled record from this list. Running, failed and needs-action uploads are kept, and files that were already uploaded are not affected.">Clear list</button>
                </span>
            </div>
            <div className="pane-upload-queue-list">
                {queueTransfers.length === 0 && <p className="pane-upload-queue-empty">No transfers in the queue.</p>}
                {queueTransfers.slice(-8).map((item) => {
                    const running = ['running', 'retrying'].includes(item.status);
                    const inFlight = running || item.status === 'queued';
                    const percent = uploadItemPercent(item);
                    const progress = item.progress || {};
                    const totalFiles = Number(progress.totalItems) || 0;
                    const doneFiles = item.status === 'completed' ? totalFiles : Math.min(totalFiles, Number(progress.completedItems) || 0);
                    const currentName = running && item.currentFile ? item.currentFile : (item.fileLabel || item.label);
                    const queuePathLabel = (name, path) => `${name || ''}:/${String(path || '').replace(/^\/+/, '')}`;
                    const isDownload = item.kind === 'download' || item.kind === 'download-set';
                    const isExternal = Boolean(item.external);
                    const destination = queuePathLabel(item.locationName || item.locationId, item.destinationPath);
                    const routeLabel = isExternal
                        ? `${destination} \u2192 ${queuePathLabel(item.targetLocationName || item.targetLocationId, item.targetPath)}`
                        : destination;
                    const routeTag = isDownload || isExternal ? 'From' : 'To';
                    const showDetail = item.status !== 'completed' && !(running && item.currentFile) && item.detail;
                    return <article className={`pane-upload-queue-item queue-status-${item.status} queue-kind-${item.kind}`} data-queue-kind={item.kind} key={item.id}>
                        <div className="pane-upload-queue-dest" title={routeLabel}><span>{routeTag}</span>{routeLabel}</div>
                        <div className="pane-upload-queue-row">
                            <b className="pane-upload-queue-name" title={currentName}>{currentName}</b>
                            {running && <span className="pane-upload-queue-flow" aria-hidden="true"><i /><i /><i /></span>}
                            <span className="pane-upload-queue-state">{item.status === 'completed' ? 'Completed' : (inFlight ? `${Math.round(percent)}%` : uploadStatusLabels[item.status] || item.status)}</span>
                        </div>
                        {inFlight && <div className="pane-upload-queue-bar" role="progressbar" aria-label={`Transfer progress for ${currentName}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}><span style={{ width: `${percent}%` }} /></div>}
                        <div className="pane-upload-queue-meta">
                            <small>{isDownload && !totalFiles ? 'Preparing download' : running && totalFiles && !isDownload ? `${isExternal ? 'Item' : 'File'} ${Math.min(totalFiles, doneFiles + 1)}/${totalFiles}` : `${doneFiles}/${totalFiles} ${isExternal ? 'items' : 'files'}`}{progress.totalBytes ? ` · ${formatQueueSize(item.status === 'completed' ? progress.totalBytes : progress.completedBytes || 0)} / ${formatQueueSize(progress.totalBytes)}` : ''}</small>
                            <span className="pane-upload-queue-actions">
                                {!isExternal && ['queued', 'running', 'retrying'].includes(item.status) && <button type="button" onClick={() => onCancelUpload?.(item.id)}>Cancel</button>}
                                {item.kind === 'upload' && item.serverSessionId && item.status === 'needs_user_action' && <button type="button" onClick={() => {
                                    if (item.errorCategory === 'validation' && onRetryUpload) return onRetryUpload(item.id);
                                    const pane = windowsRef.current.find(candidate => candidate.locationId === item.locationId) || activeWindow;
                                    onResumeUpload?.(item, pane ? () => loadFiles(pane.id, pane.path, pane.query) : undefined);
                                }}>{item.errorCategory === 'validation' && onRetryUpload ? 'Retry upload' : 'Resume'}</button>}
                                {['completed', 'cancelled'].includes(item.status) &&
                                    <button type="button" title="Clear this record from the list. Files that were already uploaded are not affected." onClick={() => void onDiscardUpload?.(item.id)}>Clear</button>}
                                {['failed', 'needs_user_action'].includes(item.status) &&
                                    <button type="button"
                                        title={item.serverSessionId ? 'Discard deletes the unfinished upload session on the server, so this upload can no longer be resumed. Files already uploaded are kept.' : 'Remove this record from the list.'}
                                        onClick={() => void onDiscardUpload?.(item.id)}>{item.serverSessionId ? 'Discard' : 'Remove'}</button>}
                            </span>
                        </div>
                        {showDetail && <small className={`pane-upload-queue-detail`} role="status" aria-live="polite">{item.detail}</small>}
                    </article>;
                })}
            </div>
        </aside>}
        {contextMenu && <div ref={menuPosition.ref} className="pane-context-menu" style={menuPosition.style} onClick={(event) => event.stopPropagation()}>{contextMenu.type === 'location' ? <button type="button" onClick={() => { onDismissTerminalMenu?.(); openWindow(contextMenu.locationId); closeContextMenu(); }}>Open new window</button> : <>{[['upload', 'Upload'], ['new-folder', 'New Folder'], ['rename', 'Rename'], ['move', 'Move'], ['copy', 'Copy'], ['delete', 'Delete'], ['share', 'Share'], ['download', 'Download'], ['refresh', 'Refresh']].map(([action, label]) => <button type="button" key={action} onClick={() => { onDismissTerminalMenu?.(); void runAction(contextMenu.windowId, action); closeContextMenu(); }}>{label}</button>)}</>}</div>}
        {toast && <div className="pane-toast" role="status">{toast}</div>}
        </div>;
}

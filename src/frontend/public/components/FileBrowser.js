import React from 'react';
import { readDirectory, appendPage } from './directory-pages.js';
import WebQueueStore from '../queue/store.js';
import VirtualFileList from './VirtualFileList.js';
import PaneWorkspace from './PaneWorkspace.js';
import { buildBrowserManifestPages, buildBrowserUploadManifest, inferBrowserUploadDirectories, planBrowserUploadChildren, rebindBrowserUploadManifest } from '../upload-batching.js';
import { compareFileNames, sortFiles } from './file-sort-utils.js';
export { sortFiles };

const formatSize = (size) => {
    if (!size) return size === 0 ? '0 B' : '--';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(size) / Math.log(1024)), units.length - 1);
    return `${(size / Math.pow(1024, index)).toFixed(index ? 1 : 0)} ${units[index]}`;
};

const formatDate = (value) => value ? new Date(value).toLocaleString() : '--';
const itemKey = (item) => item.path || item.name;
const fileIcon = (item) => item.isDirectory ? '📁' : '📄';
const normalisePath = (value) => (value || '').replace(/^\/+|\/+$/g, '');
const formatRate = (bytesPerSecond) => {
    if (!bytesPerSecond || bytesPerSecond < 1) return '--';
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    let value = bytesPerSecond;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
};
export const deleteGroups = (items, currentPath) => {
    const groups = new Map();
    items.forEach(item => {
        const path = normalisePath(item.path || [currentPath, item.name].filter(Boolean).join('/'));
        const parent = path.split('/').slice(0, -1).join('/');
        if (!groups.has(parent)) groups.set(parent, []);
        groups.get(parent).push({ name: path.split('/').pop(), path, isDirectory: item.isDirectory });
    });
    return [...groups].map(([currentPath, items]) => ({ currentPath, items }));
};
export function createRequestGate() {
    let generation = 0;
    let controller;
    return {
        invalidate() { generation += 1; controller?.abort(); },
        capture() { const current = generation; return () => current === generation; },
        begin() {
            this.invalidate();
            controller = new AbortController();
            return { signal: controller.signal, current: this.capture() };
        }
    };
}
const fileType = (item) => {
    if (item.isDirectory) return 'File folder';
    const extension = item.name?.split('.').pop();
    return extension && extension !== item.name ? `${extension.toUpperCase()} file` : 'File';
};
export const classifyTransferError = (error) => {
    const message = String(error?.message || error || '').toLowerCase();
    const status = Number(error?.status || error?.statusCode || message.match(/\b(400|401|403|404|409|5\d\d)\b/)?.[1] || 0);
    if (status >= 500) return 'server_error';
    if (message.includes('401') || message.includes('unauthor')) return 'authentication';
    if (message.includes('403') || message.includes('permission')) return 'permission';
    if (message.includes('404') || message.includes('not found')) return 'source_missing';
    if (message.includes('409') || message.includes('conflict')) return 'conflict';
    if (message.includes('source changed') || message.includes('modified after')) return 'source_changed';
    if (message.includes('destination') && (message.includes('unavailable') || message.includes('missing'))) return 'destination_unavailable';
    if (status === 400 || message.includes('invalid') || message.includes('validation')) return 'validation';
    if (message.includes('timeout') || message.includes('timed out')) return 'timeout';
    if (message.includes('network') || message.includes('connect') || message.includes('fetch')) return 'network';
    if (message.includes('cancel')) return 'cancelled';
    return 'unknown';
};

const readDirectoryEntries = (reader) => new Promise((resolve, reject) => {
    const entries = [];
    const read = () => reader.readEntries((batch) => {
        if (!batch.length) return resolve(entries);
        entries.push(...batch);
        read();
    }, reject);
    read();
});

const readDroppedEntry = async (entry, prefix = '') => {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        return { files: [{ file, relativePath }], directories: [] };
    }

    const children = await readDirectoryEntries(entry.createReader());
    const nested = await Promise.all(children.map((child) => readDroppedEntry(child, relativePath)));
    return {
        files: nested.flatMap((result) => result.files),
        directories: [relativePath, ...nested.flatMap((result) => result.directories)]
    };
};

const collectDroppedUpload = async (dataTransfer) => {
    const entries = Array.from(dataTransfer.items || [])
        .filter((item) => item.kind === 'file')
        .map((item) => item.webkitGetAsEntry?.())
        .filter(Boolean);

    if (entries.length) {
        const results = await Promise.all(entries.map((entry) => readDroppedEntry(entry)));
        return {
            files: results.flatMap((result) => result.files),
            directories: [...new Set(results.flatMap((result) => result.directories))]
        };
    }

    const files = Array.from(dataTransfer.files || []).map((file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name
    }));
    return { files, directories: [] };
};

export default function FileBrowser({ token, user, onLogout }) {
    const [page, setPage] = React.useState(null);
    const paging = React.useRef(null);
    const treeRequests = React.useRef(new Map());
    const [files, setFiles] = React.useState([]);
    const [locations, setLocations] = React.useState([]);
    const [locationId, setLocationId] = React.useState('');
    const [expandedLocations, setExpandedLocations] = React.useState({});
    const [locationsLoading, setLocationsLoading] = React.useState(true);
    const [currentPath, setCurrentPath] = React.useState('');
    const [displayPath, setDisplayPath] = React.useState('/');
    const [selected, setSelected] = React.useState([]);
    const selectionAnchor = React.useRef(null);
    const [search, setSearch] = React.useState('');
    const [searching, setSearching] = React.useState(false);
    const [pathBeforeSearch, setPathBeforeSearch] = React.useState('');
    const [loading, setLoading] = React.useState(true);
    const [downloading, setDownloading] = React.useState(false);
    const [moving, setMoving] = React.useState(false);
    const [transferStatus, setTransferStatus] = React.useState('');
    const [error, setError] = React.useState('');
    const [aiAnalysis, setAiAnalysis] = React.useState(null);
    const [aiAvailable, setAiAvailable] = React.useState(false);
    const aiAbortRef = React.useRef(null);
    const aiJobRef = React.useRef(null);
    const [modal, setModal] = React.useState(null);
    const [context, setContext] = React.useState(null);
    const [createdShareLinks, setCreatedShareLinks] = React.useState(null);
    const [shareLinks, setShareLinks] = React.useState([]);
    const [shareLinksLoading, setShareLinksLoading] = React.useState(false);
    const [locationTrees, setLocationTrees] = React.useState({});
    const [dragItems, setDragItems] = React.useState([]);
    const [dropTarget, setDropTarget] = React.useState(null);
    const [fileDropTarget, setFileDropTarget] = React.useState(null);
    const [viewMode, setViewMode] = React.useState(() => localStorage.getItem('file-view-mode') || 'details');
    const [interfaceStyle, setInterfaceStyle] = React.useState(() => localStorage.getItem('interface-style') || 'classical');
    const [archiveFormat, setArchiveFormat] = React.useState(() => localStorage.getItem('archive-format') || 'tar.gz');
    const [sortKey, setSortKey] = React.useState('name');
    const [sortDirection, setSortDirection] = React.useState('asc');
    const [downloadModeDraft, setDownloadModeDraft] = React.useState('tar.gz');
    const [queueItems, setQueueItems] = React.useState([]);
    const [queueOpen, setQueueOpen] = React.useState(false);
    const [accountOpen, setAccountOpen] = React.useState(false);
    const inputRef = React.useRef(null);
    const resumeDirectoryInputRef = React.useRef(null);
    const resumeTargetRef = React.useRef(null);
    const accountRef = React.useRef(null);
    const dragExpandTimer = React.useRef(null);
    const notificationTimer = React.useRef(null);
    const downloadInProgress = React.useRef(false);
    const locationsLoaded = React.useRef(false);
    const locationRefreshInProgress = React.useRef(false);
    const requestGate = React.useRef(null);
    if (!requestGate.current) requestGate.current = createRequestGate();
    const sessionRef = React.useRef(null);
    if (!sessionRef.current) sessionRef.current = { active: true, controller: new AbortController() };
    const navigationPathRef = React.useRef('');
    const locationIdRef = React.useRef(locationId);
    locationIdRef.current = locationId;
    const locationsRef = React.useRef([]);
    const queueItemsRef = React.useRef([]);
    const queueJobsRef = React.useRef(new Map());
    const queueAbortControllersRef = React.useRef(new Map());
    const queueRunningRef = React.useRef(false);
    const queueRetryTimersRef = React.useRef(new Map());
    const uploadAttemptsRef = React.useRef(new Map());
    const queueStoreRef = React.useRef(null);
    if (!queueStoreRef.current) queueStoreRef.current = new WebQueueStore();
    const openPrivateConsole = async (destination) => {
        const session = sessionRef.current;
        try {
            const response = await fetch('/auth/browser-handoff', {
                method: 'POST',
                headers: token ? { Authorization: `Bearer ${token}` } : {}
            });
            if (!response.ok) throw new Error('Unable to open the console');
            const { url } = await response.json();
            if (!session.active) return;
            window.location.assign(`${url}?destination=${encodeURIComponent(destination)}`);
        } catch (handoffError) {
            if (session.active) setError(handoffError.message);
        }
    };
    // queueItemsRef is written by every queue mutator at the moment it calls setQueueItems. Re-assigning it from
    // render state here could roll back a just-written update (lost progress) when a render lands in between.
    React.useEffect(() => { queueStoreRef.current.replace(queueItems); }, [queueItems]);

    // Each render's actions retain the revision that produced their file/selection data.
    const headersForLocation = (requestedLocationId) => {
        const revision = locations.find(location => location.id === requestedLocationId)?.revision;
        return {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(requestedLocationId ? { 'X-Location-ID': requestedLocationId } : {}),
            ...(revision ? { 'X-Location-Revision': revision } : {})
        };
    };
    const authHeaders = headersForLocation(locationId);
    const locationRevision = locations.find(location => location.id === locationId)?.revision;
    const isCurrentLocation = (id, revision) => locationsRef.current.some(location => location.id === id && location.revision === revision);
    const sortedFiles = React.useMemo(() => searching ? sortFiles(files, sortKey, sortDirection) : files, [files, searching, sortKey, sortDirection]);
    // Column-header sorting: clicking the active column flips the direction,
    // clicking another column starts that column in ascending order.
    const toggleSort = (key) => {
        if (key === sortKey) setSortDirection((current) => current === 'asc' ? 'desc' : 'asc');
        else { setSortKey(key); setSortDirection('asc'); }
    };
    const selectedSet = React.useMemo(() => new Set(selected), [selected]);
    const sortedIndices = React.useMemo(() => new Map(sortedFiles.map((file, index) => [itemKey(file), index])), [sortedFiles]);
    const selectedItems = React.useMemo(() => files.filter(file => selectedSet.has(itemKey(file))), [files, selectedSet]);
    const pathForItem = (item) => normalisePath(item.path || (currentPath ? `${currentPath}/${item.name}` : item.name));

    React.useEffect(() => {
        let active = true;
        fetch('/api/upload/sessions', { headers: headersForLocation('') })
            .then(response => response.ok ? response.json() : Promise.reject(new Error('Unable to restore upload sessions.')))
            .then(data => {
                if (!active || !sessionRef.current.active) return;
                const existingIds = new Set(queueItemsRef.current.map(item => item.serverSessionId).filter(Boolean));
                const restored = (data.sessions || []).filter(session => session?.sessionId && !existingIds.has(session.sessionId))
                    .map(session => {
                        const status = session.status === 'completed' ? 'completed'
                            : session.status === 'cancelled' ? 'cancelled'
                                : session.status === 'failed' ? 'failed' : 'needs_user_action';
                        return {
                            id: `resume-${session.sessionId}`, serverSessionId: session.sessionId,
                            clientAttemptId: session.clientAttemptId,
                            serverOrigin: window.location.origin, ownerId: user.id,
                            expectedFileCount: session.expectedFileCount,
                            expectedDirectoryCount: session.expectedDirectoryCount,
                            label: `Resume ${session.expectedFileCount} file(s)`, kind: 'upload', paths: [],
                            destinationPath: session.path || '', locationId: session.locationId,
                            locationName: locations.find(location => location.id === session.locationId)?.displayName || session.locationId,
                            status,
                            detail: status === 'completed' ? 'Server reports this upload session completed.'
                                : status === 'cancelled' ? 'Upload session was cancelled; completed files remain in the Location.'
                                    : status === 'failed' ? 'Upload session failed; inspect the Location before starting a replacement.'
                                        : 'Select the original files or folder to verify and resume unfinished ranges.',
                            progress: { completedBytes: session.uploadedSize || 0, totalBytes: session.totalSize,
                                percentage: session.totalSize ? (session.uploadedSize || 0) / session.totalSize * 100
                                    : status === 'completed' ? 100 : null,
                                bytesPerSecond: null, etaSeconds: null, completedItems: status === 'completed' ? session.expectedFileCount : 0,
                                totalItems: session.expectedFileCount, updatedAt: Date.now() },
                        };
                    });
                if (restored.length) {
                    const next = [...queueItemsRef.current, ...restored];
                    queueItemsRef.current = next;
                    setQueueItems(next);
                    setQueueOpen(true);
                }
            })
            .catch(() => {});
        return () => { active = false; };
    }, [token, user.id]);

    const loadLocations = async () => {
        if (locationRefreshInProgress.current) return;
        locationRefreshInProgress.current = true;
        const session = sessionRef.current;
        if (!locationsLoaded.current) setLocationsLoading(true);
        try {
            const response = await fetch('/api/locations', { headers: headersForLocation(''), signal: session.controller.signal });
            if (!response.ok) throw new Error('Unable to load Locations.');
            const data = await response.json();
            if (!session.active) return;
            const available = (data.locations || []).filter((location) => location && location.id);
            const changed = new Set(locationsRef.current.filter(previous => !available.some(location => location.id === previous.id && location.revision === previous.revision)).map(location => location.id));
            locationsRef.current = available;
            locationsLoaded.current = true;
            setLocations(available);
            setLocationTrees((current) => Object.fromEntries(available.map((location) => [
                location.id,
                (!changed.has(location.id) && current[location.id]) || { path: '', name: '/', expanded: true, loaded: false, children: [] }
            ])));
            setExpandedLocations((current) => Object.fromEntries(available.map((location, index) => [location.id, current[location.id] ?? index === 0])));
            const nextLocationId = available.some(location => location.id === locationIdRef.current) ? locationIdRef.current : available[0]?.id || '';
            if (changed.size) {
                setModal(null); setContext(null); setCreatedShareLinks(null);
                setDragItems([]); setDropTarget(null); setFileDropTarget(null);
                setTransferStatus('');
            }
            if (nextLocationId !== locationIdRef.current || changed.has(nextLocationId)) {
                requestGate.current.invalidate();
                navigationPathRef.current = '';
                setFiles([]); setSelected([]); selectionAnchor.current = null;
                setCurrentPath(''); setDisplayPath('/'); setSearch(''); setSearching(false); setPathBeforeSearch('');
                setTransferStatus('');
                setLocationId(nextLocationId);
            }
        } catch (requestError) { if (session.active) setError(requestError.message); }
        finally {
            locationRefreshInProgress.current = false;
            if (session.active) setLocationsLoading(false);
        }
    };

    const loadAiAvailability = async () => {
        const session = sessionRef.current;
        try {
            const response = await fetch('/api/ai/availability', {
                headers: headersForLocation(''),
                signal: session.controller.signal,
                cache: 'no-store'
            });
            if (!response.ok) throw new Error('AI analysis is unavailable.');
            const data = await response.json();
            if (session.active) setAiAvailable(data.available === true);
        } catch {
            if (session.active && !session.controller.signal.aborted) setAiAvailable(false);
        }
    };

    const loadFiles = async (path = currentPath, requestedLocationId = locationId) => {
        const request = requestGate.current.begin();
        setPage(null);
        setLoading(true); setError(''); setContext(null); setModal(null); setSelected([]); setFiles([]);
        selectionAnchor.current = null;
        try {
            const data = await readDirectory({ path, sort: sortKey, order: sortDirection,
                headers: headersForLocation(requestedLocationId), signal: request.signal });
            if (!request.current()) return;
            setFiles(data.files);
            setPage(data.nextOffset ? { nextOffset: data.nextOffset, total: data.total, request } : null);
            setCurrentPath(data.path);
            setDisplayPath(data.path || '/');
            setSearching(false); setSearch(''); setSelected([]);
        } catch (requestError) {
            if (request.current()) setError(requestError.message);
        } finally {
            if (request.current()) setLoading(false);
        }
    };

    const loadMore = async (all = false) => {
        if (!page?.request.current() || paging.current === page) return;
        paging.current = page;
        setError('');
        try {
            const data = await readDirectory({ path: currentPath, sort: sortKey, order: sortDirection,
                headers: headersForLocation(locationId), signal: page.request.signal, offset: page.nextOffset, all });
            if (!page.request.current()) return;
            const combined = appendPage(files, data.files);
            setFiles(combined);
            setPage(data.nextOffset ? { ...page, nextOffset: data.nextOffset, total: data.total } : null);
            if (all) setSelected(combined.map(itemKey));
        } catch (error) {
            if (page.request.current()) setError(error.message);
        } finally {
            if (paging.current === page) paging.current = null;
        }
    };

    // Re-fetch the current directory whenever the sort selection changes so the
    // server returns items already ordered (pagination stays correct). The
    // requestGate cancels any in-flight listing request, so rapid sort toggling
    // cannot interleave stale responses.
    React.useEffect(() => {
        if (searching || loading || files.length === 0) return;
        void loadFiles(currentPath, locationId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sortKey, sortDirection]);

    const refreshCurrentDirectory = async () => {
        const refreshPath = currentPath;
        const refreshLocationId = locationId;
        const current = requestGate.current.capture();
        setLoading(true); setError('');
        try {
            await loadLocations();
            if (!current()) return;
            const response = await fetch('/api/files/refresh-cache', {
                method: 'POST',
                headers: { ...headersForLocation(refreshLocationId), 'Content-Type': 'application/json' },
                body: JSON.stringify({ directoryPath: refreshPath }),
                cache: 'no-store'
            });
            if (!response.ok) throw new Error('Unable to refresh this folder.');
            if (!current()) return;
            await loadFiles(refreshPath, refreshLocationId);
        } catch (requestError) {
            if (!current()) return;
            setError(requestError.message);
            setLoading(false);
        }
    };

    const updateTreeNode = (node, targetPath, update) => {
        if (node.path === targetPath) return update(node);
        return { ...node, children: node.children.map((child) => updateTreeNode(child, targetPath, update)) };
    };

    const loadTreeChildren = async (requestedLocationId, path, force = false, offset = 0) => {
        const targetPath = normalisePath(path);
        const session = sessionRef.current;
        const current = requestGate.current.capture();
        const headers = headersForLocation(requestedLocationId);
        const revision = headers['X-Location-Revision'];
        const key = JSON.stringify([requestedLocationId, targetPath]);
        const request = Symbol();
        treeRequests.current.set(key, request);
        try {
            const data = await readDirectory({ path: targetPath, sort: 'name', order: 'asc',
                folders: true, offset, headers, signal: session.controller.signal });
            if (treeRequests.current.get(key) !== request) return;
            if (!session.active || !isCurrentLocation(requestedLocationId, revision)) return;
            const children = (data.files || [])
                .filter((file) => file && file.name && file.isDirectory)
                .map((file) => ({ path: normalisePath(file.path), name: file.name, expanded: false, loaded: false, children: [] }))
                .sort((left, right) => compareFileNames(left.name, right.name));
            setLocationTrees((current) => ({
                ...current,
                [requestedLocationId]: updateTreeNode(
                    current[requestedLocationId] || { path: '', name: '/', expanded: true, loaded: false, children: [] },
                    targetPath,
                    (node) => ({ ...node, expanded: offset ? node.expanded : true, loaded: true,
                        nextOffset: data.nextOffset, children: offset ? appendPage(node.children, children) : children })
                )
            }));
        } catch (requestError) {
            if (!force && treeRequests.current.get(key) === request && session.active && current() && isCurrentLocation(requestedLocationId, revision)) setError(requestError.message);
        } finally {
            if (treeRequests.current.get(key) === request) treeRequests.current.delete(key);
        }
    };

    const toggleFolder = (requestedLocationId, node) => {
        if (node.expanded) {
            setLocationTrees((current) => ({
                ...current,
                [requestedLocationId]: updateTreeNode(current[requestedLocationId], node.path, (item) => ({ ...item, expanded: false }))
            }));
        } else if (node.loaded) {
            setLocationTrees((current) => ({
                ...current,
                [requestedLocationId]: updateTreeNode(current[requestedLocationId], node.path, (item) => ({ ...item, expanded: true }))
            }));
        } else {
            loadTreeChildren(requestedLocationId, node.path);
        }
    };

    const toggleLocation = (requestedLocationId) => {
        const expanded = !expandedLocations[requestedLocationId];
        setExpandedLocations((current) => ({ ...current, [requestedLocationId]: expanded }));
        if (expanded) loadTreeChildren(requestedLocationId, '');
    };

    React.useEffect(() => {
        sessionRef.current = { active: true, controller: new AbortController() };
        loadLocations();
        loadAiAvailability();
        return () => { sessionRef.current.active = false; sessionRef.current.controller.abort(); requestGate.current.invalidate(); };
    }, [token, user.id, user.username]);

    React.useEffect(() => {
        const healthTimer = window.setInterval(() => { loadLocations(); loadAiAvailability(); }, 15000);
        return () => window.clearInterval(healthTimer);
    }, [token]);

    React.useEffect(() => {
        const handleLocationsUpdated = () => { loadLocations(); };
        window.addEventListener('locations-updated', handleLocationsUpdated);
        return () => window.removeEventListener('locations-updated', handleLocationsUpdated);
    }, [token]);
    React.useEffect(() => {
        if (!locationId) {
            requestGate.current.invalidate();
            setPage(null); setFiles([]); setSelected([]); setLoading(false); setModal(null); setContext(null);
            setCurrentPath(''); setDisplayPath('/'); setSearch(''); setSearching(false);
            return;
        }
        loadFiles(navigationPathRef.current);
        loadTreeChildren(locationId, '');
    }, [locationId, locationRevision]);
    React.useEffect(() => {
        if (modal !== 'move') return;
        locations.forEach((location) => {
            if (!locationTrees[location.id]?.loaded) loadTreeChildren(location.id, '');
        });
    }, [modal, locations]);
    React.useEffect(() => {
        const close = (event) => {
            setContext(null);
            if (!accountRef.current || !accountRef.current.contains(event.target)) setAccountOpen(false);
        };
        window.addEventListener('click', close);
        return () => window.removeEventListener('click', close);
    }, []);
    React.useEffect(() => () => {
        aiAbortRef.current?.abort();
        const activeAiJob = aiJobRef.current;
        if (activeAiJob?.jobId) {
            fetch(`/api/ai/analyze/${encodeURIComponent(activeAiJob.jobId)}/cancel`, {
                method: 'POST', headers: authHeaders, keepalive: true
            }).catch(() => {});
        }
        if (activeAiJob?.timeout) window.clearTimeout(activeAiJob.timeout);
        aiJobRef.current = null;
        window.clearTimeout(dragExpandTimer.current);
        window.clearTimeout(notificationTimer.current);
        queueRetryTimersRef.current.forEach((timer) => window.clearTimeout(timer));
        queueRetryTimersRef.current.clear();
        queueAbortControllersRef.current.forEach((controller) => controller.abort());
        queueAbortControllersRef.current.clear();
        queueJobsRef.current.clear();
        uploadAttemptsRef.current.forEach(attempt => {
            if (attempt.sessionId && !attempt.terminal) {
                void fetch(`/api/upload/sessions/${encodeURIComponent(attempt.sessionId)}/cancel`, { method: 'POST', headers: attempt.headers, keepalive: true }).catch(() => {});
            } else if (attempt.batchId && !attempt.terminal) {
                void fetch(`/api/progress/batch/${encodeURIComponent(attempt.batchId)}/cancel`, { method: 'POST', headers: attempt.headers, keepalive: true }).catch(() => {});
            }
            attempt.control.abort();
        });
        uploadAttemptsRef.current.clear();
    }, []);
    React.useEffect(() => { localStorage.setItem('file-view-mode', viewMode); }, [viewMode]);
    React.useEffect(() => { localStorage.setItem('archive-format', archiveFormat); }, [archiveFormat]);
    React.useEffect(() => { localStorage.setItem('interface-style', interfaceStyle); }, [interfaceStyle]);

    const activeLocation = locations.find((location) => location.id === locationId);
    const hasCapability = (capability) => activeLocation?.capabilities?.includes(capability) === true;
    const selectLocation = (nextLocationId, path = '') => {
        requestGate.current.invalidate();
        navigationPathRef.current = path;
        setPage(null); setModal(null); setFiles([]); setTransferStatus('');
        if (nextLocationId === locationId) {
            setCurrentPath('');
            setDisplayPath('/');
            setSelected([]);
            setSearch('');
            setSearching(false);
            setPathBeforeSearch('');
            setContext(null);
            loadFiles(path, nextLocationId);
            return;
        }
        setLocationId(nextLocationId);
        setCurrentPath('');
        setDisplayPath('/');
        setSelected([]);
        setSearch('');
        setSearching(false);
        setPathBeforeSearch('');
        setContext(null);
        setDragItems([]);
        setDropTarget(null);
        setFileDropTarget(null);
        setLocationTrees((current) => ({ ...current, [nextLocationId]: { path: '', name: '/', expanded: true, loaded: false, children: [] } }));
    };

    const showSuccess = (message) => {
        window.clearTimeout(notificationTimer.current);
        setTransferStatus(message);
        notificationTimer.current = window.setTimeout(() => setTransferStatus(''), 3500);
    };

    const analyzeSelectedFile = async () => {
        const item = selectedItems.length === 1 ? selectedItems[0] : null;
        if (!aiAvailable || !item || item.isDirectory || !hasCapability('read')) return;
        aiAbortRef.current?.abort();
        const previousJob = aiJobRef.current;
        if (previousJob?.jobId) {
            fetch(`/api/ai/analyze/${encodeURIComponent(previousJob.jobId)}/cancel`, { method: 'POST', headers: authHeaders }).catch(() => {});
        }
        if (previousJob?.timeout) window.clearTimeout(previousJob.timeout);
        const controller = new AbortController();
        aiAbortRef.current = controller;
        const startedAt = Date.now();
        const activeJob = { controller, jobId: null, timeout: null };
        aiJobRef.current = activeJob;
        setModal('ai');
        setAiAnalysis({ status: 'queued', phase: 'Submitting to the analysis queue...', startedAt, source: item.name, result: '', error: '' });
        try {
            const response = await fetch('/api/ai/analyze', {
                method: 'POST',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ locationId, path: pathForItem(item) }),
                signal: controller.signal
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || 'AI analysis failed.');
            activeJob.jobId = data.jobId;
            activeJob.timeout = window.setTimeout(() => {
                controller.abort();
                fetch(`/api/ai/analyze/${encodeURIComponent(activeJob.jobId)}/cancel`, { method: 'POST', headers: authHeaders }).catch(() => {});
            }, 4 * 60 * 60 * 1000);
            const poll = async () => {
                if (controller.signal.aborted || aiJobRef.current !== activeJob) return;
                const statusResponse = await fetch(`/api/ai/analyze/${encodeURIComponent(activeJob.jobId)}`, { headers: authHeaders, signal: controller.signal });
                const statusData = await statusResponse.json().catch(() => ({}));
                if (!statusResponse.ok) throw new Error(statusData.error || 'Unable to read AI analysis status.');
                if (aiJobRef.current !== activeJob) return;
                if (statusData.status === 'complete') {
                    window.clearTimeout(activeJob.timeout);
                    aiJobRef.current = null;
                    setAiAnalysis({ status: 'complete', phase: 'Analysis complete', startedAt, source: item.name, result: statusData.result?.result || '', metadata: statusData.result || {}, error: '' });
                    return;
                }
                if (statusData.status === 'failed') throw new Error(statusData.error?.message || 'AI analysis failed.');
                if (statusData.status === 'cancelled') throw Object.assign(new Error('AI analysis was cancelled.'), { name: 'AbortError' });
                const phase = statusData.status === 'queued'
                    ? `Waiting in queue${statusData.position ? ` · position ${statusData.position}` : ''}`
                    : statusData.status === 'cancelling' ? 'Cancelling analysis...'
                        : statusData.progress?.phase === 'scan' ? 'Extracting archive...'
                            : statusData.progress?.phase === 'aggregate' ? 'Building bounded summaries...'
                                : statusData.progress?.phase === 'summary' ? 'Writing final report...' : 'Analyzing file...';
                setAiAnalysis(current => ({ ...(current || {}), status: statusData.status, phase, progress: statusData.progress }));
                window.setTimeout(() => void poll().catch(handlePollError), 1000);
            };
            const handlePollError = (pollError) => {
                if (aiJobRef.current !== activeJob) return;
                window.clearTimeout(activeJob.timeout);
                const message = pollError.name === 'AbortError' ? 'AI analysis was cancelled or timed out.' : pollError.message;
                setAiAnalysis(current => ({ ...(current || {}), status: 'error', phase: 'Analysis failed', error: message }));
            };
            await poll();
        } catch (requestError) {
            const message = requestError.name === 'AbortError' ? 'AI analysis was cancelled or timed out.' : requestError.message;
            if (aiJobRef.current === activeJob) setAiAnalysis(current => ({ ...(current || {}), status: 'error', phase: 'Analysis failed', error: message }));
        } finally {
            if (aiAbortRef.current === controller) aiAbortRef.current = null;
        }
    };

    const cancelAiAnalysis = () => {
        const activeJob = aiJobRef.current;
        activeJob?.controller.abort();
        if (activeJob?.jobId) fetch(`/api/ai/analyze/${encodeURIComponent(activeJob.jobId)}/cancel`, { method: 'POST', headers: authHeaders }).catch(() => {});
        if (activeJob?.timeout) window.clearTimeout(activeJob.timeout);
        aiAbortRef.current = null;
        aiJobRef.current = null;
        setAiAnalysis(current => current ? { ...current, status: 'error', phase: 'Cancelled', error: 'AI analysis was cancelled.' } : current);
    };

    const loadShareLinks = async () => {
        const current = requestGate.current.capture();
        setShareLinksLoading(true);
        setError('');
        try {
            const response = await fetch('/api/files/shares', { headers: headersForLocation('') });
            const data = await response.json().catch(() => ({}));
            if (!current()) return;
            if (!response.ok) throw new Error(data.message || 'Unable to load share links.');
            const statusRank = (link) => link.isExpired ? 2 : link.isActive ? 0 : 1;
            setShareLinks([...(data.data || [])].sort((left, right) => statusRank(left) - statusRank(right)));
        } catch (requestError) {
            if (current()) setError(requestError.message);
        } finally {
            if (current()) setShareLinksLoading(false);
        }
    };

    const openShareManager = () => {
        setModal('shareLinks');
        void loadShareLinks();
    };

    const openShareLinks = () => {
        if (!hasCapability('share')) return;
        openShareManager();
    };

    const revokeShareLink = async (shareToken) => {
        if (!window.confirm('Revoke this share link? Existing downloads will stop working.')) return;
        const current = requestGate.current.capture();
        try {
            const response = await fetch(`/api/files/share/${encodeURIComponent(shareToken)}`, {
                method: 'DELETE',
                headers: headersForLocation('')
            });
            const data = await response.json().catch(() => ({}));
            if (!current()) return;
            if (!response.ok) throw new Error(data.message || 'Unable to revoke share link.');
            showSuccess('Share link revoked.');
            await loadShareLinks();
        } catch (requestError) {
            if (current()) setError(requestError.message);
        }
    };

    const deleteExpiredShareLink = async (shareToken) => {
        const current = requestGate.current.capture();
        try {
            const response = await fetch(`/api/files/share/${encodeURIComponent(shareToken)}/history`, {
                method: 'DELETE',
                headers: headersForLocation('')
            });
            const data = await response.json().catch(() => ({}));
            if (!current()) return;
            if (!response.ok) throw new Error(data.message || 'Unable to remove expired share link.');
            showSuccess('Expired share link removed from history.');
            await loadShareLinks();
        } catch (requestError) {
            if (current()) setError(requestError.message);
        }
    };

    const deleteRevokedShareLink = async (shareToken) => {
        const current = requestGate.current.capture();
        try {
            const response = await fetch(`/api/files/share/${encodeURIComponent(shareToken)}/history/revoked`, {
                method: 'DELETE',
                headers: headersForLocation('')
            });
            const data = await response.json().catch(() => ({}));
            if (!current()) return;
            if (!response.ok) throw new Error(data.message || 'Unable to remove revoked share link.');
            showSuccess('Revoked share link removed from history.');
            await loadShareLinks();
        } catch (requestError) {
            if (current()) setError(requestError.message);
        }
    };

    const canCopyDirectShare = (link) => link.hasPassword === false && link.supportsDirectDownload === true && link.directDownloadMethod === 'GET';
    const shareLinkUrl = (link, kind) => {
        if (kind === 'direct' && (!canCopyDirectShare(link) || !link.directDownloadUrl)) return '';
        return `${window.location.origin}${kind === 'direct' ? link.directDownloadUrl : link.shareUrl}`;
    };
    const copyShareLink = async (link, kind) => {
        const url = shareLinkUrl(link, kind);
        if (!url) return;
        await navigator.clipboard.writeText(url);
        showSuccess(`${kind === 'direct' ? 'Direct' : 'Secure'} link copied.`);
    };
    const shareLinkStatus = (link) => link.isExpired ? 'Expired' : link.isExhausted ? 'Exhausted' : link.isActive ? 'Active' : 'Revoked';
    const shareLinkGroups = [
        { key: 'active', label: 'Active', links: shareLinks.filter((link) => shareLinkStatus(link) === 'Active') },
        { key: 'revoked', label: 'Revoked', links: shareLinks.filter((link) => shareLinkStatus(link) === 'Revoked') },
        { key: 'expired', label: 'Expired', links: shareLinks.filter((link) => shareLinkStatus(link) === 'Expired') },
        { key: 'exhausted', label: 'Exhausted', links: shareLinks.filter((link) => shareLinkStatus(link) === 'Exhausted') }
    ].filter((group) => group.links.length > 0);

    const searchFiles = async () => {
        if (!hasCapability('list')) {
            setError('List permission is required to search files.');
            return;
        }
        const query = search.trim();
        if (!query) return loadFiles(searching ? pathBeforeSearch : currentPath);
        const request = requestGate.current.begin();
        setPage(null);
        setLoading(true); setError(''); setContext(null); setModal(null); setSelected([]); setFiles([]);
        selectionAnchor.current = null;
        try {
            if (!searching) setPathBeforeSearch(currentPath);
            const response = await fetch(`/api/files/search?query=${encodeURIComponent(query)}`, { headers: authHeaders, signal: request.signal });
            const data = await response.json();
            if (!request.current()) return;
            if (!response.ok || data.indexing) throw new Error(data.message || 'Search is not available yet.');
            const results = (data.files || []).filter((file) => file && typeof file.name === 'string' && file.name.trim() && typeof file.path === 'string' && file.path.trim());
            setFiles(results); setDisplayPath(`Search results for "${query}"`); setSearching(true); setSelected([]);
        } catch (requestError) { if (request.current()) { setError(requestError.message); setFiles([]); } }
        finally { if (request.current()) setLoading(false); }
    };

    const openFolder = (file) => { if (file.isDirectory) loadFiles(file.path); };
    const goUp = () => { if (searching) return loadFiles(pathBeforeSearch); if (currentPath) loadFiles(currentPath.split('/').slice(0, -1).join('/')); };
    const clearSearch = () => {
        setSearch('');
        loadFiles(searching ? pathBeforeSearch : currentPath);
    };
    const choose = (file, event) => {
        const key = itemKey(file);
        const index = sortedIndices.get(key) ?? -1;
        const anchorIndex = selectionAnchor.current === null
            ? -1
            : sortedIndices.get(selectionAnchor.current) ?? -1;
        if (event.shiftKey && anchorIndex >= 0 && index >= 0) {
            const start = Math.min(anchorIndex, index);
            const end = Math.max(anchorIndex, index);
            setSelected(sortedFiles.slice(start, end + 1).map(itemKey));
            return;
        }
        if (event.ctrlKey || event.metaKey) {
            selectionAnchor.current = key;
            setSelected((items) => items.includes(key) ? items.filter((item) => item !== key) : [...items, key]);
            return;
        }
        selectionAnchor.current = key;
        setSelected([key]);
    };
    const selectAll = () => page ? loadMore(true) : setSelected(selected.length === files.length ? [] : files.map(itemKey));

    const downloadBlob = (blob, name) => {
        const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
        anchor.href = url; anchor.download = name; document.body.appendChild(anchor); anchor.click(); anchor.remove();
        // The browser needs time to claim the object URL after the synthetic click.
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    };
    const updateQueueItem = (id, patch) => {
        if (!sessionRef.current.active) return;
        const next = queueItemsRef.current.map((item) => {
            if (item.id !== id) return item;
            if (item.status === 'cancelled' && patch.status && patch.status !== 'cancelled') return item;
            return { ...item, ...patch };
        });
        queueItemsRef.current = next;
        queueStoreRef.current.replace(next);
        setQueueItems(next);
    };
    const pruneQueueItems = () => {
        const now = Date.now();
        const policies = {
            completed: { max: 20, ttl: 24 * 60 * 60 * 1000 },
            cancelled: { max: 10, ttl: 24 * 60 * 60 * 1000 },
            failed: { max: 20, ttl: 7 * 24 * 60 * 60 * 1000 }
        };
        const next = [];
        Object.keys(policies).forEach((status) => {
            const policy = policies[status];
            queueItemsRef.current.filter((item) => item.status === status)
                .sort((left, right) => (right.finishedAt || 0) - (left.finishedAt || 0))
                .filter((item, index) => index < policy.max && (!item.finishedAt || now - item.finishedAt < policy.ttl))
                .forEach((item) => next.push(item));
        });
        queueItemsRef.current.filter((item) => !policies[item.status]).forEach((item) => next.push(item));
        queueItemsRef.current = next;
        setQueueItems(next);
    };
    const finishQueueItem = (id, status, detail) => {
        if (queueItemsRef.current.find((item) => item.id === id)?.status === 'cancelled') return;
        updateQueueItem(id, { status, detail, finishedAt: Date.now(), currentFile: null });
        if (!['failed', 'needs_user_action'].includes(status)) queueJobsRef.current.delete(id);
        const attempt = uploadAttemptsRef.current.get(id);
        if (attempt?.terminal) {
            attempt.control.abort();
            uploadAttemptsRef.current.delete(id);
            queueJobsRef.current.delete(id);
        }
        window.setTimeout(pruneQueueItems, 0);
    };
    const runNextQueueItem = async () => {
        if (!sessionRef.current.active) return;
        if (queueRunningRef.current) return;
        const item = queueItemsRef.current.find((candidate) => candidate.status === 'queued');
        if (!item) return;
        const job = queueJobsRef.current.get(item.id);
        if (!job) {
            finishQueueItem(item.id, 'failed', 'Queue executor is unavailable.');
            return;
        }
        queueRunningRef.current = true;
        const controller = new AbortController();
        queueAbortControllersRef.current.set(item.id, controller);
        updateQueueItem(item.id, { status: 'running', detail: 'Preparing transfer...' });
        setDownloading(true);
        let retryScheduled = false;
        try {
            const result = await job(item.id, controller.signal);
            finishQueueItem(item.id, result?.status || 'completed', result?.detail || result || 'Transfer completed.');
        } catch (requestError) {
            if (!sessionRef.current.active) return;
            if (controller.signal.aborted && item.kind !== 'upload') {
                finishQueueItem(item.id, 'cancelled', 'Cancelled by user.');
                return;
            }
            const category = classifyTransferError(requestError);
            const retryCount = item.retryCount || 0;
            const retryable = item.kind !== 'upload' && ['network', 'timeout', 'server_error'].includes(category) && retryCount < 3;
            if (retryable) {
                retryScheduled = true;
                updateQueueItem(item.id, { status: 'retrying', retryCount: retryCount + 1, detail: `[${category}] Retry ${retryCount + 1}/3 scheduled`, errorCategory: category });
                const timer = window.setTimeout(() => {
                    queueRetryTimersRef.current.delete(item.id);
                    if (queueItemsRef.current.find((candidate) => candidate.id === item.id)?.status !== 'retrying') return;
                    updateQueueItem(item.id, { status: 'queued', detail: 'Retry starting' });
                    void runNextQueueItem();
                }, Math.min(30_000, 1000 * (2 ** retryCount)));
                queueRetryTimersRef.current.set(item.id, timer);
            } else {
                updateQueueItem(item.id, { errorCategory: category });
                const needsUserAction = item.kind === 'upload' || ['authentication', 'permission', 'conflict', 'source_missing', 'source_changed', 'destination_unavailable', 'validation', 'unknown'].includes(category);
                finishQueueItem(item.id, needsUserAction ? 'needs_user_action' : 'failed', `[${category}] ${requestError.message || 'Transfer failed.'}`);
            }
        } finally {
            queueRunningRef.current = false;
            queueAbortControllersRef.current.delete(item.id);
            setDownloading(false);
            if (!retryScheduled) void runNextQueueItem();
        }
    };
    const enqueueTransfer = (item, job) => {
        queueJobsRef.current.set(item.id, job);
        const next = [...queueItemsRef.current, item];
        queueItemsRef.current = next;
        setQueueItems(next);
        setQueueOpen(true);
        void runNextQueueItem();
    };
    // Copy/move run in the Pane workspace over a server-sent progress stream. They have no
    // queue job (the executor never picks them up) and cannot be cancelled; the Pane reports
    // their lifecycle here so they appear in the shared Transfer Queue with real counts.
    const trackExternalTransfer = (item) => {
        if (!sessionRef.current.active) return null;
        const id = item.id || `queue-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const totalItems = Number(item.totalItems) || 0;
        const entry = {
            id, label: item.label, status: 'running', detail: item.detail || 'Preparing transfer...', kind: item.kind,
            external: true, locationId: item.locationId, locationName: item.locationName, destinationPath: item.destinationPath,
            targetLocationId: item.targetLocationId, targetLocationName: item.targetLocationName, targetPath: item.targetPath,
            finishedAt: null, currentFile: null,
            progress: { completedBytes: 0, totalBytes: null, percentage: totalItems ? 0 : null, bytesPerSecond: null, etaSeconds: null, completedItems: 0, totalItems, updatedAt: Date.now() }
        };
        const next = [...queueItemsRef.current, entry];
        queueItemsRef.current = next;
        queueStoreRef.current.replace(next);
        setQueueItems(next);
        setQueueOpen(true);
        return id;
    };
    const updateExternalTransfer = (id, patch) => {
        const current = queueItemsRef.current.find((candidate) => candidate.id === id);
        if (!current || !current.external) return;
        const completedItems = Number.isFinite(patch.completedItems) ? patch.completedItems : current.progress?.completedItems || 0;
        const totalItems = Number.isFinite(patch.totalItems) ? patch.totalItems : current.progress?.totalItems || 0;
        const resolvedItems = Number.isFinite(patch.resolvedItems) ? patch.resolvedItems : completedItems;
        updateQueueItem(id, {
            ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
            ...(patch.currentFile !== undefined ? { currentFile: patch.currentFile } : {}),
            progress: { ...(current.progress || {}), completedItems, totalItems, percentage: totalItems ? Math.min(100, resolvedItems / totalItems * 100) : null, updatedAt: Date.now() }
        });
    };
    const finishExternalTransfer = (id, status, detail, counts = {}) => {
        const current = queueItemsRef.current.find((candidate) => candidate.id === id);
        if (!current || !current.external) return;
        const totalItems = Number.isFinite(counts.totalItems) ? counts.totalItems : current.progress?.totalItems || 0;
        const completedItems = status === 'completed' ? totalItems : (Number.isFinite(counts.completedItems) ? counts.completedItems : current.progress?.completedItems || 0);
        const resolvedItems = status === 'completed' ? totalItems : (Number.isFinite(counts.resolvedItems) ? counts.resolvedItems : completedItems);
        updateQueueItem(id, { progress: { ...(current.progress || {}), completedItems, totalItems, percentage: totalItems ? Math.min(100, resolvedItems / totalItems * 100) : null, updatedAt: Date.now() } });
        finishQueueItem(id, status, detail);
    };
    const streamResponse = async (id, response, totalBytes = null) => {
        if (!response.body) return response.blob();
        const reader = response.body.getReader();
        const chunks = [];
        let completedBytes = 0;
        const samples = [];
        // A queue-mode download is one record for many files: report overall bytes and file counts,
        // not just the bytes of the file currently streaming.
        const progressFor = (fileBytes, rate, eta, now, finished = false) => {
            const entry = queueItemsRef.current.find((candidate) => candidate.id === id);
            if (entry?.kind === 'download-set') {
                const setTotal = entry.setTotalBytes ?? null;
                const overall = (entry.baseBytes || 0) + fileBytes;
                return { completedBytes: overall, totalBytes: setTotal, percentage: setTotal ? Math.min(100, overall / setTotal * 100) : null, bytesPerSecond: rate, etaSeconds: eta, completedItems: entry.progress?.completedItems || 0, totalItems: entry.progress?.totalItems || 0, updatedAt: now };
            }
            // Once the stream has ended the transferred size is the real size, whatever was declared.
            const knownTotal = finished ? fileBytes : totalBytes;
            const percentage = knownTotal ? Math.min(100, fileBytes / knownTotal * 100) : null;
            return { completedBytes: fileBytes, totalBytes: knownTotal, percentage, bytesPerSecond: rate, etaSeconds: eta, completedItems: 0, totalItems: 1, updatedAt: now };
        };
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            completedBytes += value.byteLength;
            const now = Date.now();
            samples.push({ bytes: completedBytes, at: now });
            while (samples.length > 1 && now - samples[0].at > 3000) samples.shift();
            const oldest = samples[0];
            const elapsed = oldest ? now - oldest.at : 0;
            if (elapsed >= 300) {
                const bytesPerSecond = oldest ? (completedBytes - oldest.bytes) / (elapsed / 1000) : 0;
                const percentage = totalBytes ? Math.min(100, completedBytes / totalBytes * 100) : null;
                const eta = totalBytes && bytesPerSecond > 0 ? (totalBytes - completedBytes) / bytesPerSecond : null;
                updateQueueItem(id, {
                    detail: `Downloading ${formatSize(completedBytes)}${totalBytes ? ` / ${formatSize(totalBytes)}` : ''}${percentage === null ? '' : ` (${Math.round(percentage)}%)`} · ${formatRate(bytesPerSecond)}${eta === null ? '' : ` · ETA ${Math.ceil(eta)}s`}`,
                    progress: progressFor(completedBytes, bytesPerSecond, eta, now)
                });
            }
        }
        const percentage = totalBytes ? Math.min(100, completedBytes / totalBytes * 100) : null;
        updateQueueItem(id, {
            detail: `Transferred ${formatSize(completedBytes)}${totalBytes ? ` / ${formatSize(totalBytes)}` : ''}${percentage === null ? '' : ` (${Math.round(percentage)}%)`}`,
            progress: progressFor(completedBytes, null, null, Date.now(), true)
        });
        return new Blob(chunks);
    };
    // `context` lets another view (the Pane workspace) download from its own Location/path.
    // Without it the Classical browser's current Location and directory are used.
    const downloadContext = (context = {}) => {
        const targetLocationId = context.locationId ?? locationId;
        return {
            locationId: targetLocationId,
            path: context.path ?? currentPath,
            locationName: context.locationName || locations.find(location => location.id === targetLocationId)?.displayName || targetLocationId,
            headers: headersForLocation(targetLocationId)
        };
    };
    const download = (items = selectedItems, requestedArchiveFormat = archiveFormat, context = {}) => {
        if (!items.length) return;
        const { locationId: sourceLocationId, path: sourcePath, locationName: sourceLocationName, headers: sourceHeaders } = downloadContext(context);
        const isArchive = items.length > 1 || items[0].isDirectory;
        const id = `queue-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const label = isArchive ? `${items.length} selected items` : items[0].name;
        const totalBytes = !isArchive ? Number(items[0].size) || null : null;
        enqueueTransfer({ id, label, status: 'queued', detail: 'Waiting to start', kind: 'download', locationId: sourceLocationId, locationName: sourceLocationName, destinationPath: sourcePath, finishedAt: null, progress: { completedBytes: 0, totalBytes, percentage: totalBytes ? 0 : null, bytesPerSecond: null, etaSeconds: null, completedItems: 0, totalItems: 1, updatedAt: Date.now() } }, async (queueId, signal) => {
            const response = isArchive
                ? await fetch('/api/archive', { method: 'POST', headers: { ...sourceHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: items.map(({ name, isDirectory, path }) => ({ name, isDirectory, path })), currentPath: sourcePath, format: requestedArchiveFormat }), signal })
                : await fetch(`/api/files/download/${encodeURIComponent(items[0].path)}`, { headers: sourceHeaders, signal });
            if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || (isArchive ? 'Archive download failed.' : 'Download failed.'));
            const disposition = response.headers.get('Content-Disposition') || '';
            const match = disposition.match(/filename\*?=(?:UTF-8''|\")?([^\";]+)/i);
            const blob = await streamResponse(queueId, response, Number(response.headers.get('Content-Length')) || totalBytes);
            downloadBlob(blob, isArchive ? (match ? decodeURIComponent(match[1]) : `archive.${requestedArchiveFormat}`) : items[0].name);
            return `Downloaded ${label}.`;
        });
    };

    // "Queue" download mode: fetch every individual file under the selection
    // (via /api/files/flatten) and track each one in the Transfer Queue,
    // instead of always bundling the selection into a single archive first.
    // The browser owns the destination so this flow does not request local
    // folder permissions or depend on the File System Access API.
    const enqueueQueueDownload = async (items, context = {}) => {
        const { locationId: sourceLocationId, path: sourcePath, locationName: sourceLocationName, headers: sourceHeaders } = downloadContext(context);
        const id = `queue-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const label = items.length === 1 ? items[0].name : `${items.length} selected items`;
        setModal(null);
        enqueueTransfer({ id, label, status: 'queued', detail: 'Waiting to prepare file list...', kind: 'download-set', locationId: sourceLocationId, locationName: sourceLocationName, destinationPath: sourcePath, finishedAt: null }, async (queueId, signal) => {
            updateQueueItem(queueId, { detail: 'Preparing file list...' });
            const flattenResponse = await fetch('/api/files/flatten', {
                method: 'POST',
                headers: { ...sourceHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: items.map(({ name, isDirectory, path }) => ({ name, isDirectory, path })), currentPath: sourcePath })
            });
            const flattenData = await flattenResponse.json().catch(() => ({}));
            if (!flattenResponse.ok) throw new Error(flattenData.error || 'Unable to list files for the queue.');
            const targetFiles = flattenData.files || [];
            if (!targetFiles.length) throw new Error('The selection has no files to download.');
            const totalBytes = targetFiles.reduce((sum, file) => sum + (Number(file.size) || 0), 0) || null;

            updateQueueItem(id, { setTotalBytes: totalBytes, baseBytes: 0, progress: { completedBytes: 0, totalBytes, percentage: totalBytes ? 0 : null, bytesPerSecond: null, etaSeconds: null, completedItems: 0, totalItems: targetFiles.length, updatedAt: Date.now() } });
            let completed = 0;
            for (const file of targetFiles) {
                updateQueueItem(id, { detail: `Downloading ${completed}/${targetFiles.length} files...` });
                const response = await fetch(`/api/files/download/${encodeURIComponent(file.remotePath)}`, { headers: sourceHeaders, signal });
                if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Failed to download ${file.relativePath}.`);
                const blob = await streamResponse(queueId, response, Number(response.headers.get('Content-Length')) || file.size || null);
                // Let the browser apply its own download-directory and
                // permission policy for every queued file.
                downloadBlob(blob, file.relativePath.replace(/\//g, '_'));
                await new Promise((resolve) => window.setTimeout(resolve, 150));
                completed += 1;
                const completedBytes = targetFiles.slice(0, completed).reduce((sum, current) => sum + (Number(current.size) || 0), 0);
                const percentage = totalBytes ? completedBytes / totalBytes * 100 : null;
                updateQueueItem(id, { baseBytes: completedBytes, detail: `Downloading ${completed}/${targetFiles.length} files${percentage === null ? '' : ` (${Math.round(percentage)}%)`}`, progress: { completedBytes, totalBytes, percentage, bytesPerSecond: null, etaSeconds: null, completedItems: completed, totalItems: targetFiles.length, updatedAt: Date.now() } });
            }
            return `Downloaded ${completed} file(s) using the browser's download settings.`;
        });
    };
    const cancelQueueItem = (id) => {
        const item = queueItemsRef.current.find((candidate) => candidate.id === id);
        if (!item || item.external || !['queued', 'running', 'retrying'].includes(item.status)) return;
        const controller = queueAbortControllersRef.current.get(id);
        controller?.abort();
        if (item.kind === 'upload' && controller) {
            const attempt = uploadAttemptsRef.current.get(id);
            if (attempt) attempt.cancelRequested = true;
            updateQueueItem(id, { detail: 'Cancellation requested; waiting for server settlement.' });
            void attempt?.cancel?.().catch(() => undefined);
            return;
        }
        const retryTimer = queueRetryTimersRef.current.get(id);
        if (retryTimer) window.clearTimeout(retryTimer);
        queueRetryTimersRef.current.delete(id);
        queueJobsRef.current.delete(id);
        uploadAttemptsRef.current.get(id)?.control.abort();
        uploadAttemptsRef.current.delete(id);
        updateQueueItem(id, { status: 'cancelled', detail: 'Cancelled by user.', finishedAt: Date.now() });
        window.setTimeout(pruneQueueItems, 0);
    };
    const retryQueueItem = (id) => {
        const item = queueItemsRef.current.find((candidate) => candidate.id === id);
        if (!item || !['failed', 'needs_user_action'].includes(item.status) || !queueJobsRef.current.has(id)) return;
        updateQueueItem(id, { status: 'queued', detail: 'Retry queued', finishedAt: null });
        void runNextQueueItem();
    };
    const discardQueueItem = async (id) => {
        const item = queueItemsRef.current.find((candidate) => candidate.id === id);
        if (item && ['queued', 'running', 'retrying'].includes(item.status)) {
            if (!item.external) cancelQueueItem(id);
            return false;
        }
        if (!item) return true;
        const attempt = uploadAttemptsRef.current.get(id);
        if (item.serverSessionId) {
            updateQueueItem(id, { detail: 'Discarding the unfinished server upload session...' });
            try {
                const response = await fetch(`/api/upload/sessions/${encodeURIComponent(item.serverSessionId)}`, {
                    method: 'DELETE',
                    headers: attempt?.headers || headersForLocation(item.locationId),
                });
                const data = await response.json().catch(() => ({}));
                if (!response.ok && response.status !== 404 && response.status !== 410) {
                    throw new Error(data.error?.message || data.error || `Could not discard upload session (${response.status}).`);
                }
            } catch (error) {
                updateQueueItem(id, { detail: `Could not discard upload session: ${error.message || error}` });
                return false;
            }
        }
        attempt?.control.abort();
        uploadAttemptsRef.current.delete(id);
        queueJobsRef.current.delete(id);
        const retryTimer = queueRetryTimersRef.current.get(id);
        if (retryTimer) window.clearTimeout(retryTimer);
        queueRetryTimersRef.current.delete(id);
        const next = queueItemsRef.current.filter((candidate) => candidate.id !== id);
        queueItemsRef.current = next;
        setQueueItems(next);
        return true;
    };
    const clearQueueHistory = async () => {
        const removable = queueItemsRef.current.filter((item) => ['completed', 'failed', 'cancelled', 'needs_user_action'].includes(item.status));
        await Promise.all(removable.map((item) => discardQueueItem(item.id)));
    };
    const clearQueueStatus = async (status) => {
        const removable = queueItemsRef.current.filter((item) => item.status === status);
        await Promise.all(removable.map((item) => discardQueueItem(item.id)));
    };
    // "Clear list" only removes finished records (completed and cancelled). Running, failed and
    // needs-action items are kept because they may hold a resumable server session.
    const clearFinishedQueueItems = async () => {
        const removable = queueItemsRef.current.filter((item) => ['completed', 'cancelled'].includes(item.status));
        await Promise.all(removable.map((item) => discardQueueItem(item.id)));
    };
    const startDownload = () => {
        if (!selectedItems.length) return;
        const isArchive = selectedItems.length > 1 || selectedItems[0].isDirectory;
        if (!isArchive) return download(selectedItems);
        setDownloadModeDraft(archiveFormat);
        setModal('downloadMode');
    };


    const isValidMoveTarget = (items, destination, destinationLocationId = locationId) => {
        const target = normalisePath(destination);
        if (destinationLocationId !== locationId) return items.length > 0;
        return items.length > 0 && items.every((item) => {
            const source = pathForItem(item);
            const sourceFolder = source.split('/').slice(0, -1).join('/');
            return target !== sourceFolder && (!item.isDirectory || (target !== source && !target.startsWith(`${source}/`)));
        });
    };

    const moveItems = async (items, destination, destinationLocationId = locationId) => {
        if (moving) return;
        const viewCurrent = requestGate.current.capture();
        const sourceRevision = locationRevision;
        const targetRevision = locations.find(location => location.id === destinationLocationId)?.revision;
        const current = () => viewCurrent() && isCurrentLocation(locationId, sourceRevision) && isCurrentLocation(destinationLocationId, targetRevision);
        const targets = items.map(item => ({ name: item.name, isDirectory: item.isDirectory, path: pathForItem(item), sourceLocationId: locationId }));
        const targetPath = normalisePath(destination);
        if (!isValidMoveTarget(items, targetPath, destinationLocationId)) {
            setError('Choose a folder other than the current folder or a folder inside a selected folder.');
            return;
        }
        setMoving(true); setError(''); setTransferStatus(`Moving ${items.length} item${items.length === 1 ? '' : 's'} to ${destinationLocationId}:${targetPath ? `/${targetPath}` : '/'}...`);
        try {
            const response = await fetch('/api/files/paste', { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: targets, operation: 'cut', sourceLocationId: locationId, sourceLocationRevision: sourceRevision, targetLocationId: destinationLocationId, targetLocationRevision: targetRevision, targetPath }) });
            const data = await response.json();
            if (!current()) return;
            const outcomes = new Map();
            for (const result of Array.isArray(data.results) ? data.results : []) {
                if (result?.sourceLocationId !== locationId || typeof result.path !== 'string') continue;
                const path = normalisePath(result.path);
                outcomes.set(path, outcomes.has(path) ? null : result);
            }
            const moved = new Set();
            let failed = 0;
            let copied = 0;
            for (const item of targets) {
                const result = outcomes.get(item.path);
                if (result?.success === true) moved.add(item.path);
                else if (result?.success === false) {
                    failed++;
                    if (result.copied === true) copied++;
                }
            }
            const unconfirmed = targets.length - moved.size - failed;
            setModal(null); setDragItems([]); setDropTarget(null);
            if (moved.size) {
                const movedKeys = new Set(items.filter(item => moved.has(pathForItem(item))).map(itemKey));
                setFiles(previous => previous.filter(item => !movedKeys.has(itemKey(item))));
                setSelected(previous => previous.filter(key => !movedKeys.has(key)));
                if (movedKeys.has(selectionAnchor.current)) selectionAnchor.current = null;
            }
            showSuccess(`Moved ${moved.size} of ${targets.length} items. ${failed} failed. ${unconfirmed} unconfirmed.`);
            if (failed || unconfirmed) setError(`${copied ? `${copied} copied but not moved; source cleanup failed. ` : ''}${unconfirmed ? 'Some move outcomes are unconfirmed. ' : ''}Check both Locations before retrying.`);
            if (moved.size || copied) {
                loadTreeChildren(locationId, '', true);
                if (destinationLocationId !== locationId) loadTreeChildren(destinationLocationId, '', true);
            }
        } catch (requestError) { if (current()) { setModal(null); setTransferStatus(''); setError(`Move outcome is unconfirmed: ${requestError.message} Check both Locations before retrying.`); } }
        finally { setMoving(false); }
    };

    const beginDrag = (event, file) => {
        const items = selectedSet.has(itemKey(file)) ? selectedItems : [file];
        if (!selectedSet.has(itemKey(file))) setSelected([itemKey(file)]);
        setDragItems(items); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', items.map((item) => item.name).join(', '));
    };
    const endDrag = () => { window.clearTimeout(dragExpandTimer.current); setDragItems([]); setDropTarget(null); setFileDropTarget(null); };
    const scheduleTreeExpand = (requestedLocationId, node) => {
        if (node.expanded) return;
        window.clearTimeout(dragExpandTimer.current);
        dragExpandTimer.current = window.setTimeout(() => toggleFolder(requestedLocationId, node), 650);
    };

    const remove = async () => {
        if (!selectedItems.length || !window.confirm(`Delete ${selectedItems.length} selected item${selectedItems.length === 1 ? '' : 's'}?`)) return;
        const current = requestGate.current.capture();
        const groups = deleteGroups(selectedItems, currentPath);
        const session = sessionRef.current;
        let deleted = 0;
        const failures = [];
        for (const group of groups) {
            if (!session.active) break;
            try {
                const response = await fetch('/api/files/delete', { method: 'DELETE', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(group) });
                const data = await response.json();
                const results = data.deletedItems || data.results;
                const count = Array.isArray(results) ? results.filter(result => typeof result === 'string' || result.success === true).length : Number.isFinite(data.deletedCount) ? data.deletedCount : response.ok && data.success === true ? group.items.length : 0;
                deleted += count;
                if (!response.ok || count < group.items.length) failures.push(`${data.error || data.message || `Some items in /${group.currentPath} were not deleted.`}${!Array.isArray(results) && !Number.isFinite(data.deletedCount) ? ' Remaining deletion outcomes are unconfirmed.' : ''}`);
            } catch (requestError) { failures.push(`${requestError.message} Deletion outcome is unconfirmed.`); }
        }
        if (!current()) return;
        const refresh = loadFiles(currentPath, locationId);
        const refreshCurrent = requestGate.current.capture();
        await refresh;
        if (!refreshCurrent()) return;
        loadTreeChildren(locationId, '', true);
        showSuccess(`Deleted ${deleted} of ${selectedItems.length} selected items.`);
        if (failures.length) setError(failures.join(' '));
    };
    const saveFolder = async (event) => {
        event.preventDefault(); const name = event.target.folderName.value.trim(); if (!name) return;
        const current = requestGate.current.capture();
        try {
            const response = await fetch('/api/folders', { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ folderName: name, currentPath }) });
            if (!current()) return;
            if (!response.ok) { const data = await response.json(); throw new Error(data.error || 'Could not create folder.'); } setModal(null); showSuccess('Folder created.'); loadFiles(currentPath); loadTreeChildren(locationId, '', true);
        } catch (requestError) { if (current()) setError(requestError.message); }
    };
    const saveRename = async (event) => {
        event.preventDefault(); const newName = event.target.newName.value.trim(); if (!newName || !selectedItems[0]) return;
        const current = requestGate.current.capture();
        const oldPath = pathForItem(selectedItems[0]);
        const parent = oldPath.split('/').slice(0, -1).join('/');
        try {
            const response = await fetch('/api/files/rename', { method: 'PUT', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ oldPath, oldName: selectedItems[0].name, newName, currentPath: parent }) });
            if (!current()) return;
            if (!response.ok) { const data = await response.json(); throw new Error(data.error || 'Rename complete.'); } setModal(null); showSuccess('Rename complete.'); loadFiles(currentPath); loadTreeChildren(locationId, '', true);
        } catch (requestError) { if (current()) setError(requestError.message); }
    };
    const fetchUploadSession = async (sessionId, attempt) => {
        let offset = 0, directoryOffset = 0, current = null;
        const files = [], directories = [];
        do {
            const page = await fetch(`/api/upload/sessions/${encodeURIComponent(sessionId)}?offset=${offset}&directoryOffset=${directoryOffset}&limit=100`, {
                headers: attempt.headers, signal: attempt.control.signal
            });
            const data = await page.json().catch(() => ({}));
            if (!page.ok) throw new Error(data.error?.message || data.error || `Unable to read upload session (${page.status}).`);
            current = data;
            files.push(...(data.files || []));
            directories.push(...(data.directories || []));
            offset = data.nextOffset ?? data.session.expectedFileCount;
            directoryOffset = data.nextDirectoryOffset ?? data.session.expectedDirectoryCount;
        } while (offset < current.session.expectedFileCount || directoryOffset < current.session.expectedDirectoryCount);
        if (!current?.session) throw new Error('Invalid upload session response.');
        return { session: current.session, files, directories };
    };

    const controlFetchForUpload = async (url, attempt, options = {}) => {
        if (!attempt.session.active) throw new Error('Upload session ended.');
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timer = window.setTimeout(abort, 30000);
        attempt.control.signal.addEventListener('abort', abort, { once: true });
        if (attempt.control.signal.aborted) abort();
        try {
            const response = await fetch(url, { ...options, headers: { ...attempt.headers, ...options.headers }, signal: controller.signal });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw Object.assign(new Error(data.error?.message || data.error || `Upload control request failed (${response.status}).`), {
                status: response.status, retryAfterMs: data.retryAfterMs,
            });
            return data;
        } finally {
            window.clearTimeout(timer);
            attempt.control.signal.removeEventListener('abort', abort);
        }
    };

    const uploadFiles = (items, directories = [], existingItem = null, uploadContext = {}) => {
        if (!items.length && !directories.length && !existingItem) return;
        const id = existingItem?.id || `queue-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const targetPath = existingItem?.destinationPath ?? uploadContext.path ?? currentPath;
        const targetLocationId = existingItem?.locationId ?? uploadContext.locationId ?? locationId;
        const totalBytes = items.reduce((sum, item) => sum + (Number(item.file.size) || 0), 0);
        const previousAttempt = uploadAttemptsRef.current.get(id);
        if (existingItem && (existingItem.serverOrigin !== window.location.origin || existingItem.ownerId !== user.id)) {
            setError('Resume requires the original server and account. Sign in to the original account first.');
            return;
        }
        const attempt = {
            path: targetPath, locationId: targetLocationId, headers: headersForLocation(targetLocationId),
            session: sessionRef.current, control: new AbortController(), current: requestGate.current.capture(),
            sessionId: existingItem?.serverSessionId || null, cancelRequested: false, cancelPromise: null,
            clientAttemptId: existingItem?.clientAttemptId || id, terminal: false, ownerId: user.id,
            onComplete: uploadContext.onComplete || previousAttempt?.onComplete,
            refreshMain: !(uploadContext.onComplete || previousAttempt?.onComplete),
        };
        previousAttempt?.control.abort();
        uploadAttemptsRef.current.set(id, attempt);
        const queueItem = existingItem || {
            id, clientAttemptId: id, serverOrigin: window.location.origin, ownerId: user.id,
            locationRevision: locations.find(location => location.id === targetLocationId)?.revision,
            expectedDirectoryCount: directories.length,
            label: `Upload ${items.length} file${items.length === 1 ? '' : 's'}`,
            fileLabel: items.length ? `${items[0].file?.name || String(items[0].relativePath || '').split('/').pop()}${items.length > 1 ? ` +${items.length - 1}` : ''}` : '',
            currentFile: null,
            kind: 'upload', paths: [], destinationPath: targetPath, locationId: targetLocationId,
            locationName: uploadContext.locationName || locations.find(location => location.id === targetLocationId)?.displayName || targetLocationId,
            status: 'queued', detail: 'Waiting to start', finishedAt: null,
            progress: { completedBytes: 0, totalBytes, percentage: totalBytes ? 0 : null,
                bytesPerSecond: null, etaSeconds: null, completedItems: 0, totalItems: items.length, updatedAt: Date.now() }
        };
        const job = (queueId, signal) => runBrowserUploadSession(queueId, items, directories, attempt, signal);
        if (existingItem) {
            queueJobsRef.current.set(id, job);
            updateQueueItem(id, { status: 'queued', detail: 'Verifying selected files against the saved upload session.', finishedAt: null });
            void runNextQueueItem();
        } else enqueueTransfer(queueItem, job);
    };

    const beginResumeUpload = (item, onComplete) => {
        if (!item.serverSessionId || item.serverOrigin !== window.location.origin || item.ownerId !== user.id) {
            setError('Resume requires the original server and account. Sign in to the original account first.');
            return;
        }
        if (item.expectedFileCount === 0) {
            uploadFiles([], [], item, { onComplete });
            return;
        }
        resumeTargetRef.current = { item, onComplete };
        if (item.expectedDirectoryCount > 0) resumeDirectoryInputRef.current?.click();
        else inputRef.current?.click();
    };

    const runBrowserUploadSession = async (queueId, items, directories, attempt, signal) => {
        const totalBytes = items.reduce((sum, item) => sum + (Number(item.file.size) || 0), 0);
        const directoryManifest = inferBrowserUploadDirectories(items, directories);
        const offsets = new Map();
        const statuses = new Map();
        const activeChunks = new Map();
        const activeFiles = new Map();
        const failures = [];
        let sessionInfo;
        const updateProgress = () => {
            const completedBytes = Math.min(totalBytes, [...offsets.values()].reduce((sum, value) => sum + value, 0)
                + [...activeChunks.values()].reduce((sum, value) => sum + value, 0));
            const completedItems = [...statuses.values()].filter(status => status === 'completed').length;
            const now = Date.now();
            updateQueueItem(queueId, {
                progress: { completedBytes, totalBytes, percentage: totalBytes ? completedBytes / totalBytes * 100 : null,
                    bytesPerSecond: null, etaSeconds: null, completedItems, totalItems: items.length, updatedAt: now }
            });
        };
        const readSnapshot = async sessionId => fetchUploadSession(sessionId, attempt);
        const cancelRemote = () => {
            if (attempt.cancelPromise) return attempt.cancelPromise;
            attempt.cancelPromise = (async () => {
                if (!attempt.sessionId && attempt.createStarted) {
                    const recovered = await controlFetchForUpload('/api/upload/sessions', attempt, {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ path: attempt.path, clientAttemptId: attempt.clientAttemptId,
                            chunkSize: attempt.chunkSize, fileCount: attempt.fileCount, directoryCount: attempt.directoryCount })
                    });
                    attempt.sessionId = recovered.sessionId;
                    updateQueueItem(attempt.queueId, { sessionId: recovered.sessionId, serverSessionId: recovered.sessionId });
                }
                if (!attempt.sessionId) return null;
                return controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(attempt.sessionId)}/cancel`, attempt, { method: 'POST' });
            })();
            return attempt.cancelPromise;
        };
        attempt.cancel = () => cancelRemote();
        const settleCancellation = async () => {
            if (!attempt.sessionId && !attempt.createStarted) {
                attempt.terminal = true;
                return { status: 'cancelled', detail: 'Upload cancelled before reserving a server session.' };
            }
            try { await cancelRemote(); } catch {}
            for (let poll = 0; poll < 60 && attempt.session.active; poll += 1) {
                const snapshot = attempt.sessionId ? await readSnapshot(attempt.sessionId).catch(() => null) : null;
                if (snapshot?.session.status === 'completed' || (snapshot && snapshot.files.length === snapshot.session.expectedFileCount && snapshot.files.every(file => file.status === 'completed'))) {
                    attempt.terminal = true;
                    return { status: 'completed', detail: 'The server completed the upload before cancellation settled.' };
                }
                if (snapshot?.session.status === 'cancelled') {
                    attempt.terminal = true;
                    return { status: 'cancelled', detail: 'Upload cancelled. Completed files are kept; unfinished bytes remain resumable until expiry.' };
                }
                if (!snapshot || ['failed', 'expired'].includes(snapshot.session.status)) break;
                await new Promise(resolve => window.setTimeout(resolve, 1000));
            }
            return { status: 'needs_user_action', detail: 'Cancellation outcome is unconfirmed. Check the same session before resuming.' };
        };

        const sendChunk = (session, file, offset) => new Promise((resolve, reject) => {
            if (signal.aborted) { reject(new Error('Upload transport cancelled.')); return; }
            const chunkIndex = Math.floor(offset / session.chunkSize);
            const chunkHash = file.chunkHashes[chunkIndex];
            const length = Math.min(session.chunkSize, file.size - offset);
            if (!chunkHash || length <= 0) { reject(new Error(`Invalid resumable chunk for ${file.path}.`)); return; }
            const request = new XMLHttpRequest();
            request.open('PUT', `/api/upload/sessions/${encodeURIComponent(session.sessionId)}/files/${encodeURIComponent(file.fileId)}/chunks`);
            Object.entries(attempt.headers).forEach(([name, value]) => request.setRequestHeader(name, value));
            request.setRequestHeader('Content-Type', 'application/octet-stream');
            request.setRequestHeader('Content-Range', `bytes ${offset}-${offset + length - 1}/${file.size}`);
            request.setRequestHeader('X-Chunk-SHA256', chunkHash);
            request.timeout = 10 * 60 * 1000;
            const abort = () => request.abort();
            signal.addEventListener('abort', abort, { once: true });
            request.upload.onprogress = event => {
                if (!event.lengthComputable) return;
                activeChunks.set(file.fileId, Math.min(length, event.loaded));
                updateProgress();
                updateQueueItem(queueId, { detail: `Sending ${file.path}: ${formatSize(offset + Math.min(length, event.loaded))} / ${formatSize(file.size)}. Up to 2 child batches run concurrently; parallel uploads may use more resources and can be less efficient.` });
            };
            const cleanup = () => { signal.removeEventListener('abort', abort); activeChunks.delete(file.fileId); updateProgress(); };
            request.onerror = () => { cleanup(); reject(new Error('Upload chunk network request failed.')); };
            request.ontimeout = () => { cleanup(); reject(new Error('Upload chunk request timed out.')); };
            request.onabort = () => { cleanup(); reject(new Error('Upload chunk request was cancelled.')); };
            request.onload = () => {
                let body = {};
                try { body = JSON.parse(request.responseText || '{}'); } catch {}
                if (request.status >= 200 && request.status < 300) {
                    if (Number.isSafeInteger(body.uploadedOffset) && body.uploadedOffset >= offset && body.uploadedOffset <= file.size) {
                        offsets.set(file.fileId, body.uploadedOffset);
                        statuses.set(file.fileId, body.status || 'uploading');
                    }
                    cleanup();
                    resolve({ status: request.status, body });
                } else {
                    cleanup();
                    reject(Object.assign(new Error(body.error?.message || body.error || `Upload chunk failed (HTTP ${request.status}).`), { status: request.status, expectedOffset: body.expectedOffset }));
                }
            };
            request.send(file.file.slice(offset, offset + length));
        });

        const getRemoteFile = async file => {
            const response = await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(attempt.sessionId)}?offset=${file.index}&directoryOffset=0&limit=1`, attempt);
            const remote = response.files?.find(entry => entry.fileId === file.fileId);
            if (!remote) throw new Error(`Upload session no longer contains ${file.path}.`);
            statuses.set(file.fileId, remote.status);
            offsets.set(file.fileId, remote.uploadedOffset);
            return remote;
        };

        const uploadFile = async (session, file, currentAttempt) => {
            // Track every file that is being sent right now so the Transfer Queue names the file
            // that is really in flight, and moves on to the next one when the first finishes.
            activeFiles.set(file.fileId, file.path);
            updateQueueItem(queueId, { currentFile: file.path });
            try { await uploadFileBody(session, file, currentAttempt); }
            finally {
                activeFiles.delete(file.fileId);
                const remaining = [...activeFiles.values()];
                updateQueueItem(queueId, { currentFile: remaining.length ? remaining[remaining.length - 1] : null });
            }
        };
        const uploadFileBody = async (session, file, currentAttempt) => {
            let remote = await getRemoteFile(file);
            if (remote.status === 'completed') return;
            let offset = remote.uploadedOffset;
            while (offset < file.size) {
                if (signal.aborted || attempt.cancelRequested) return;
                try {
                    const accepted = await sendChunk(session, file, offset);
                    const nextOffset = Number(accepted.body.uploadedOffset);
                    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > file.size) throw new Error('Server did not advance the upload checkpoint.');
                    offset = nextOffset;
                    offsets.set(file.fileId, offset);
                    updateProgress();
                } catch (error) {
                    if (signal.aborted || attempt.cancelRequested) return;
                    if ([400, 403, 404, 410, 413, 507].includes(error.status)) throw error;
                    const refreshed = await getRemoteFile(file);
                    if (refreshed.status === 'completed') return;
                    if (refreshed.uploadedOffset > offset) { offset = refreshed.uploadedOffset; updateProgress(); continue; }
                    currentAttempt.retries = (currentAttempt.retries || 0) + 1;
                    if (currentAttempt.retries > 3) throw error;
                    await new Promise(resolve => window.setTimeout(resolve, Math.min(30000, 1000 * (2 ** currentAttempt.retries))));
                }
            }
            if (signal.aborted || attempt.cancelRequested) return;
            let completed;
            for (let retry = 0; retry < 50; retry += 1) {
                try {
                    completed = await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(session.sessionId)}/files/${encodeURIComponent(file.fileId)}/complete`, attempt, { method: 'POST' });
                    break;
                } catch (error) {
                    const delay = error.status === 409 ? error.retryAfterMs : null;
                    if (!delay || retry === 49) throw error;
                    await new Promise(resolve => window.setTimeout(resolve, Math.min(1000, delay)));
                }
            }
            statuses.set(file.fileId, completed.status);
            offsets.set(file.fileId, file.size);
            updateProgress();
        };

        try {
            updateQueueItem(queueId, { detail: attempt.sessionId ? 'Checking unfinished upload ranges...' : 'Preparing resumable upload manifest...' });
            if (!attempt.session.active) throw new Error('Upload session ended.');
            if (signal.aborted) attempt.cancelRequested = true;
            let existingSessionId = attempt.sessionId;
            if (!existingSessionId && attempt.clientAttemptId) {
                const listed = await controlFetchForUpload('/api/upload/sessions', attempt);
                const matching = listed.sessions?.find(candidate => candidate.clientAttemptId === attempt.clientAttemptId &&
                    candidate.locationId === attempt.locationId && candidate.path === attempt.path);
                if (matching) {
                    existingSessionId = matching.sessionId;
                    attempt.sessionId = matching.sessionId;
                    updateQueueItem(queueId, { sessionId: matching.sessionId, serverSessionId: matching.sessionId });
                }
            }
            if (existingSessionId) {
                const snapshot = await readSnapshot(existingSessionId);
                sessionInfo = snapshot.session;
                if (sessionInfo.locationId !== attempt.locationId || sessionInfo.path !== attempt.path) {
                    throw new Error('The unfinished upload belongs to a different Location or destination.');
                }
                if (sessionInfo.status === 'completed') {
                    attempt.terminal = true;
                    return { status: 'completed', detail: 'The server reports this upload is already complete.' };
                }
                if (['cancelled', 'cancelling', 'expired', 'failed'].includes(sessionInfo.status)) throw new Error(`The upload session is ${sessionInfo.status} and cannot resume.`);
                if (!sessionInfo.manifestComplete) {
                    await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(existingSessionId)}/cancel`, attempt, { method: 'POST' });
                    attempt.sessionId = null;
                    attempt.clientAttemptId = `${queueId}-restart-${Date.now()}`;
                    updateQueueItem(queueId, { sessionId: undefined, serverSessionId: undefined, clientAttemptId: attempt.clientAttemptId });
                    sessionInfo = undefined;
                } else {
                    const manifest = await buildBrowserUploadManifest(items, directories, sessionInfo.chunkSize, signal);
                    if (manifest.files.length !== sessionInfo.expectedFileCount || manifest.directories.length !== sessionInfo.expectedDirectoryCount ||
                        manifest.directories.some((directory, index) => snapshot.directories[index] !== directory)) {
                        throw new Error('Selected file and directory inventory does not match the unfinished upload.');
                    }
                    planBrowserUploadChildren(manifest.files, 500);
                    if (signal.aborted || attempt.cancelRequested) return await settleCancellation();
                    const files = rebindBrowserUploadManifest(manifest.files, snapshot.files);
                    await executeChildren(queueId, files, sessionInfo, snapshot.files, attempt, signal, uploadFile, updateProgress, statuses, offsets, failures);
                    return signal.aborted || attempt.cancelRequested
                        ? await settleCancellation()
                        : await settleBrowserSession(queueId, attempt, sessionInfo, failures, updateProgress);
                }
            }

            const options = await controlFetchForUpload('/api/upload/sessions/config', attempt);
            const chunkSize = options.chunkSize;
            if (!Number.isSafeInteger(chunkSize) || chunkSize < 1024 * 1024 || chunkSize > 64 * 1024 * 1024) {
                throw new Error('The server returned an unsupported upload chunk size.');
            }
            const manifest = await buildBrowserUploadManifest(items, directoryManifest, chunkSize, signal);
            if (signal.aborted || attempt.cancelRequested) return await settleCancellation();
            if (manifest.files.length !== items.length) throw new Error('Selected file inventory changed while preparing the checksum manifest.');
            const pages = buildBrowserManifestPages(manifest.files, manifest.directories);
            planBrowserUploadChildren(manifest.files, 500);
            if (signal.aborted || attempt.cancelRequested) return await settleCancellation();

            const createId = attempt.clientAttemptId || `${queueId}-${Date.now()}`;
            attempt.clientAttemptId = createId;
            attempt.fileCount = manifest.files.length;
            attempt.directoryCount = manifest.directories.length;
            attempt.chunkSize = chunkSize;
            attempt.createStarted = true;
            attempt.queueId = queueId;
            updateQueueItem(queueId, { clientAttemptId: createId, serverOrigin: window.location.origin, ownerId: user.id });
            sessionInfo = await controlFetchForUpload('/api/upload/sessions', attempt, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: attempt.path, clientAttemptId: createId, chunkSize,
                    fileCount: manifest.files.length, directoryCount: manifest.directories.length }) });
            if (!sessionInfo?.sessionId || sessionInfo.locationId !== attempt.locationId || sessionInfo.path !== attempt.path || sessionInfo.chunkSize !== chunkSize) {
                throw new Error('Invalid resumable upload session response.');
            }
            attempt.sessionId = sessionInfo.sessionId;
            updateQueueItem(queueId, { sessionId: sessionInfo.sessionId, serverSessionId: sessionInfo.sessionId,
                expectedFileCount: sessionInfo.expectedFileCount, expectedDirectoryCount: sessionInfo.expectedDirectoryCount,
                uploadOutcome: 'resumable' });
            if (sessionInfo.status === 'completed') {
                attempt.terminal = true;
                return { status: 'completed', detail: 'The original resumable upload session already completed.' };
            }
            if (['cancelled', 'cancelling', 'failed', 'expired'].includes(sessionInfo.status)) {
                throw new Error(`The original upload session is ${sessionInfo.status} and cannot be resent.`);
            }
            if (signal.aborted || attempt.cancelRequested) return await settleCancellation();

            if (sessionInfo.manifestComplete) {
                const snapshot = await readSnapshot(sessionInfo.sessionId);
                if (snapshot.files.length !== manifest.files.length || snapshot.directories.length !== manifest.directories.length ||
                    manifest.directories.some((directory, index) => snapshot.directories[index] !== directory)) {
                    throw new Error('The original upload manifest does not match the selected source.');
                }
                const files = rebindBrowserUploadManifest(manifest.files, snapshot.files);
                await executeChildren(queueId, files, snapshot.session, snapshot.files, attempt, signal, uploadFile, updateProgress, statuses, offsets, failures);
                return signal.aborted || attempt.cancelRequested
                    ? await settleCancellation()
                    : await settleBrowserSession(queueId, attempt, snapshot.session, failures, updateProgress);
            }
            for (const page of pages) {
                if (signal.aborted) { attempt.cancelRequested = true; break; }
                await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(sessionInfo.sessionId)}/manifest/pages/${page.pageIndex}`, attempt, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ fileOffset: page.fileOffset, directoryOffset: page.directoryOffset, files: page.files, directories: page.directories })
                });
            }
            if (attempt.cancelRequested || signal.aborted) {
                return await settleCancellation();
            }
            await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(sessionInfo.sessionId)}/manifest/complete`, attempt, { method: 'POST' });
            const snapshot = await readSnapshot(sessionInfo.sessionId);
            const files = rebindBrowserUploadManifest(manifest.files, snapshot.files);
            if (manifest.directories.some((directory, index) => snapshot.directories[index] !== directory)) throw new Error('Server upload directory manifest does not match.');
            await executeChildren(queueId, files, snapshot.session, snapshot.files, attempt, signal, uploadFile, updateProgress, statuses, offsets, failures);
            return signal.aborted || attempt.cancelRequested
                ? await settleCancellation()
                : await settleBrowserSession(queueId, attempt, snapshot.session, failures, updateProgress);
        } catch (error) {
            if (attempt.cancelRequested || signal.aborted) {
                return await settleCancellation();
            }
            throw error;
        } finally {
            if (attempt.terminal) { attempt.control.abort(); uploadAttemptsRef.current.delete(queueId); }
        }
    };

    const executeChildren = async (queueId, files, session, remoteFiles, attempt, signal, uploadFile, updateProgress, statuses, offsets, failures) => {
        const children = planBrowserUploadChildren(files, 500);
        remoteFiles.forEach(file => { statuses.set(file.fileId, file.status); offsets.set(file.fileId, file.uploadedOffset); });
        updateProgress();
        let next = 0, active = 0;
        const worker = async () => {
            while (next < children.length && !signal.aborted && !attempt.cancelRequested) {
                const index = next++;
                active += 1;
                updateQueueItem(queueId, { detail: `Uploading child ${index + 1}/${children.length}. Up to 2 child batches run concurrently; parallel uploads may use more resources and can be less efficient.` });
                try {
                    for (const file of children[index]) {
                        if (signal.aborted || attempt.cancelRequested) return;
                        try { await uploadFile(session, file, {}); }
                        catch (error) { failures.push(`${file.path}: ${error.message}`); }
                    }
                } finally { active -= 1; }
            }
        };
        await Promise.all(Array.from({ length: Math.min(2, children.length) }, () => worker()));
        if (signal.aborted || attempt.cancelRequested) return;
        updateQueueItem(queueId, { detail: `Finished ${children.length} child batch(es); reconciling actual server state.` });
        return { active };
    };

    const settleBrowserSession = async (queueId, attempt, initialSession, failures, updateProgress) => {
        const snapshot = await fetchUploadSession(attempt.sessionId, attempt);
        const completedCount = snapshot.files.filter(file => file.status === 'completed').length;
        const totalBytes = snapshot.session.totalSize;
        const transferred = snapshot.files.reduce((sum, file) => sum + file.uploadedOffset, 0);
        const progress = { completedBytes: transferred, totalBytes, percentage: totalBytes ? Math.min(100, transferred / totalBytes * 100) : (snapshot.session.status === 'completed' ? 100 : 0),
            bytesPerSecond: null, etaSeconds: null, completedItems: completedCount, totalItems: snapshot.session.expectedFileCount, updatedAt: Date.now() };
        updateQueueItem(queueId, { progress });
        if (completedCount === snapshot.session.expectedFileCount && snapshot.session.manifestComplete) {
            const result = await controlFetchForUpload(`/api/upload/sessions/${encodeURIComponent(attempt.sessionId)}/complete`, attempt, { method: 'POST' });
            attempt.terminal = true;
            if (totalBytes === 0) progress.percentage = 100;
            updateQueueItem(queueId, { progress });
            if (attempt.onComplete) attempt.onComplete();
            else if (attempt.refreshMain && attempt.current()) { loadFiles(attempt.path, attempt.locationId); loadTreeChildren(attempt.locationId, '', true); }
            return { status: 'completed', detail: `${completedCount} file(s) completed and verified by the server.` };
        }
        updateQueueItem(queueId, { uploadOutcome: 'resumable' });
        return { status: 'needs_user_action', detail: `${completedCount}/${snapshot.session.expectedFileCount} files completed. ${failures[0] || 'Resume continues only unfinished files and byte ranges.'}` };
    };

    const confirmUpload = async (upload) => {
        if (!upload.files.length && !upload.directories.length) return;
        const warning = upload.files.length > 500
            ? '\n\nLarge uploads are split into child batches. Up to 2 batches can run concurrently; this may use more system/storage resources and can reduce overall efficiency.'
            : '';
        const answer = window.confirm(`Upload ${upload.files.length} file${upload.files.length === 1 ? '' : 's'} and ${upload.directories.length} folder${upload.directories.length === 1 ? '' : 's'} to ${currentPath ? `/${currentPath}` : '/'}?${warning}`);
        if (answer) await uploadFiles(upload.files, upload.directories);
    };

    const upload = async (event) => {
        const uploadItems = Array.from(event.target.files || []).map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
        event.target.value = '';
        const resumeTarget = resumeTargetRef.current;
        resumeTargetRef.current = null;
        if (resumeTarget) {
            if (!uploadItems.length && resumeTarget.item.expectedFileCount > 0) return;
            uploadFiles(uploadItems, [], resumeTarget.item, { onComplete: resumeTarget.onComplete });
            return;
        }
        if (uploadItems.length > 500 && !window.confirm(
            `Upload ${uploadItems.length} files in child batches with up to 2 concurrent requests? Parallel upload may use more system/storage resources and can reduce overall efficiency.`
        )) return;
        await uploadFiles(uploadItems);
    };

    const handleExternalDrop = async (event) => {
        if (!Array.from(event.dataTransfer.types || []).includes('Files') || dragItems.length) return;
        event.preventDefault(); event.stopPropagation();
        const upload = await collectDroppedUpload(event.dataTransfer);
        const resumeTarget = resumeTargetRef.current;
        if (resumeTarget) {
            resumeTargetRef.current = null;
            uploadFiles(upload.files, upload.directories, resumeTarget.item, { onComplete: resumeTarget.onComplete });
            return;
        }
        await confirmUpload(upload);
    };

    const handleExternalDragOver = (event) => {
        if (Array.from(event.dataTransfer.types || []).includes('Files') && !dragItems.length) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        }
    };
    const isExternalFileDrag = (event) => Array.from(event.dataTransfer.types || []).includes('Files') && !dragItems.length;
    const createShare = async (event) => {
        event.preventDefault(); const file = selectedItems[0]; if (!file) return;
        const current = requestGate.current.capture();
        try {
            const response = await fetch('/api/files/share', { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ locationId, filePath: file.path, expiresIn: Number(event.target.expiresIn.value), maxDownloads: Number(event.target.maxDownloads.value) }) });
            const data = await response.json(); if (!current()) return; if (!response.ok) throw new Error(data.message || 'Could not create share link.'); setCreatedShareLinks({ secure: data.data.fullUrl, direct: canCopyDirectShare(data.data) ? data.data.directDownloadFullUrl : '' }); showSuccess('Share links created.');
        } catch (requestError) { if (current()) setError(requestError.message); }
    };
    const savePassword = async (event) => {
        event.preventDefault();
        const currentPassword = event.target.currentPassword.value;
        const newPassword = event.target.newPassword.value;
        const confirmPassword = event.target.confirmPassword.value;
        if (newPassword !== confirmPassword) {
            setError('The new passwords do not match.');
            return;
        }
        try {
            const response = await fetch('/auth/change-password', { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword, newPassword }) });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not change password.');
            setModal(null);
            onLogout();
        } catch (requestError) { setError(requestError.message); }
    };
    const crumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];
    const openContext = (event, file) => { event.preventDefault(); event.stopPropagation(); if (event.ctrlKey || event.metaKey) { const key = itemKey(file); setSelected((items) => items.includes(key) ? items : [...items, key]); return; } setSelected((items) => items.includes(itemKey(file)) ? items : [itemKey(file)]); setContext({ x: event.clientX, y: event.clientY }); };
    const action = (fn) => { setContext(null); fn(); };

    const renderFileItem = (file) => {
        const isDropTarget = file.isDirectory && fileDropTarget === itemKey(file);
        const dropHandlers = file.isDirectory ? {
            onDragOver: (event) => {
                if (isExternalFileDrag(event)) {
                    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; setFileDropTarget(itemKey(file));
                    return;
                }
                if (isValidMoveTarget(dragItems, file.path, locationId)) {
                    event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setFileDropTarget(itemKey(file));
                }
            },
            onDragLeave: () => setFileDropTarget(null),
            onDrop: (event) => {
                if (isExternalFileDrag(event)) {
                    void handleExternalDrop(event);
                    return;
                }
                event.preventDefault(); endDrag(); moveItems(dragItems, file.path, locationId);
            }
        } : {};
        const sharedProps = { draggable: true, onDragStart: (event) => beginDrag(event, file), onDragEnd: endDrag, onClick: (event) => choose(file, event), onDoubleClick: () => file.isDirectory ? openFolder(file) : download([file]), onContextMenu: (event) => openContext(event, file), ...dropHandlers };
        if (viewMode === 'grid') {
            return <article key={itemKey(file)} role="listitem" tabIndex="0" className={`file-tile ${selectedSet.has(itemKey(file)) ? 'selected' : ''} ${isDropTarget ? 'drop-target' : ''}`} {...sharedProps}><span className="tile-icon">{fileIcon(file)}</span><strong>{file.name}</strong><span>{file.type || fileType(file)}</span><small>{file.isDirectory ? 'Drop files here' : formatSize(file.size)}</small></article>;
        }
        return <tr key={itemKey(file)} tabIndex="0" className={`file-row ${selectedSet.has(itemKey(file)) ? 'selected' : ''} ${isDropTarget ? 'drop-target' : ''}`} {...sharedProps}><td><span className="file-name-cell"><span className="file-icon">{fileIcon(file)}</span>{file.name}</span></td><td className="muted">{formatDate(file.modified || file.modifiedTime)}</td><td className="muted">{file.type || fileType(file)}</td><td className="muted">{file.isDirectory ? '--' : formatSize(file.size)}</td></tr>;
    };

     const renderTree = (requestedLocationId = locationId, onChooseDestination) => {
         const tree = locationTrees[requestedLocationId] || { path: '', name: '/', expanded: true, loaded: false, children: [] };
         return <FolderTree node={tree} currentPath={requestedLocationId === locationId ? currentPath : ''} dragItems={dragItems} dropTarget={dropTarget} onChooseDestination={onChooseDestination} onMore={node => loadTreeChildren(requestedLocationId, node.path, false, node.nextOffset)} onToggle={(node) => toggleFolder(requestedLocationId, node)} onNavigate={(path) => selectLocation(requestedLocationId, path)} onDragOver={(event, node) => { if (isExternalFileDrag(event)) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; setDropTarget(node.path); return; } if (isValidMoveTarget(dragItems, node.path, requestedLocationId)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(node.path); scheduleTreeExpand(requestedLocationId, node); } }} onDragLeave={() => setDropTarget(null)} onDrop={(event, node) => { if (isExternalFileDrag(event)) { void handleExternalDrop(event); return; } event.preventDefault(); endDrag(); moveItems(dragItems, node.path, requestedLocationId); }} />;
      };
      const renderLocationTree = (requestedLocationId) => {
          const tree = locationTrees[requestedLocationId];
          if (!tree || !tree.loaded) return <span className="tree-loading">Loading folders...</span>;
          return <div className="tree-children">{tree.children.map((node) => <FolderTree key={node.path} node={node} currentPath={requestedLocationId === locationId ? currentPath : ''} dragItems={dragItems} dropTarget={dropTarget} onMore={node => loadTreeChildren(requestedLocationId, node.path, false, node.nextOffset)} onToggle={(child) => toggleFolder(requestedLocationId, child)} onNavigate={(path) => selectLocation(requestedLocationId, path)} onDragOver={(event, child) => { if (isValidMoveTarget(dragItems, child.path, requestedLocationId)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(child.path); scheduleTreeExpand(requestedLocationId, child); } }} onDragLeave={() => setDropTarget(null)} onDrop={(event, child) => { event.preventDefault(); endDrag(); moveItems(dragItems, child.path, requestedLocationId); }} />)}{tree.nextOffset > 0 && <button className="tree-folder" onClick={() => loadTreeChildren(requestedLocationId, '', false, tree.nextOffset)}>Load more folders</button>}</div>;
       };
        const renderQueueItem = (item) => <li key={item.id} className={`queue-panel-item queue-status-${item.status}`}>
            <strong>{item.label}</strong>
            <span role="status" aria-live="polite">{item.detail}</span>
            {item.progress && item.external && <small>{item.progress.completedItems || 0}/{item.progress.totalItems || 0} items{item.progress.percentage == null ? '' : ` (${Math.round(item.progress.percentage)}%)`}</small>}
            {item.progress && !item.external && <small>{formatSize(item.progress.completedBytes)}{item.progress.totalBytes == null ? '' : ` / ${formatSize(item.progress.totalBytes)}`}{item.progress.percentage == null ? '' : ` (${Math.round(item.progress.percentage)}%)`}</small>}
            {!item.external && ['queued', 'running', 'retrying'].includes(item.status) && <button type="button" onClick={() => cancelQueueItem(item.id)}>Cancel</button>}
            {item.kind === 'upload' && item.serverSessionId && item.status === 'needs_user_action' &&
                <button type="button" onClick={() => item.errorCategory === 'validation' && queueJobsRef.current.has(item.id)
                    ? retryQueueItem(item.id) : beginResumeUpload(item)}>
                    {item.errorCategory === 'validation' && queueJobsRef.current.has(item.id) ? 'Retry upload' : 'Resume'}
                </button>}
            {['failed', 'needs_user_action'].includes(item.status) && !item.serverSessionId && queueJobsRef.current.has(item.id) &&
                <button type="button" onClick={() => retryQueueItem(item.id)}>{item.batchId ? 'Reconcile' : 'Retry'}</button>}
            {['completed', 'failed', 'cancelled', 'needs_user_action'].includes(item.status) &&
                <button type="button" onClick={() => void discardQueueItem(item.id)}>
                    {item.kind === 'upload' && item.serverSessionId ? 'Discard' : 'Remove'}
                </button>}
        </li>;

       if (interfaceStyle === 'pane') {
           return <>
               <input ref={inputRef} type="file" multiple hidden onChange={upload} />
               <input ref={resumeDirectoryInputRef} type="file" multiple webkitdirectory="" hidden onChange={upload} />
               <PaneWorkspace token={token} user={user} onLogout={onLogout} onStyleChange={setInterfaceStyle} onOpenShareLinks={openShareManager}
                   shareManager={modal === 'shareLinks' && <div className="modal-cover pane-share-manager-overlay" onMouseDown={() => setModal(null)}><section className="modal pane-share-manager-modal" role="dialog" aria-modal="true" aria-labelledby="pane-share-manager-title" onMouseDown={(event) => event.stopPropagation()}><header className="pane-share-manager-titlebar"><h2 id="pane-share-manager-title">Share Manager</h2><button type="button" className="pane-share-manager-close" aria-label="Close Share Manager" onClick={() => setModal(null)}>×</button></header><div className="share-links-dialog"><div className="share-links-toolbar"><p>Links created by {user.username}.</p><button type="button" onClick={loadShareLinks} disabled={shareLinksLoading}>{shareLinksLoading ? 'Refreshing...' : 'Refresh'}</button></div>{shareLinksLoading && !shareLinks.length ? <p className="muted">Loading share links...</p> : !shareLinks.length ? <p className="muted">No share links created yet.</p> : <div className="share-link-groups">{shareLinkGroups.map((group) => <section className="share-link-group" key={group.key}><div className="share-link-group-heading"><h3>{group.label}</h3><span>{group.links.length}</span></div><div className="share-links-list">{group.links.map((link) => { const status = shareLinkStatus(link); return <article className="share-link-card" key={link.shareToken}><div className="share-link-card-heading"><strong>{link.fileName}</strong><span className={`share-link-status ${status.toLowerCase()}`}>{status}</span></div><small>Location: {link.locationId || '--'} · Created: {formatDate(link.createdAt)}</small><div className="modal-actions">{status === 'Active' && <><button type="button" onClick={() => void copyShareLink(link, 'secure')}>Copy secure</button><button type="button" className="danger" onClick={() => void revokeShareLink(link.shareToken)}>Revoke</button></>}{status === 'Revoked' && <button type="button" onClick={() => void deleteRevokedShareLink(link.shareToken)}>Clear revoked</button>}{status === 'Expired' && <button type="button" onClick={() => void deleteExpiredShareLink(link.shareToken)}>Clear expired</button>}</div></article>; })}</div></section>)}</div>}</div></section></div>}
                    transferQueue={queueItems} onCancelUpload={cancelQueueItem} onResumeUpload={beginResumeUpload}
                    onRetryUpload={retryQueueItem}
                    onDiscardUpload={discardQueueItem} onClearNeedsAction={() => clearQueueStatus('needs_user_action')} onClearFinished={clearFinishedQueueItems}
                   onUploadFiles={(items, directories, uploadContext, onComplete) => uploadFiles(items, directories, null, { ...uploadContext, onComplete })}
                   onDownloadItems={(items, context, format) => download(items, format || archiveFormat, context)}
                   onQueueDownloadItems={(items, context) => enqueueQueueDownload(items, context)}
                   onTrackTransfer={trackExternalTransfer} onUpdateTransfer={updateExternalTransfer} onFinishTransfer={finishExternalTransfer}
                   collectDroppedUpload={collectDroppedUpload} defaultArchiveFormat={archiveFormat} onArchiveFormatChange={setArchiveFormat} />
           </>;
       }

      return <div className="explorer" onContextMenu={(event) => event.preventDefault()}>
                <header className="titlebar"><span className="app-mark" /><span className="app-name">LAB File Manager</span><span className="connection-status">SECURE STORAGE</span><div className="account-control" ref={accountRef}><button className="account" onClick={(event) => { event.stopPropagation(); setAccountOpen((open) => !open); }} aria-expanded={accountOpen}>{user.username}<span className="account-role">{user.role === 'admin' ? 'Admin' : user.role === 'superuser' ? 'Superuser' : 'User'}</span><span className="account-chevron">⌄</span></button>{accountOpen && <div className="account-menu"><div className="account-summary"><strong>{user.username}</strong><span>{user.role === 'admin' ? 'System administrator' : user.role === 'superuser' ? 'Superuser' : 'Standard user'}</span></div>{['admin', 'superuser'].includes(user.role) && <button onClick={() => { setAccountOpen(false); void openPrivateConsole('/dashboard'); }}>Dashboard</button>}{user.role === 'admin' && <button onClick={() => { setAccountOpen(false); void openPrivateConsole('/admin'); }}>Admin console</button>}{user.role === 'superuser' && <button onClick={() => { setAccountOpen(false); void openPrivateConsole('/super'); }}>Super panel</button>}{user.role !== 'admin' && <button onClick={() => { setAccountOpen(false); setModal('password'); }}>Change password</button>}<label className="style-menu-item" onClick={(event) => event.stopPropagation()}>Style settings<select aria-label="Interface style" value={interfaceStyle} onChange={(event) => setInterfaceStyle(event.target.value)}><option value="classical">Classical Style</option><option value="pane">Pane Style</option></select></label><hr /><button className="danger" onClick={onLogout}>Log out</button></div>}</div></header>
         <nav className="commandbar">
              <button className="primary" disabled={!hasCapability('upload')} onClick={() => { resumeTargetRef.current = null; inputRef.current.click(); }}>Upload</button><input ref={inputRef} type="file" multiple hidden onChange={upload} /><input ref={resumeDirectoryInputRef} type="file" multiple webkitdirectory="" hidden onChange={upload} />
             <button disabled={!hasCapability('mkdir')} onClick={() => setModal('folder')}>New folder</button><span className="divider" />
              <button disabled={!selectedItems.length || downloading || !hasCapability('read')} onClick={startDownload}>{downloading ? 'Preparing download...' : 'Download'}</button><button className="optional" onClick={() => setQueueOpen((open) => !open)}>Transfer Queue{queueItems.some((item) => ['queued', 'running', 'retrying'].includes(item.status)) ? ` (${queueItems.filter((item) => ['queued', 'running', 'retrying'].includes(item.status)).length})` : ''}</button><button disabled={!selectedItems.length || moving || !hasCapability('move')} onClick={() => setModal('move')}>Move</button><button disabled={selectedItems.length !== 1 || !hasCapability('rename')} onClick={() => setModal('rename')}>Rename</button>
               <button className="optional" disabled={selectedItems.length !== 1 || selectedItems[0].isDirectory || !hasCapability('share')} onClick={() => { setCreatedShareLinks(null); setModal('share'); }}>Share</button>{aiAvailable && <button className="optional" disabled={selectedItems.length !== 1 || selectedItems[0].isDirectory || !hasCapability('read')} onClick={() => void analyzeSelectedFile()}>AI analyze</button>}<button disabled={!selectedItems.length || !hasCapability('delete')} onClick={remove}>Delete</button><span className="divider" />
               <button className="optional" onClick={selectAll}>Select all</button><span className="view-switch" aria-label="File view"><button className={viewMode === 'details' ? 'active' : ''} onClick={() => setViewMode('details')}>Details</button><button className={viewMode === 'grid' ? 'active' : ''} onClick={() => setViewMode('grid')}>Grid</button></span><button className="optional" onClick={openShareLinks}>Share Links</button><button onClick={() => { void refreshCurrentDirectory(); }} disabled={loading}>Refresh</button>
        </nav>
         <div className="navigation"><button className="nav-button" aria-label="Go up" disabled={!currentPath && !searching} onClick={goUp}>↑</button><div className="crumbs"><button onClick={() => loadFiles('')}>/</button>{crumbs.map((part, index) => <React.Fragment key={`${part}-${index}`}><span className="crumb-separator">›</span><button onClick={() => loadFiles(crumbs.slice(0, index + 1).join('/'))}>{part}</button></React.Fragment>)}</div><div className="search-control"><input className="search" value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') searchFiles(); if (event.key === 'Escape') clearSearch(); }} placeholder="Search files" aria-label="Search files" />{(search || searching) && <button className="clear-search" onClick={clearSearch} aria-label="Clear search">×</button>}</div></div>
          <main className="workspace"><aside className="sidebar"><span className="sidebar-label">Locations</span>{locationsLoading && locations.length === 0 ? <span className="tree-loading">Loading Locations...</span> : locations.map((location) => <section className="location-section" key={location.id}><div className={`tree-node ${location.id === locationId ? 'active' : ''}`} onDragOver={(event) => { if (isExternalFileDrag(event)) return; if (isValidMoveTarget(dragItems, '', location.id)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(`${location.id}:`); } }} onDragLeave={() => setDropTarget(null)} onDrop={(event) => { if (isExternalFileDrag(event)) return; event.preventDefault(); endDrag(); moveItems(dragItems, '', location.id); }}><button className="tree-toggle" aria-label={`${expandedLocations[location.id] ? 'Collapse' : 'Expand'} ${location.displayName}`} onClick={() => toggleLocation(location.id)}>{expandedLocations[location.id] ? '−' : '+'}</button><button className={`tree-folder ${dropTarget === `${location.id}:` ? 'drop-target' : ''}`} onClick={() => selectLocation(location.id)}><span className="folder-mini" />{location.displayName}</button><span className={`location-status-dot ${location.status === 'online' ? 'online' : ''}`} title={location.status || 'unknown'} aria-label={location.status || 'unknown'} /></div>{expandedLocations[location.id] && renderLocationTree(location.id)}</section>)}</aside>
             <section className="content" onDragOver={handleExternalDragOver} onDrop={handleExternalDrop}><div className="content-heading"><div><span className="eyebrow">CURRENT DIRECTORY</span><h1>{displayPath}</h1></div>{page && <button className="nav-button" onClick={() => loadMore()}>Load more ({files.length}/{page.total})</button>}{selectedItems.length > 0 && <span className="selection-count">{selectedItems.length} selected</span>}</div>{error && <div className="notice error-notice">{error}</div>}{transferStatus && <div className="notice transfer-notice"><span className={downloading || moving ? 'activity-dot' : ''} />{transferStatus}</div>}
                 <div className="file-area" onScroll={({ currentTarget: area }) => {
                     if (area.scrollHeight - area.scrollTop - area.clientHeight < 240) void loadMore();
                 }} onClick={(event) => { if (event.target === event.currentTarget) setSelected([]); }}>{loading ? <div className="empty"><span className="loading-orbit" /><strong>Loading files...</strong></div> : files.length === 0 ? <div className="empty"><strong>{searching ? 'No matching files' : 'This folder is empty'}</strong><span>{searching ? 'Try a different search term.' : 'Upload files or create a folder to get started.'}</span></div> : <VirtualFileList items={sortedFiles} mode={viewMode} renderItem={renderFileItem} onChoose={choose} onOpen={file => file.isDirectory ? openFolder(file) : download([file])} onClear={() => setSelected([])} sortKey={sortKey} sortDirection={sortDirection} onSortChange={toggleSort} />}</div>
            </section></main>
        <footer className="statusbar"><span>{files.length} item{files.length === 1 ? '' : 's'}</span><span>{searching ? 'Search results' : currentPath ? `/${currentPath}` : '/'}</span></footer>
           {context && <div className="context-menu" style={{ left: context.x, top: context.y }} onClick={(event) => event.stopPropagation()}><button disabled={downloading || !hasCapability('read')} onClick={() => action(startDownload)}>Download</button><button disabled={moving || !hasCapability('move')} onClick={() => action(() => setModal('move'))}>Move</button><button disabled={selectedItems.length !== 1 || !hasCapability('rename')} onClick={() => action(() => setModal('rename'))}>Rename</button><button disabled={selectedItems.length !== 1 || selectedItems[0].isDirectory || !hasCapability('share')} onClick={() => action(() => { setCreatedShareLinks(null); setModal('share'); })}>Share</button>{aiAvailable && <><button disabled={selectedItems.length !== 1 || selectedItems[0].isDirectory || !hasCapability('read')} onClick={() => action(analyzeSelectedFile)}>AI analyze</button><hr /></>}<button disabled={!hasCapability('delete')} onClick={() => action(remove)}>Delete</button></div>}
        {modal === 'folder' && <Dialog title="New folder" onClose={() => setModal(null)}><form onSubmit={saveFolder}><p>Create a folder in {currentPath ? `/${currentPath}` : '/'}.</p><label>Folder name<input name="folderName" autoFocus required /></label><DialogActions onClose={() => setModal(null)} label="Create" /></form></Dialog>}
         {modal === 'move' && <Dialog title="Move selected items" onClose={() => setModal(null)}><p>Choose a destination. You cannot move an item into its current folder or one of its own subfolders.</p><div className="move-tree">{locations.map((location) => <section key={location.id}><strong>{location.displayName}</strong>{renderTree(location.id, (node) => moveItems(selectedItems, node.path, location.id))}</section>)}</div><div className="modal-actions"><button type="button" onClick={() => setModal(null)}>Cancel</button></div></Dialog>}
        {modal === 'password' && <Dialog title="Change password" onClose={() => setModal(null)}><form onSubmit={savePassword}><p>Changing your password signs this device out.</p><label>Current password<input name="currentPassword" type="password" autoFocus required /></label><label>New password<input name="newPassword" type="password" minLength="6" required /></label><label>Confirm new password<input name="confirmPassword" type="password" minLength="6" required /></label><DialogActions onClose={() => setModal(null)} label="Change password" /></form></Dialog>}
        {modal === 'rename' && selectedItems[0] && <Dialog title="Rename" onClose={() => setModal(null)}><form onSubmit={saveRename}><p>Rename {selectedItems[0].name}.</p><label>New name<input name="newName" defaultValue={selectedItems[0].name} autoFocus required /></label><DialogActions onClose={() => setModal(null)} label="Rename" /></form></Dialog>}
        {modal === 'share' && selectedItems[0] && <Dialog title="Share file" onClose={() => setModal(null)}>{createdShareLinks ? <><p>{createdShareLinks.direct ? 'Anyone with either link can download' : 'Use the secure link to download'} {selectedItems[0].name}.</p><label>Secure link<input value={createdShareLinks.secure} readOnly onFocus={(event) => event.target.select()} /></label>{createdShareLinks.direct && <label>Direct download link<input value={createdShareLinks.direct} readOnly onFocus={(event) => event.target.select()} /></label>}<div className="modal-actions"><button type="button" onClick={() => navigator.clipboard.writeText(createdShareLinks.secure)}>Copy secure</button>{createdShareLinks.direct && <button type="button" onClick={() => navigator.clipboard.writeText(createdShareLinks.direct)}>Copy direct</button>}<button className="confirm" onClick={() => setModal(null)}>Done</button></div></> : <form onSubmit={createShare}><p>Create download links for {selectedItems[0].name}.</p><label>Expires<select name="expiresIn" defaultValue="86400"><option value="3600">In 1 hour</option><option value="86400">In 1 day</option><option value="604800">In 7 days</option><option value="0">Never</option></select></label><label>Downloads<select name="maxDownloads" defaultValue="0"><option value="0">Unlimited</option><option value="1">1 download</option><option value="10">10 downloads</option><option value="100">100 downloads</option></select></label><DialogActions onClose={() => setModal(null)} label="Create links" /></form>}</Dialog>}
        {modal === 'downloadMode' && <Dialog title="Choose download mode" onClose={() => setModal(null)}>
            <p>Download {selectedItems.length} selected item{selectedItems.length === 1 ? '' : 's'} as a single archive, or queue every file individually (preserving the original folder structure where your browser supports it).</p>
            <label className="archive-format-option"><input type="radio" name="downloadMode" checked={downloadModeDraft === 'tar.gz'} onChange={() => setDownloadModeDraft('tar.gz')} /><span><strong>tar.gz archive</strong></span></label>
            <label className="archive-format-option"><input type="radio" name="downloadMode" checked={downloadModeDraft === 'zip'} onChange={() => setDownloadModeDraft('zip')} /><span><strong>zip archive</strong></span></label>
            <label className="archive-format-option"><input type="radio" name="downloadMode" checked={downloadModeDraft === 'queue'} onChange={() => setDownloadModeDraft('queue')} /><span><strong>Queue (one file at a time)</strong><small> Files are downloaded individually using the browser's download settings.</small></span></label>
            <div className="modal-actions">
                <button type="button" className="confirm" onClick={() => {
                    if (downloadModeDraft === 'queue') { setModal(null); void enqueueQueueDownload(selectedItems); return; }
                    setArchiveFormat(downloadModeDraft);
                    setModal(null);
                    void download(selectedItems, downloadModeDraft);
                }}>Start download</button>
                <button type="button" onClick={() => setModal(null)}>Cancel</button>
            </div>
        </Dialog>}
         {modal === 'shareLinks' && <Dialog title="Share Links" onClose={() => setModal(null)}><div className="share-links-dialog"><div className="share-links-toolbar"><p>Links created by {user.username}.</p><button type="button" onClick={loadShareLinks} disabled={shareLinksLoading}>{shareLinksLoading ? 'Refreshing...' : 'Refresh'}</button></div>{shareLinksLoading && !shareLinks.length ? <p className="muted">Loading share links...</p> : !shareLinks.length ? <p className="muted">No share links created yet.</p> : <div className="share-link-groups">{shareLinkGroups.map((group) => <section className="share-link-group" key={group.key}><div className="share-link-group-heading"><h3>{group.label}</h3><span>{group.links.length}</span>{group.key === 'revoked' && <button type="button" onClick={() => void Promise.all(group.links.map((link) => deleteRevokedShareLink(link.shareToken)))}>Clear all revoked</button>}{group.key === 'expired' && <button type="button" onClick={() => void Promise.all(group.links.map((link) => deleteExpiredShareLink(link.shareToken)))}>Clear all expired</button>}</div><div className="share-links-list">{group.links.map((link) => { const secureUrl = shareLinkUrl(link, 'secure'); const directUrl = shareLinkUrl(link, 'direct'); const status = shareLinkStatus(link); return <article className="share-link-card" key={link.shareToken}><div className="share-link-card-heading"><strong>{link.fileName}</strong><span className={`share-link-status ${status.toLowerCase()}`}>{status}</span></div><small>Location: {link.locationId || '--'} · Created: {formatDate(link.createdAt)}</small><small>Downloads: {link.downloadCount || 0}{link.maxDownloads > 0 ? ` / ${link.maxDownloads}` : ' / unlimited'} · Expires: {link.expiresAt ? formatDate(link.expiresAt) : 'never'}</small><label>Secure link<input readOnly value={secureUrl} onFocus={(event) => event.target.select()} /></label>{directUrl && <label>Direct download<input readOnly value={directUrl} onFocus={(event) => event.target.select()} /></label>}<div className="modal-actions">{status === 'Active' && <><button type="button" onClick={() => void copyShareLink(link, 'secure')}>Copy secure</button>{directUrl && <button type="button" onClick={() => void copyShareLink(link, 'direct')}>Copy direct</button>}<button type="button" className="danger" onClick={() => void revokeShareLink(link.shareToken)}>Revoke</button></>}{status === 'Revoked' && <button type="button" onClick={() => void deleteRevokedShareLink(link.shareToken)}>Clear revoked</button>}{status === 'Expired' && <button type="button" onClick={() => void deleteExpiredShareLink(link.shareToken)}>Clear expired</button>}</div></article>; })}</div></section>)}</div>}</div></Dialog>}
         {queueOpen && <div className="queue-panel"><div className="queue-panel-header"><strong>Transfer Queue ({queueItems.filter((item) => ['queued', 'running', 'retrying'].includes(item.status)).length} active)</strong><button onClick={() => setQueueOpen(false)}>×</button></div>{queueItems.length === 0 ? <p className="muted">No transfers in history.</p> : <><strong>Active</strong><ul className="queue-panel-list">{queueItems.filter((item) => ['queued', 'running', 'retrying', 'needs_user_action'].includes(item.status)).map(renderQueueItem)}</ul>{queueItems.some((item) => ['completed', 'failed', 'cancelled'].includes(item.status)) && <><strong>History</strong><ul className="queue-panel-list">{queueItems.filter((item) => ['completed', 'failed', 'cancelled'].includes(item.status)).map(renderQueueItem)}</ul></>}</>}{queueItems.some((item) => item.status === 'needs_user_action') && <button type="button" onClick={() => void clearQueueStatus('needs_user_action')}>Clear needs action</button>}{queueItems.some((item) => item.status === 'completed') && <button type="button" onClick={() => void clearQueueStatus('completed')}>Clear completed</button>}{queueItems.some((item) => item.status === 'failed') && <button type="button" onClick={() => void clearQueueStatus('failed')}>Clear failed</button>}{queueItems.some((item) => item.status === 'cancelled') && <button type="button" onClick={() => void clearQueueStatus('cancelled')}>Clear cancelled</button>}{queueItems.some((item) => ['completed', 'failed', 'cancelled', 'needs_user_action'].includes(item.status)) && <button type="button" onClick={() => void clearQueueHistory()}>Clear history</button>}</div>}
             {modal === 'ai' && <Dialog title="AI Log analysis" className="ai-analysis-modal" onClose={() => { if (['queued', 'running', 'cancelling'].includes(aiAnalysis?.status)) cancelAiAnalysis(); setModal(null); }}>
               {['queued', 'running', 'cancelling'].includes(aiAnalysis?.status) && <section className="ai-analysis-progress" role="status" aria-live="polite" aria-label="Local LLM analysis in progress">
                <div className="ai-analysis-visual" aria-hidden="true">
                  <span className="ai-analysis-ring ai-analysis-ring-outer" />
                  <span className="ai-analysis-ring ai-analysis-ring-inner" />
                  <span className="ai-analysis-core"><span /></span>
                  <span className="ai-analysis-node ai-analysis-node-one" />
                  <span className="ai-analysis-node ai-analysis-node-two" />
                  <span className="ai-analysis-node ai-analysis-node-three" />
                </div>
                <div className="ai-analysis-copy">
                   <div className="ai-analysis-eyebrow"><span className="ai-analysis-live-dot" />LOCAL LLM <span>·</span> {aiAnalysis.status === 'queued' ? 'QUEUED' : 'PROCESSING'}</div>
                   <h3>{aiAnalysis.status === 'queued' ? 'Waiting for the model' : 'Reading the file'}</h3>
                  <p className="ai-analysis-phase"><span className="ai-analysis-phase-marker" />{aiAnalysis.phase}</p>
                  <p className="ai-analysis-source" title={aiAnalysis.source}>Analyzing <strong>{aiAnalysis.source}</strong></p>
                  <div className="ai-analysis-scanline" aria-hidden="true"><span /></div>
                  <p className="ai-analysis-hint">The local model is working privately on this file. This can take a few minutes.</p>
                </div>
                 <button className="ai-analysis-cancel" type="button" onClick={cancelAiAnalysis} disabled={aiAnalysis.status === 'cancelling'}>{aiAnalysis.status === 'cancelling' ? 'Cancelling...' : 'Cancel analysis'}</button>
              </section>}
             {aiAnalysis?.status === 'error' && <div className="notice error-notice" role="alert"><strong>AI analysis failed</strong><p>{aiAnalysis.error}</p><button type="button" onClick={() => void analyzeSelectedFile()}>Retry</button></div>}
               {aiAnalysis?.status === 'complete' && <div className="ai-analysis-result" role="region" aria-label="AI analysis response"><p className="muted ai-analysis-result-meta">Source: {aiAnalysis.source} · Model: {aiAnalysis.metadata?.model || '--'}</p>{aiAnalysis.metadata?.coverage && <p className="muted ai-analysis-result-meta">Analyzed {aiAnalysis.metadata.coverage.analyzedEntries} entries · {aiAnalysis.metadata.coverage.analyzedChunks} chunks · {aiAnalysis.metadata.coverage.aggregationLevels} bounded summary level{aiAnalysis.metadata.coverage.aggregationLevels === 1 ? '' : 's'}</p>}{aiAnalysis.metadata?.coverage?.incomplete && <div className="notice error-notice"><strong>Analysis is incomplete</strong><p>Some source data was not included in the final report.</p></div>}<pre className="ai-analysis-response">{aiAnalysis.result}</pre><div className="modal-actions"><button type="button" className="confirm" onClick={() => setModal(null)}>Close</button></div></div>}
           </Dialog>}
     </div>;
};


const FolderTree = ({ node, currentPath, dragItems, dropTarget, onChooseDestination, onMore, onToggle, onNavigate, onDragOver, onDragLeave, onDrop }) => <div className="folder-tree"><div className={`tree-node ${currentPath === node.path ? 'active' : ''} ${dropTarget === node.path ? 'drop-target' : ''}`} onDragOver={(event) => onDragOver(event, node)} onDragLeave={onDragLeave} onDrop={(event) => onDrop(event, node)}><button className="tree-toggle" aria-label={`${node.expanded ? 'Collapse' : 'Expand'} ${node.name}`} onClick={() => onToggle(node)}>{node.expanded ? '−' : '+'}</button><button className="tree-folder" onClick={() => onChooseDestination ? onChooseDestination(node) : onNavigate(node.path)}><span className="folder-mini" />{node.name}</button>{dragItems.length > 0 && dropTarget === node.path && <span className="drop-label">Move here</span>}</div>{node.expanded && <div className="tree-children">{node.loaded ? node.children.map((child) => <FolderTree key={child.path} node={child} currentPath={currentPath} dragItems={dragItems} dropTarget={dropTarget} onChooseDestination={onChooseDestination} onMore={onMore} onToggle={onToggle} onNavigate={onNavigate} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} />) : <span className="tree-loading">Loading folders...</span>}{node.nextOffset > 0 && <button className="tree-folder" onClick={() => onMore(node)}>Load more folders</button>}</div>}</div>;

const Dialog = ({ title, className = '', onClose, children }) => <div className="modal-cover" onMouseDown={onClose}><div className={`modal ${className}`.trim()} onMouseDown={(event) => event.stopPropagation()}><h2>{title}</h2>{children}</div></div>;
const DialogActions = ({ onClose, label }) => <div className="modal-actions"><button type="button" onClick={onClose}>Cancel</button><button className="confirm" type="submit">{label}</button></div>;

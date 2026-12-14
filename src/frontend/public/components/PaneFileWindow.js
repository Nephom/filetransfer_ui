import React from 'react';
import { formatPaneSize, paneItemKey } from './pane-workspace-utils.js';

export default function PaneFileWindow({ window: pane, location, active, selectedItems, onFocus, onClose, onMinimize, onToggleMaximize, onAction, onModeChange, onSortChange, onQueryChange, onLoadFiles, onChoose, onDrop, onMove, onContextMenu }) {
    const run = (action) => { void onAction(pane.id, action); };
    const dragRef = React.useRef(null);
    const onTitlePointerDown = (event) => {
        if (event.target.closest('button')) return;
        if (dragRef.current) return;
        const windowElement = event.currentTarget.closest('.pane-window');
        const layer = windowElement?.parentElement;
        if (!windowElement || !layer) return;
        event.preventDefault();
        onFocus(pane.id);
        const windowRect = windowElement.getBoundingClientRect();
        const layerRect = layer.getBoundingClientRect();
        dragRef.current = { pointerId: event.pointerId, offsetX: event.clientX - windowRect.left, offsetY: event.clientY - windowRect.top, layerRect };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const onTitlePointerMove = (event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const windowElement = event.currentTarget.closest('.pane-window');
        if (!windowElement) return;
        const left = Math.max(0, Math.min(drag.layerRect.width - windowElement.offsetWidth, event.clientX - drag.layerRect.left - drag.offsetX));
        const top = Math.max(0, Math.min(drag.layerRect.height - windowElement.offsetHeight, event.clientY - drag.layerRect.top - drag.offsetY));
        onMove(pane.id, left, top);
    };
    const onTitlePointerUp = (event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        dragRef.current = null;
    };
    React.useEffect(() => () => { dragRef.current = null; }, []);
    const maximizeLabel = pane.maximized ? 'Restore window' : 'Maximize window';
    const sortKey = pane.sortKey || 'name';
    const sortDirection = pane.sortDirection === 'desc' ? 'desc' : 'asc';
    const sortColumns = { name: 'Name', modified: 'Modified', type: 'Type', size: 'Size' };
    const headerSort = (key) => onSortChange(pane.id, key, sortKey === key && sortDirection === 'asc' ? 'desc' : 'asc');
    const sortIndicator = (key) => sortKey === key ? (sortDirection === 'asc' ? ' ▲' : ' ▼') : '';
    return <article data-window-id={pane.id} className={`pane-window ${active ? 'is-active' : ''} ${pane.minimized ? 'is-minimized' : ''} ${pane.maximized ? 'is-maximized' : ''}`} style={{ zIndex: pane.z, ...(pane.position ? { left: `${pane.position.left}px`, top: `${pane.position.top}px` } : {}) }} onPointerDown={() => onFocus(pane.id)} onContextMenu={(event) => onContextMenu(event, pane.id)}>
        <header className="pane-window-titlebar" onPointerDown={onTitlePointerDown} onPointerMove={onTitlePointerMove} onPointerUp={onTitlePointerUp}>
            <div><span className="folder-icon" aria-hidden="true">▰</span><strong>{location?.displayName || pane.locationId}</strong><small>{active ? 'ACTIVE' : 'Remote API'}</small></div>
            <span className="pane-window-controls"><button type="button" className="pane-window-minimize" onClick={() => onMinimize(pane.id)} aria-label="Minimize window" title="Minimize window">−</button><button type="button" className="pane-window-maximize" onClick={() => onToggleMaximize(pane.id)} aria-label={maximizeLabel} title={maximizeLabel}>{pane.maximized ? '❐' : '□'}</button><button type="button" className="pane-window-close" onClick={() => onClose(pane.id)} aria-label="Close window" title="Close window">×</button></span>
        </header>
        <div className="pane-window-toolbar"><span className="pane-view-switch"><button type="button" className={pane.mode === 'details' ? 'active' : ''} onClick={() => onModeChange(pane.id, 'details')}>Details</button><button type="button" className={pane.mode === 'grid' ? 'active' : ''} onClick={() => onModeChange(pane.id, 'grid')}>Grid</button></span><span className="sort-control pane-sort-control">Sort<select value={sortKey} onChange={(event) => onSortChange(pane.id, event.target.value, sortDirection)} aria-label="Sort files"><option value="name">Name</option><option value="modified">Modified</option><option value="type">Type</option><option value="size">Size</option></select><button type="button" onClick={() => onSortChange(pane.id, sortKey, sortDirection === 'asc' ? 'desc' : 'asc')} aria-label={`Sort ${sortDirection === 'asc' ? 'descending' : 'ascending'}`}>{sortDirection === 'asc' ? 'Ascending' : 'Descending'}</button></span></div>
        <div className="pane-window-navigation"><button type="button" onClick={() => onLoadFiles(pane.id, pane.path.split('/').slice(0, -1).join('/'))} disabled={!pane.path}>↑</button><span>/{pane.path}</span><input value={pane.query} placeholder="Search this directory" onChange={(event) => onQueryChange(pane.id, event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') onLoadFiles(pane.id, pane.path, pane.query.trim()); if (event.key === 'Escape') onLoadFiles(pane.id, pane.path); }} /></div>
        {pane.error && <div className="pane-error" role="alert">{pane.error}</div>}
        <div className={`pane-files ${pane.mode}`} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = Array.from(event.dataTransfer.types || []).includes('Files') ? 'copy' : 'move'; }} onDrop={(event) => onDrop(event, pane.id)}>
            {pane.loading ? <div className="pane-empty">Loading files...</div> : !pane.files.length ? <div className="pane-empty">This folder is empty.</div> : pane.mode === 'grid' ? pane.files.map((file) => <button type="button" draggable key={paneItemKey(file)} className={`pane-file-tile ${pane.selected.includes(paneItemKey(file)) ? 'selected' : ''}`} onClick={(event) => onChoose(pane.id, paneItemKey(file), event)} onDoubleClick={() => file.isDirectory && onLoadFiles(pane.id, file.path)} onDragStart={(event) => event.dataTransfer.setData('application/x-pane-file', JSON.stringify({ windowId: pane.id, key: paneItemKey(file) }))}><span className="pane-file-icon">{file.isDirectory ? '▰' : '▱'}</span><strong>{file.name}</strong><small>{file.isDirectory ? 'Folder' : formatPaneSize(file.size)}</small></button>) : <table><thead><tr><th><button type="button" className="pane-sort-header" onClick={() => headerSort('name')}>Name{sortIndicator('name')}</button></th><th><button type="button" className="pane-sort-header" onClick={() => headerSort('modified')}>Modified{sortIndicator('modified')}</button></th><th><button type="button" className="pane-sort-header" onClick={() => headerSort('type')}>Type{sortIndicator('type')}</button></th><th><button type="button" className="pane-sort-header" onClick={() => headerSort('size')}>Size{sortIndicator('size')}</button></th></tr></thead><tbody>{pane.files.map((file) => <tr draggable key={paneItemKey(file)} className={pane.selected.includes(paneItemKey(file)) ? 'selected' : ''} onClick={(event) => onChoose(pane.id, paneItemKey(file), event)} onDoubleClick={() => file.isDirectory && onLoadFiles(pane.id, file.path)} onDragStart={(event) => event.dataTransfer.setData('application/x-pane-file', JSON.stringify({ windowId: pane.id, key: paneItemKey(file) }))}><td><span className="pane-file-icon">{file.isDirectory ? '▰' : '▱'}</span>{file.name}</td><td>{file.modified ? new Date(file.modified).toLocaleString() : '--'}</td><td>{file.isDirectory ? 'Folder' : 'File'}</td><td>{file.isDirectory ? '--' : formatPaneSize(file.size)}</td></tr>)}</tbody></table>}
        </div>
    </article>;
}

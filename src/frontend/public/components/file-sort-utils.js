// Shared file sorting used by the Classical browser and the Pane workspace so
// both styles order files identically. Mirrors src/backend/utils/file-sorting.js.
export const fileTimestamp = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) return numeric;
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
};

export const compareFileNames = (left, right) => String(left || '').localeCompare(String(right || ''), undefined, { numeric: true, sensitivity: 'base' });

// Type sorting: directories always sort first (independent of asc/desc);
// files are grouped by lower-cased extension, extension-less files last.
export const fileType = (item) => {
    if (item?.isDirectory) return '\u0000dir';
    const name = String(item?.name || '');
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '\uffff';
};

export const compareFiles = (left, right, key = 'name', direction = 'asc', directoriesFirst = false) => {
    if (directoriesFirst && Boolean(left?.isDirectory) !== Boolean(right?.isDirectory)) return left?.isDirectory ? -1 : 1;
    let result;
    if (key === 'type') {
        const leftDir = Boolean(left?.isDirectory);
        const rightDir = Boolean(right?.isDirectory);
        if (leftDir !== rightDir) return leftDir ? -1 : 1;
        result = compareFileNames(fileType(left), fileType(right));
    } else if (key === 'modified') {
        result = fileTimestamp(left?.modified) - fileTimestamp(right?.modified);
    } else if (key === 'size') {
        result = (Number(left?.size) || 0) - (Number(right?.size) || 0);
    } else {
        result = compareFileNames(left?.name, right?.name);
    }
    if (!result) result = compareFileNames(left?.name, right?.name) || String(left?.path || '').localeCompare(String(right?.path || ''));
    return direction === 'desc' ? -result : result;
};

export const sortFiles = (items, key = 'name', direction = 'asc', directoriesFirst = key === 'directory') =>
    [...(Array.isArray(items) ? items : [])].sort((left, right) => compareFiles(left, right, key, direction, directoriesFirst));
// An unpaged response from an older server is a complete listing.
export async function readDirectory({ path, sort, order, headers, signal, offset = 0, folders = false, all = false }) {
    const files = [];
    let next = offset;
    do {
        const params = new URLSearchParams({ path, sort, order, offset: String(next), limit: '500' });
        if (folders) params.set('directoriesOnly', 'true');
        const response = await fetch(`/api/files?${params}`, { headers, signal, cache: 'no-store' });
        if (!response.ok) throw new Error('Unable to load this folder.');
        const data = await response.json();
        const page = data.pagination;
        if (!Array.isArray(data.files) || (page && (page.offset !== next || (page.hasMore && !data.files.length)))) {
            throw new Error('Invalid directory page. Refresh this folder.');
        }
        for (const file of data.files) if (file?.name) files.push(file);
        next += data.files.length;
        if (!all || !page?.hasMore) {
            return { files, path: data.currentPath ?? path, nextOffset: page?.hasMore ? next : 0, total: page?.total ?? files.length };
        }
    } while (all);
}

export function appendPage(current, incoming) {
    const seen = new Set(current.map(file => file.path));
    return current.concat(incoming.filter(file => !seen.has(file.path)));
}

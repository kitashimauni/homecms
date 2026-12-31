// Render from the site's server-derived state. All file paths are plain text.
export function renderPendingDeletions(container, paths, { onPublish, onRestore, onRetry, requiresSync = () => false, error } = {}) {
    if (!container || (!paths.length && !error)) return;
    const details = document.createElement("details");
    details.open = true;
    details.style.marginBottom = "10px";
    const summary = document.createElement("summary");
    summary.textContent = "本番反映待ちの削除";
    summary.style.cssText = "cursor:pointer;padding:10px;background:#333;color:#e2c08d;font-weight:bold";
    details.append(summary);
    if (error) {
        const warning = document.createElement("p");
        warning.textContent = "削除待ち一覧を取得できませんでした。";
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "action-btn secondary";
        retry.textContent = "再取得";
        retry.onclick = onRetry;
        details.append(warning, retry);
    }
    for (const path of paths) {
        const row = document.createElement("div");
        row.className = "file-item";
        const label = document.createElement("div");
        label.style.overflowWrap = "anywhere";
        label.textContent = path;
        if (requiresSync(path)) {
            const warning = document.createElement("p");
            warning.textContent = "本番に反映済み・ローカルは要同期。再公開・復元せず、未公開変更を退避して Git Sync を実行してください。";
            row.append(label, warning);
            details.append(row);
            continue;
        }
        const publish = document.createElement("button");
        publish.type = "button";
        publish.className = "action-btn";
        publish.textContent = "削除を公開";
        const restore = document.createElement("button");
        restore.type = "button";
        restore.className = "action-btn secondary";
        restore.textContent = "HEAD版を復元";
        const run = async operation => {
            publish.disabled = restore.disabled = true;
            try {
                await operation?.(path);
            } finally {
                publish.disabled = restore.disabled = false;
            }
        };
        publish.onclick = () => run(onPublish);
        restore.onclick = () => run(onRestore);
        row.append(label, publish, restore);
        details.append(row);
    }
    container.prepend(details);
}

// Remember remote-success/local-failure warnings across tab reloads. The
// server's Git state, not this browser storage, determines pending deletions.
export function createPendingDeletionSyncWarnings(storage) {
    const key = "homecms:pending-deletion-sync";
    let entries = [];
    try {
        storage ??= window.sessionStorage;
        const saved = JSON.parse(storage?.getItem(key) || "[]");
        if (Array.isArray(saved)) entries = saved.filter(pair => Array.isArray(pair) && pair.length === 2);
    } catch (_) { /* in-memory fallback */ }
    const persist = () => {
        try { storage?.setItem(key, JSON.stringify(entries)); } catch (_) { /* in-memory fallback */ }
    };
    const has = (site, path) => entries.some(pair => pair[0] === site && pair[1] === path);
    return {
        has,
        mark(site, path) {
            if (!has(site, path)) entries.push([site, path]);
            persist();
        },
        clearSite(site) {
            entries = entries.filter(pair => pair[0] !== site);
            persist();
        },
    };
}

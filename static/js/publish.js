export const PUBLISH_MODE_PREVIEW = 'preview';
export const PUBLISH_MODE_DIRECT = 'direct';

const STATUS_LABELS = {
    queued: '待機中',
    building: 'ビルド中',
    ready: '確認可能',
    failed: '失敗',
    stale: '更新が必要',
};

export function getPublishMode({ deploymentEnabled = false, deploymentStatus = null } = {}) {
    return deploymentEnabled && deploymentStatus === 'ready'
        ? PUBLISH_MODE_PREVIEW
        : PUBLISH_MODE_DIRECT;
}

export function publishStatusLabel(status) {
    return STATUS_LABELS[status] || '未作成';
}

export function publishMethod(config) {
    return config?._cms?.publish?.mode === 'direct' ? 'direct' : 'pull_request';
}

export function publishConfirmationMessage({
    deploymentEnabled = false, deploymentStatus = null, method = 'pull_request',
    siteID, path, branch, previewCommit, deleted, paths,
} = {}) {
    const reviewed = getPublishMode({ deploymentEnabled, deploymentStatus }) === PUBLISH_MODE_PREVIEW;
    const source = reviewed
        ? `確認済みのデプロイプレビュー${previewCommit ? " (" + previewCommit + ")" : ""}`
        : deleted ? 'ローカルで削除した記事（本番からも削除）' : '現在の編集内容';
    return [
        method === 'direct' ? 'PR を作成せず本番ブランチに直接 push します。' : '本番ブランチへの PR を作成します。',
        `サイト　${siteID}`,
        `対象ブランチ　${branch || "サイト既定の本番ブランチ"}`,
        `記事　${path}`,
        `公開元　${source}`,
        !reviewed && deploymentEnabled && `Deployment Preview は${publishStatusLabel(deploymentStatus)}です。`,
        paths && `変更ファイル（${paths.length} 件）`,
        paths?.map(file => "・" + JSON.stringify(file)).join("\n"),
        paths ? '公開対象の差分（ローカル HEAD との比較）' : '対象には関連メディアの変更も含まれます。以下の差分はローカル HEAD に対する記事のみです。',
    ].filter(Boolean).join("\n");
}

export function publishResultMessage(data) {
    if (data.publish_method !== 'direct') return 'PR を作成しました。';
    return [
        data.already_published ? '変更は本番ブランチに反映済みです。' : '本番ブランチへの push が完了しました。',
        data.commit_sha && `コミット　${data.commit_sha}`,
        '外部デプロイの完了は確認していません。',
        data.local_sync_required && 'ローカルの同期が必要です。再度 Publish せず、未公開の変更を退避してから Git Sync を実行してください。',
    ].filter(Boolean).join("\n");
}

// Render untrusted file contents as text. A native modal keeps the editor
// inert while users inspect the complete diff, including long articles.
export function publishDialog({ title, message, diff, action, url }) {
    const dialog = document.createElement("dialog");
    dialog.style.cssText = "max-width:min(90vw,52rem);max-height:85vh;overflow:auto;overflow-wrap:anywhere";
    const heading = document.createElement("h2");
    heading.textContent = title;
    dialog.setAttribute("aria-label", title);
    const details = document.createElement("p");
    details.style.whiteSpace = "pre-wrap";
    details.textContent = message;
    dialog.append(heading, details);
    if (diff !== undefined) {
        const changes = document.createElement("pre");
        changes.style.cssText = "max-height:40vh;overflow:auto;white-space:pre-wrap";
        changes.textContent = diff || '差分はありません。';
        dialog.append(changes);
    }
    if (url) {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = url;
        dialog.append(link, document.createElement("hr"));
    }
    const cancel = document.createElement("button");
    cancel.textContent = action ? "キャンセル" : "閉じる";
    cancel.autofocus = true;
    cancel.onclick = () => dialog.close("cancel");
    dialog.append(cancel);
    if (action) {
        const accept = document.createElement("button");
        accept.textContent = action;
        accept.onclick = () => dialog.close("publish");
        dialog.append(accept);
    }
    document.body.append(dialog);
    return new Promise(resolve => {
        dialog.onclose = () => {
            dialog.remove();
            resolve(dialog.returnValue === "publish");
        };
        dialog.showModal();
    });
}

// Both publication methods use the server's plan rather than an independent
// article diff. The same tree and preview SHA are passed back on confirmation.
export async function confirmAndPublish({
    path, draftID, siteID, options, api, runMutation, isCurrent, unchanged,
    onPushStart, dialog = publishDialog,
}) {
    const mode = getPublishMode(options);
    const plan = await api.getPublishChanges(path, siteID, { ...options, draftID, mode });
    if (!isCurrent()) return { status: "interrupted" };
    if (!unchanged()) return { status: "changed" };
    const direct = options.method === "direct";
    const accepted = await dialog({
        title: options.deleted ? '削除を本番にも反映しますか？' : '公開内容の確認',
        message: publishConfirmationMessage({ ...options, paths: plan.paths }),
        diff: plan.diff,
        action: direct ? (options.deleted ? '本番から削除する' : '本番に直接 push') : 'PR を作成',
    });
    if (!accepted || !isCurrent()) return { status: "interrupted" };
    if (!unchanged()) return { status: "changed" };
    onPushStart?.();
    const data = await runMutation(() => api.runPublish(path, draftID, siteID, mode, { ...options, expectedTree: plan.tree }));
    if (data.status !== 'ok') throw new Error("公開結果を確認できませんでした。");
    return { status: "ok", data };
}

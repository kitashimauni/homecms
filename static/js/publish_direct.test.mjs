import assert from "node:assert/strict";
import { it } from "node:test";
import {
    getPublishMode, publishConfirmationMessage, publishDialog, publishMethod, publishResultMessage,
} from "./publish.js";

it("requires explicit site opt-in, independent of the selected source", () => {
    assert.equal(publishMethod(null), "pull_request");
    assert.equal(publishMethod({ _cms: { publish: { mode: "invalid" } } }), "pull_request");
    for (const method of ["direct", "pull_request"]) {
        for (const deploymentStatus of ["ready", "stale"]) {
            const options = {
                method, deploymentEnabled: true, deploymentStatus, siteID: "blog",
                branch: "production", path: "post.md", previewCommit: "abc123",
            };
            assert.equal(publishMethod({ _cms: { publish: { mode: method } } }), method);
            assert.equal(getPublishMode(options), deploymentStatus === "ready" ? "preview" : "direct");
            const message = publishConfirmationMessage(options);
            for (const value of ["blog", "production", "post.md"]) assert.ok(message.includes(value));
            assert.ok(message.includes(method === "direct" ? "直接 push" : "PR を作成"));
            assert.ok(message.includes(deploymentStatus === "ready" ? "abc123" : "現在の編集内容"));
        }
    }
});

it("does not confuse successful push, pending local sync and external deployment", () => {
    const result = publishResultMessage({
        publish_method: "direct", commit_sha: "abc123", already_published: true, local_sync_required: true,
    });
    assert.match(result, /反映済み/);
    assert.match(result, /abc123/);
    assert.match(result, /Git Sync/);
    assert.match(result, /完了は確認していません/);
    assert.match(publishResultMessage({}), /PR/);
});

it("requires explicit consent to publish a deletion and renders diff as plain text", async t => {
    let dialog;
    const previous = globalThis.document;
    t.after(() => { globalThis.document = previous; });
    globalThis.document = {
        body: { append(node) { dialog = node; } },
        createElement: tag => ({
            tag, children: [], style: {}, append(...nodes) { this.children.push(...nodes); },
            setAttribute() {}, showModal() {}, remove() {},
            close(value) { this.returnValue = value; this.onclose(); },
        }),
    };
    const message = publishConfirmationMessage({ method: "direct", deleted: true, path: "article.md", paths: ["article.md", "assets/<img>.jpg"] });
    assert.match(message, /本番からも削除/);
    assert.match(message, /変更ファイル（2 件）/);
    assert.ok(message.includes("assets/<img>.jpg"));
    for (const accept of [false, true]) {
        const result = publishDialog({ title: "Delete", message, action: "Publish", diff: "-<img>" });
        assert.equal(dialog.children.find(node => node.tag === "pre").textContent, "-<img>");
        const [cancel, submit] = dialog.children.filter(node => node.tag === "button");
        assert.ok(cancel.autofocus);
        (accept ? submit : cancel).onclick();
        assert.equal(await result, accept);
    }
});

it("posts the confirmed policy and sends a reviewed SHA only for the preview source", async t => {
    const previous = { window: globalThis.window, fetch: globalThis.fetch };
    t.after(() => Object.assign(globalThis, previous));
    globalThis.window = { localStorage: { getItem: () => "" }, location: { origin: "https://cms.test" } };
    const requests = [];
    globalThis.fetch = async (url, options) => {
        if (url.endsWith("csrf-token")) return { ok: true, json: async () => ({ csrf_token: "token" }) };
        requests.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ status: "ok" }) };
    };
    const api = await import("./api.js");
    const options = { method: "direct", branch: "production", previewCommit: "abc123", expectedTree: "a".repeat(40) };
    await api.runPublish("a.md", "draft", "blog", "direct", { ...options, deleted: true });
    await api.runPublish("a.md", "draft", "blog", "preview", options);
    assert.deepEqual(requests[0], {
        path: "a.md", draft_id: "draft", mode: "direct", deleted: true,
        publish_method: "direct", publish_branch: "production", publish_tree: "a".repeat(40),
    });
    assert.equal(requests[1].preview_commit_sha, "abc123");
    assert.equal(requests[1].deleted, undefined);
});


it("checks the direct file list in the selected site and rejects incomplete plans", async t => {
    const previous = { window: globalThis.window, fetch: globalThis.fetch };
    t.after(() => Object.assign(globalThis, previous));
    globalThis.window = { localStorage: { getItem: () => "" }, location: { origin: "https://cms.test" } };
    const api = await import("./api.js?changes");
    const tree = "a".repeat(40);
    let result = { paths: ["content/a.md", "img/photo.jpg"], tree, diff: "diff --git ..." };
    globalThis.fetch = async (url, options) => {
        if (url.endsWith("csrf-token")) return { ok: true, json: async () => ({ csrf_token: "token" }) };
        assert.equal(url, "/admin/api/publish/changes?site=blog");
        assert.equal(options.method, "POST");
        assert.equal(options.headers["X-CSRF-Token"], "token");
        assert.equal(options.headers["X-CMS-Site"], "blog");
        assert.deepEqual(JSON.parse(options.body), { path: "a.md" });
        return { ok: !!result, status: result ? 200 : 409, json: async () => result };
    };
    assert.deepEqual(await api.getPublishChanges("a.md", "blog"), result);
    result = { paths: [], tree, diff: "diff --git ..." };
    assert.deepEqual(await api.getPublishChanges("a.md", "blog"), result);
    result = { paths: [null] };
    await assert.rejects(api.getPublishChanges("a.md", "blog"), /不正/);
    result = null;
    await assert.rejects(api.getPublishChanges("a.md", "blog"), { status: 409 });
});

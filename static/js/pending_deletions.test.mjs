import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPendingDeletions, createPendingDeletionSyncWarnings } from "./pending_deletions.js";
import { confirmAndPublish } from "./publish.js";

const tree = "d".repeat(40);
const sha = "a".repeat(40);
function fakeElement(tag) {
    return {
        tag, children: [], style: {}, append(...nodes) { this.children.push(...nodes); },
        prepend(...nodes) { this.children.unshift(...nodes); },
        setAttribute() {}, showModal() {}, remove() {},
        close(value) { this.returnValue = value; this.onclose(); },
    };
}
function mockBrowser(t) {
    const previous = { window: globalThis.window, fetch: globalThis.fetch, document: globalThis.document };
    t.after(() => Object.assign(globalThis, previous));
    globalThis.window = {
        localStorage: { getItem: () => "" },
        location: { origin: "https://cms.test" },
    };
    let modal;
    globalThis.document = {
        body: { append(node) { modal = node; } },
        createElement: fakeElement,
    };
    const tapDialog = async text => {
        for (let i = 0; i < 100 && !modal; i++) await new Promise(resolve => setImmediate(resolve));
        const current = modal;
        modal = undefined;
        assert.ok(current, "confirmation dialog appeared");
        assert.equal(current.children.find(node => node.tag === "pre").textContent, "snapshot diff");
        const button = current.children.find(node => node.textContent === text);
        assert.ok(button, text);
        button.onclick();
    };
    return tapDialog;
}

test("pending row remains after cancel and failed push; reloading enables retry or guarded restore", async t => {
    const tapDialog = mockBrowser(t);
    // Server, rather than client storage, owns the pending list.
    const pending = new Set(["article.md", "restore[1].md"]);
    let rejectPush = true;
    let planFail = false;
    const actions = [];
    globalThis.fetch = async (url, options = {}) => {
        if (url.endsWith("csrf-token")) return { ok: true, json: async () => ({ csrf_token: "token" }) };
        const route = new URL(url, "https://cms.test");
        assert.equal(route.searchParams.get("site"), "blog");
        assert.equal(options.headers["X-CMS-Site"], "blog");
        const body = options.body ? JSON.parse(options.body) : undefined;
        const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
        if (route.pathname.endsWith("/pending-deletions")) return reply({ paths: [...pending] });
        if (route.pathname.endsWith("/publish/changes")) {
            assert.deepEqual(body, {
                path: "article.md", draft_id: "draft", mode: "direct", publish_method: "direct",
                publish_branch: "production", deleted: true,
            });
            actions.push("plan");
            if (planFail) return reply({ message: "plan failed" }, 409);
            return reply({ paths: ["content/article.md"], diff: "snapshot diff", tree });
        }
        if (route.pathname.endsWith("/publish")) {
            assert.equal(body.publish_tree, tree);
            assert.equal(body.deleted, true);
            actions.push("publish");
            if (rejectPush) return reply({ message: "rejected" }, 502);
            pending.delete(body.path);
            return reply({ status: "ok", publish_method: "direct", local_sync_required: false });
        }
        if (route.pathname.endsWith("/article/reset")) {
            assert.deepEqual(body, { path: "restore[1].md", require_missing: true });
            pending.delete(body.path);
            actions.push("restore");
            return reply({ status: "restored" });
        }
        assert.fail(url);
    };
    const renderRows = async api => {
        const container = fakeElement("list");
        const paths = await api.fetchPendingArticleDeletions("blog");
        renderPendingDeletions(container, paths, {
            onPublish: path => confirmAndPublish({
                path, draftID: "draft", siteID: "blog", api,
                options: { method: "direct", branch: "production", siteID: "blog", path, deleted: true },
                runMutation: operation => operation(), isCurrent: () => true, unchanged: () => true,
            }),
            onRestore: path => api.resetArticle(path, "blog", false, true),
        });
        return container.children[0]?.children?.slice(1) || [];
    };
    let api = await import("./api.js?pending-first");
    let rows = await renderRows(api);
    let click = rows[0].children[1].onclick();
    await tapDialog("キャンセル");
    await click;
    assert.deepEqual(actions, ["plan"]);
    rows = await renderRows(api);
    assert.equal(rows.length, 2);
    planFail = true;
    await assert.rejects(rows[0].children[1].onclick(), { status: 409 });
    assert.equal(rows[0].children[1].disabled, false);
    planFail = false;
    click = rows[0].children[1].onclick();
    const rejection = assert.rejects(click, { status: 502 });
    await tapDialog("本番から削除する");
    await rejection;
    // Reload the module with no saved pending state and retry from its rows.
    api = await import("./api.js?pending-reload");
    rows = await renderRows(api);
    assert.equal(rows.length, 2);
    rejectPush = false;
    click = rows[0].children[1].onclick();
    await tapDialog("本番から削除する");
    await click;
    rows = await renderRows(api);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].children[0].textContent, "restore[1].md");
    await rows[0].children[2].onclick();
    assert.equal((await renderRows(api)).length, 0);
    assert.deepEqual(actions, ["plan", "plan", "plan", "publish", "plan", "publish", "restore"]);
});

test("PR confirmation posts the same reviewed SHA and tree, and switching scope aborts", async t => {
    const tapDialog = mockBrowser(t);
    const requests = [];
    globalThis.fetch = async (url, options) => {
        if (url.endsWith("csrf-token")) return { ok: true, json: async () => ({ csrf_token: "token" }) };
        const body = JSON.parse(options.body);
        requests.push(body);
        return { ok: true, json: async () => url.includes("/changes?")
            ? { paths: ["content/article.md"], diff: "snapshot diff", tree }
            : { status: "ok", publish_method: "pull_request" } };
    };
    const api = await import("./api.js?publish-pr");
    let current = true;
    const start = (preview = true) => confirmAndPublish({
        path: "article.md", draftID: "draft", siteID: "blog", api,
        options: {
            method: "pull_request", branch: "production", siteID: "blog", path: "article.md",
            deploymentEnabled: preview, deploymentStatus: "ready", previewCommit: sha,
        },
        runMutation: operation => operation(), isCurrent: () => current, unchanged: () => current,
    });
    let operation = start();
    await tapDialog("PR を作成");
    assert.equal((await operation).status, "ok");
    assert.equal(requests[0].preview_commit_sha, sha);
    assert.equal(requests[1].preview_commit_sha, sha);
    assert.equal(requests[1].publish_tree, tree);
    operation = start(false);
    await tapDialog("PR を作成");
    assert.equal((await operation).status, "ok");
    assert.equal(requests[2].mode, "direct");
    assert.equal(requests[2].preview_commit_sha, undefined);
    assert.equal(requests[3].publish_tree, tree);
    operation = start();
    current = false;
    // Site switch before plan returns must prevent both confirmation and push.
    assert.equal((await operation).status, "interrupted");
    assert.equal(requests.length, 5);
});

test("partial success warning persists across reload and suppresses mutations until sync", t => {
    mockBrowser(t);
    const map = new Map();
    const storage = { getItem: key => map.get(key), setItem: (key, value) => map.set(key, value) };
    let warnings = createPendingDeletionSyncWarnings(storage);
    warnings.mark("blog", "article.md");
    warnings = createPendingDeletionSyncWarnings(storage);
    const row = fakeElement("list");
    renderPendingDeletions(row, ["article.md"], { requiresSync: path => warnings.has("blog", path) });
    assert.equal(row.children[0].children[1].children.filter(node => node.tag === "button").length, 0);
    assert.equal(warnings.has("other", "article.md"), false);
    warnings.clearSite("blog");
    assert.equal(warnings.has("blog", "article.md"), false);
});

test("local deletion stays pinned to the selected site during asynchronous CSRF retrieval", async t => {
    mockBrowser(t);
    const stored = new Map();
    window.localStorage = {
        getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value),
        removeItem: key => stored.delete(key),
    };
    let release;
    const csrf = new Promise(resolve => { release = resolve; });
    const requests = [];
    globalThis.fetch = async (url, options) => {
        if (url.endsWith("csrf-token")) {
            await csrf;
            return { ok: true, json: async () => ({ csrf_token: "token" }) };
        }
        requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ status: "deleted" }) };
    };
    const api = await import("./api.js?delete-scope");
    api.setCurrentSite("blog");
    const deletion = api.deleteArticle("article.md", "revision", "blog");
    api.setCurrentSite("other");
    release();
    await deletion;
    assert.equal(requests[0].url, "/admin/api/delete?site=blog");
    assert.equal(requests[0].headers["X-CMS-Site"], "blog");
    assert.deepEqual(requests[0].body, { path: "article.md", base_revision: "revision" });
});

import assert from "node:assert/strict";
import { it } from "node:test";
import { createLocalPreviewQueue } from "./local_preview_queue.js";

it("keeps only the latest snapshot while a slow update fails and drains it before cleanup", async () => {
    const queue = createLocalPreviewQueue();
    const calls = [];
    let rejectFirst;
    let finishLast;
    const first = queue.enqueue(() => new Promise((_, reject) => {
        calls.push(0);
        rejectFirst = reject;
    }));
    const writes = Array.from({ length: 100 }, (_, i) => queue.enqueue(() =>
        new Promise(resolve => {
            calls.push(i + 1);
            finishLast = resolve;
        })
    ));
    const drained = queue.drain().then(() => calls.push("cleanup"));
    assert.deepEqual(calls, [0]);
    rejectFirst(new Error("slow API"));
    await assert.rejects(first, /slow API/);
    assert.deepEqual(calls, [0, 100]);
    finishLast("latest");
    await drained;
    assert.deepEqual(calls, [0, 100, "cleanup"]);
    assert.deepEqual(await Promise.all(writes), [...Array(99).fill(null), "latest"]);
});

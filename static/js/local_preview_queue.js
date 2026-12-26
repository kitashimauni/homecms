// One writer per editor. Superseded snapshots resolve with null and release
// their payload immediately. A failed active write never strands the next one.
export function createLocalPreviewQueue() {
    let active = null;
    let pending = null;

    async function run(job) {
        active = job;
        try {
            job.resolve(await job.send());
        } catch (error) {
            job.reject(error);
        } finally {
            active = null;
            if (pending) {
                const next = pending;
                pending = null;
                run(next);
            }
        }
    }

    return {
        enqueue(send) {
            let resolve, reject;
            const promise = new Promise((ok, fail) => {
                resolve = ok;
                reject = fail;
            });
            const job = { send, promise, resolve, reject };
            if (active) {
                pending?.resolve(null);
                pending = job;
            } else {
                run(job);
            }
            return promise;
        },
        async drain() {
            while (active) await Promise.allSettled([active.promise]);
        },
    };
}

// Cancel backoff immediately when superseded, but let an already dispatched
// request settle so destructive operations drain writes in order.
export async function sendPreviewSnapshot(send, signal, timeoutMs = 30000) {
    for (let attempt = 0; !signal.aborted; attempt++) {
        const request = new AbortController();
        const timer = setTimeout(() => request.abort(), timeoutMs);
        let delay;
        try {
            return await send(request.signal);
        } catch (error) {
            if (signal.aborted) return null;
            if (![429, 503].includes(error.status) || attempt >= 2) throw error;
            const retryAfter = error.retryAfter?.trim();
            const minimum = /^\d+$/.test(retryAfter)
                ? Number(retryAfter) * 1000
                : Date.parse(retryAfter) - Date.now();
            delay = Math.max(250 * 3 ** attempt, minimum || 0);
            // A longer server cooldown is respected by not retrying at all.
            if (delay > 5000) throw error;
        } finally {
            clearTimeout(timer);
        }
        await new Promise(resolve => {
            const wake = () => {
                clearTimeout(wait);
                signal.removeEventListener("abort", wake);
                resolve();
            };
            const wait = setTimeout(wake, delay);
            signal.addEventListener("abort", wake, { once: true });
        });
    }
    return null;
}

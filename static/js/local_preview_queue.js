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

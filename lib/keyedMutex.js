/** A one-permit gate, standing in for `Semaphore.makeUnsafe(1)`. */
class Semaphore {
    tail = Promise.resolve();
    async withPermit(job) {
        const previous = this.tail;
        let release = () => { };
        this.tail = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await job();
        }
        finally {
            release();
        }
    }
}
/** Creates an in-memory mutex with one lock per key. */
export const makeUnsafe = () => {
    const locks = new Map();
    const withLock = (key) => (job) => {
        const current = locks.get(key);
        const entry = current ?? { semaphore: new Semaphore(), users: 0 };
        if (!current)
            locks.set(key, entry);
        entry.users++;
        return entry.semaphore.withPermit(job).finally(() => {
            entry.users--;
            if (entry.users === 0)
                locks.delete(key);
        });
    };
    return {
        get size() {
            return locks.size;
        },
        withLock,
    };
};

// Same as upstream's, without the timer: a pending timer would keep the hub
// from hibernating. The counts are forgotten whenever it does hibernate, but
// that takes 10 quiet seconds, so not while anyone is flooding it.
export class RateLimiter {
    #limit: number;
    #windowMs: number;
    #startedAt = 0;
    #counts = new Map<string, number>();

    constructor(limit: number, windowMs: number) {
        this.#limit = limit;
        this.#windowMs = windowMs;
    }

    take(key: string, now = Date.now()) {
        if (now - this.#startedAt >= this.#windowMs) {
            this.#startedAt = now;
            this.#counts.clear();
        }

        const count = (this.#counts.get(key) ?? 0) + 1;
        this.#counts.set(key, count);
        return count <= this.#limit;
    }
}

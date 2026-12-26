// A minimal browser side of the push protocol, based on
// ../../svc/minipush/test/helpers.ts.

import assert from 'node:assert/strict';

// deno-lint-ignore no-explicit-any
type Json = any;

export class FakeUA {
    ws: WebSocket;
    closed: Promise<CloseEvent>;
    closeEvent?: CloseEvent;
    #inbox: Json[] = [];
    #waiters: (() => void)[] = [];

    private constructor(ws: WebSocket) {
        this.ws = ws;
        ws.addEventListener('message', (e) => {
            this.#inbox.push(JSON.parse(e.data as string));
            this.#waiters.splice(0).forEach((w) => w());
        });
        this.closed = new Promise((resolve) => {
            ws.addEventListener('close', (e) => {
                this.closeEvent = e;
                this.#waiters.splice(0).forEach((w) => w());
                resolve(e);
            });
        });
    }

    static async connect(url: string) {
        const ws = new WebSocket(url);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', reject, { once: true });
        });
        return new FakeUA(ws);
    }

    static async reconnect(url: string, uaid: string, channels: string[]) {
        const ua = await FakeUA.connect(url);
        assert.equal(await ua.hello(uaid, channels), uaid);
        return ua;
    }

    send(message: Json) {
        this.ws.send(JSON.stringify(message));
    }

    // Waits for the next message matching `predicate`, removing it from
    // the inbox. Messages which do not match are left alone.
    async next(
        predicate: (m: Json) => boolean = () => true,
        timeoutMs = 5000,
    ): Promise<Json> {
        const deadline = Date.now() + timeoutMs;
        while (true) {
            const idx = this.#inbox.findIndex(predicate);
            if (idx !== -1) {
                return this.#inbox.splice(idx, 1)[0];
            }

            if (this.closeEvent) {
                throw new Error(
                    `socket closed (${this.closeEvent.code}) while waiting`,
                );
            }

            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new Error('timed out waiting for message');
            }

            await new Promise<void>((resolve) => {
                const id = setTimeout(resolve, remaining);
                this.#waiters.push(() => {
                    clearTimeout(id);
                    resolve();
                });
            });
        }
    }

    // Asserts that no message matching `predicate` arrives within `ms`.
    async none(predicate: (m: Json) => boolean = () => true, ms = 300) {
        const message = await this.next(predicate, ms).catch((e: Error) => {
            if (!e.message.startsWith('timed out')) {
                throw e;
            }
        });
        assert.equal(message, undefined);
    }

    notification(timeoutMs?: number) {
        return this.next((m) => m.messageType === 'notification', timeoutMs);
    }

    noNotification(ms?: number) {
        return this.none((m) => m.messageType === 'notification', ms);
    }

    async hello(uaid?: string, channelIDs?: string[]) {
        this.send({ messageType: 'hello', uaid, channelIDs });
        const res = await this.next((m) => m.messageType === 'hello');
        assert.equal(res.status, 200);
        assert.equal(res.use_webpush, true);
        return res.uaid as string;
    }

    async register(channelID: string = crypto.randomUUID(), key?: string) {
        this.send({ messageType: 'register', channelID, key });
        const res = await this.next((m) =>
            m.messageType === 'register' && m.channelID === channelID
        );
        assert.equal(res.status, 200);
        return { channelID, endpoint: res.pushEndpoint as string };
    }

    ack(...notifications: Json[]) {
        this.send({
            messageType: 'ack',
            updates: notifications.map((n) => ({
                channelID: n.channelID,
                version: n.version,
            })),
        });
    }

    close() {
        if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.close();
        }
        return this.closed;
    }
}

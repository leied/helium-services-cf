// What the push server does as seen by browsers and app servers. Mostly the
// same tests which upstream has in ../../svc/minipush/test, plus the ones
// about losing all memory in between.

import assert from 'node:assert/strict';
import { after, before, describe, test, type TestContext } from 'node:test';
import { ORIGIN, start } from './harness.ts';
import { FakeUA } from './push-ua.ts';

const secret = () =>
    Buffer.from(crypto.getRandomValues(new Uint8Array(24)))
        .toString('base64url');

const secrets = {
    MINIPUSH_HMAC_SECRET: secret(),
    MINIPUSH_ENDPOINT_SECRET: secret(),
};

const startServer = async (vars: Record<string, string> = {}) => {
    const app = await start({
        config: 'wrangler.push.jsonc',
        vars: { ...secrets, ...vars },
    });
    const wsUrl = new URL('/push/', app.url).href.replace(/^http/, 'ws');

    return {
        ...app,
        wsUrl,
        // memory is gone afterwards, with or without the connections
        evict: (webSockets: 'close' | 'hibernate') =>
            app.server.getWorker().evictDurableObject('Hub', {
                name: 'hub',
                webSockets,
            }),
        connect: () => FakeUA.connect(wsUrl),
        reconnect: (uaid: string, channels: string[]) =>
            FakeUA.reconnect(wsUrl, uaid, channels),
        push: (
            endpoint: string,
            body?: string,
            headers: Record<string, string> = {},
        ) => app.fetch(endpoint, {
            method: 'POST',
            headers: {
                ttl: '30',
                ...(body && { 'content-encoding': 'aes128gcm' }),
                ...headers,
            },
            body,
        }),
    };
};
type Server = Awaited<ReturnType<typeof startServer>>;

// Most tests can share one, as every browser is on its own.
let node: Server;
before(async () => {
    node = await startServer();
});
after(() => node.close());

const startOwn = async (t: TestContext, vars: Record<string, string>) => {
    const own = await startServer(vars);
    t.after(() => own.close());
    return own;
};

const text = (b64: string) => Buffer.from(b64, 'base64url').toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('delivery', () => {
    test('delivers a push to a connected client', async () => {
        const ua = await node.connect();
        await ua.hello();
        const { channelID, endpoint } = await ua.register();
        assert.ok(endpoint.startsWith(`${ORIGIN}/push/wpush/v1/`));

        const res = await node.push(endpoint, 'hello');
        assert.equal(res.status, 201);
        assert.equal(res.headers.get('ttl'), '30');

        const n = await ua.notification();
        assert.equal(n.channelID, channelID);
        assert.equal(text(n.data), 'hello');
        assert.deepEqual(n.headers, { encoding: 'aes128gcm', ttl: '30' });
        await ua.close();
    });

    test('delivers pushes without a body', async () => {
        const ua = await node.connect();
        await ua.hello();
        const { endpoint } = await ua.register();
        await node.push(endpoint, undefined, { ttl: '7', topic: 'x' });

        const n = await ua.notification();
        assert.equal(n.data, undefined);
        assert.deepEqual(n.headers, { ttl: '7', topic: 'x' });
        await ua.close();
    });

    test('caps the ttl', async () => {
        const ua = await node.connect();
        await ua.hello();
        const { endpoint } = await ua.register();
        for (const ttl of ['31', '86400', '-1', 'abc', '']) {
            const res = await node.push(endpoint, 'x', { ttl });
            assert.equal(res.headers.get('ttl'), '30');
        }
        await ua.close();
    });

    test('queues pushes for a disconnected client', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();
        await ua.close();

        for (const body of ['one', 'two', 'three']) {
            assert.equal((await node.push(endpoint, body)).status, 201);
        }

        ua = await node.reconnect(uaid, [channelID]);
        for (const body of ['one', 'two', 'three']) {
            assert.equal(text((await ua.notification()).data), body);
        }
        await ua.close();
    });

    test('a ttl of 0 is for connected clients only', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();
        await node.push(endpoint, 'now', { ttl: '0' });
        assert.equal(text((await ua.notification()).data), 'now');
        await ua.close();

        const res = await node.push(endpoint, 'never', { ttl: '0' });
        assert.equal(res.status, 201);
        ua = await node.reconnect(uaid, [channelID]);
        await ua.noNotification();
        await ua.close();
    });

    test('rejects pushes it cannot take', async () => {
        const forged = `${ORIGIN}/push/wpush/v1/AAAA`;
        assert.equal((await node.push(forged, 'nope')).status, 400);

        const ua = await node.connect();
        await ua.hello();
        const { endpoint } = await ua.register();
        const large = 'x'.repeat(4096);
        assert.equal((await node.push(endpoint, large)).status, 201);
        assert.equal((await node.push(endpoint, `${large}x`)).status, 413);
        await ua.close();
    });

    test('redelivers unacked messages on reconnect', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();

        await node.push(endpoint, 'one');
        await node.push(endpoint, 'two');
        const one = await ua.notification();
        const two = await ua.notification();
        ua.ack(one);
        await ua.close();

        ua = await node.reconnect(uaid, [channelID]);
        const again = await ua.notification();
        assert.equal(again.version, two.version);
        assert.equal(text(again.data), 'two');
        await ua.noNotification();
        await ua.close();
    });

    test('does not redeliver acked, nacked or deleted messages', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();

        await node.push(endpoint, 'acked');
        await node.push(endpoint, 'nacked');
        ua.ack(await ua.notification());
        const { version } = await ua.notification();
        ua.send({ messageType: 'nack', version, code: 301 });
        await ua.close();

        const res = await node.push(endpoint, 'deleted');
        const location = res.headers.get('location')!;
        const del = await node.fetch(location, { method: 'DELETE' });
        assert.equal(del.status, 204);

        ua = await node.reconnect(uaid, [channelID]);
        await ua.noNotification();
        await ua.close();
    });

    test('holds messages until their channel is registered', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const listed = await ua.register();
        const later = await ua.register();
        await ua.close();

        await node.push(later.endpoint, 'later');
        await node.push(listed.endpoint, 'listed');

        ua = await node.reconnect(uaid, [listed.channelID]);
        assert.equal(text((await ua.notification()).data), 'listed');
        await ua.noNotification();

        await ua.register(later.channelID);
        assert.equal(text((await ua.notification()).data), 'later');
        await ua.close();
    });

    test('keeps delivering to the newest connection', async () => {
        const old = await node.connect();
        const uaid = await old.hello();
        const ua = await node.reconnect(uaid, []);
        const { endpoint } = await ua.register();

        // It's being closed, but might still get a register through.
        old.send({ messageType: 'register', channelID: crypto.randomUUID() });
        await node.push(endpoint, 'x');
        assert.equal(text((await ua.notification()).data), 'x');
        await old.close();

        // and the old one going away doesn't affect the new one
        await node.push(endpoint, 'y');
        assert.equal(text((await ua.notification()).data), 'y');
        await ua.close();
    });

    test('rejects pushes once a channel queue is full', async (t) => {
        const node = await startOwn(t, {
            MINIPUSH_MAX_QUEUED_PER_CHANNEL: '2',
        });
        const ua = await node.connect();
        await ua.hello();
        const { endpoint } = await ua.register();
        const other = await ua.register();
        await ua.close();

        assert.equal((await node.push(endpoint, '1')).status, 201);
        assert.equal((await node.push(endpoint, '2')).status, 201);
        const full = await node.push(endpoint, '3');
        assert.equal(full.status, 429);
        assert.equal(full.headers.get('retry-after'), '120');

        // a full channel doesn't affect other channels of the same ua
        assert.equal((await node.push(other.endpoint, '1')).status, 201);
        assert.equal((await node.push(other.endpoint, '2')).status, 201);
    });

    test('forgets messages of unregistered channels', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();

        await node.push(endpoint, 'x');
        await ua.notification();
        ua.send({ messageType: 'unregister', channelID });
        const res = await ua.next((m) => m.messageType === 'unregister');
        assert.equal(res.status, 200);
        await ua.close();

        // even if the ua comes back claiming to have the channel
        ua = await node.reconnect(uaid, [channelID]);
        await ua.noNotification();
        await ua.close();
    });

    test('does not redeliver expired messages', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();
        await ua.close();

        const res = await node.push(endpoint, 'x', { ttl: '1' });
        assert.equal(res.status, 201);
        await sleep(1100);

        ua = await node.reconnect(uaid, [channelID]);
        await ua.noNotification();
        await ua.close();
    });

    test('closes connections which do not ack in time', async (t) => {
        const node = await startOwn(t, { MINIPUSH_ACK_TIMEOUT_MS: '500' });
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();

        await node.push(endpoint, 'x');
        const n = await ua.notification();
        assert.equal((await ua.closed).code, 3008);

        ua = await node.reconnect(uaid, [channelID]);
        assert.equal((await ua.notification()).version, n.version);
        ua.ack(n);
        await ua.none(undefined, 1000);
        assert.equal(ua.ws.readyState, WebSocket.OPEN);
        await ua.close();
    });

    test('holds back messages until the client catches up', async (t) => {
        const node = await startOwn(t, {
            MINIPUSH_MAX_QUEUED_PER_CHANNEL: '1000',
            MINIPUSH_RATE_LIMIT_PER_CHANNEL: '1000',
        });
        let ua = await node.connect();
        const uaid = await ua.hello();
        const a = await ua.register();
        const b = await ua.register();
        await ua.close();

        // about twice as much as is sent without waiting for acks
        const total = 400;
        for (let i = 0; i < total; i++) {
            const res = await node.push(a.endpoint, 'x'.repeat(4000));
            assert.equal(res.status, 201);
        }

        ua = await node.reconnect(uaid, [a.channelID, b.channelID]);
        const receiveAll = async () => {
            const received = [];
            while (true) {
                const n = await ua.notification(300).catch(() => null);
                if (!n) {
                    return received;
                }
                received.push(n);
            }
        };

        let received = await receiveAll();
        assert.ok(received.length > 0 && received.length < total);

        // goes on once the client catches up
        ua.ack(...received);
        let count = received.length;
        received = await receiveAll();
        assert.ok(received.length > 0);

        while (received.length > 0) {
            count += received.length;
            ua.ack(...received);
            received = await receiveAll();
        }
        assert.equal(count, total);

        // or once the channel which is in the way is gone
        for (let i = 0; i < 250; i++) {
            await node.push(a.endpoint, 'x'.repeat(4000));
        }
        await node.push(b.endpoint, 'b');
        await ua.none((m) => m.channelID === b.channelID);
        ua.send({ messageType: 'unregister', channelID: a.channelID });
        const n = await ua.next((m) => m.channelID === b.channelID);
        assert.equal(text(n.data), 'b');
        await ua.close();
    });
});

describe('connecting', () => {
    test('hands out a new uaid for an unknown one', async () => {
        const ua = await node.connect();
        const forged = 'A'.repeat(56);
        const uaid = await ua.hello(forged, [crypto.randomUUID()]);
        assert.notEqual(uaid, forged);

        const { endpoint } = await ua.register();
        assert.equal((await node.push(endpoint, 'x')).status, 201);
        await ua.notification();
        await ua.close();
    });

    test('nobody gets the messages of somebody else', async () => {
        const owner = await node.connect();
        const uaid = await owner.hello();
        const { channelID, endpoint } = await owner.register();

        // knows everything about the browser, except for the signature
        const bytes = Buffer.from(uaid, 'base64url');
        bytes[bytes.length - 1]! ^= 1;
        const stranger = await node.connect();
        const own = await stranger.hello(
            bytes.toString('base64url'),
            [channelID],
        );
        assert.notEqual(own, uaid);
        // even signs up for the very same channel
        const other = await stranger.register(channelID);
        assert.notEqual(other.endpoint, endpoint);

        await node.push(endpoint, 'private');
        assert.equal(text((await owner.notification()).data), 'private');
        await stranger.noNotification();

        // not even while the owner is away
        await owner.close();
        await node.push(endpoint, 'private');
        await stranger.noNotification();
        await stranger.close();
    });

    test('a new connection supersedes the previous one', async () => {
        const first = await node.connect();
        const uaid = await first.hello();
        const { channelID, endpoint } = await first.register();

        const second = await node.reconnect(uaid, [channelID]);
        const { code, reason } = await first.closed;
        assert.equal(code, 1001);
        assert.equal(reason, 'superseded');

        await node.push(endpoint, 'x');
        await second.notification();
        await second.close();
    });

    test('caps the number of channels', async (t) => {
        const node = await startOwn(t, {
            MINIPUSH_MAX_CHANNELS_PER_UAID: '2',
        });
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID } = await ua.register();
        await ua.register();
        await ua.register(channelID);

        ua.send({ messageType: 'register', channelID: crypto.randomUUID() });
        const res = await ua.next((m) => m.messageType === 'register');
        assert.equal(res.status, 413);
        assert.equal(res.pushEndpoint, undefined);
        await ua.close();

        ua = await node.connect();
        const channels = [1, 2, 3].map(() => crypto.randomUUID());
        assert.notEqual(await ua.hello(uaid, channels), uaid);
        await ua.close();
    });

    test('has room for a lot of channels', async () => {
        const ua = await node.connect();
        const uaid = await ua.hello();
        const channels = Array.from(
            { length: 1000 },
            () => crypto.randomUUID() as string,
        );

        const { endpoint } = await ua.register(channels.at(-1));
        const again = await node.reconnect(uaid, channels);
        await node.evict('hibernate');
        await node.push(endpoint, 'x');
        await again.notification();
        await again.close();

        // one more doesn't fit
        const other = await node.connect();
        channels.push(crypto.randomUUID());
        assert.notEqual(await other.hello(uaid, channels), uaid);
        await other.close();
    });

    test('answers pings', async () => {
        const ua = await node.connect();
        await ua.hello();
        ua.send({});
        assert.deepEqual(await ua.next(), {});
        ua.send({ messageType: 'ping' });
        assert.deepEqual(await ua.next(), {});
        await ua.close();
    });

    test('refuses invalid data', async () => {
        for (const data of ['nope', '{"messageType":"x"}', '[]']) {
            const ua = await node.connect();
            ua.ws.send(data);
            assert.equal((await ua.closed).code, 1002);
        }

        const binary = await node.connect();
        binary.ws.send(new Uint8Array([0x7b, 0x7d]));
        assert.equal((await binary.closed).code, 1002);

        const large = await node.connect();
        large.ws.send('x'.repeat(300_000));
        assert.equal((await large.closed).code, 1009);

        const twice = await node.connect();
        await twice.hello();
        twice.send({ messageType: 'hello' });
        assert.equal((await twice.closed).code, 1011);
    });

    test('keeps connections alive, unless they never say hello', async (t) => {
        const node = await startOwn(t, { MINIPUSH_IDLE_TIMEOUT_SECONDS: '5' });
        const ua = await node.connect();
        await ua.hello();

        // A ping is no hello. (It's here because workerd closes the
        // WebSocket, but not the TCP connection below it, if it never
        // received anything. Browsers don't wait for that forever.)
        const silent = await node.connect();
        silent.send({});

        // Neither of them sends anything from here on.
        assert.deepEqual(await ua.next(undefined, 7000), {});
        assert.deepEqual(await ua.next(undefined, 7000), {});
        assert.equal((await silent.closed).code, 3008);
        assert.equal(ua.ws.readyState, WebSocket.OPEN);
        await ua.close();
    });

    test('ignores everything but a hello at first', async () => {
        const ua = await node.connect();
        ua.send({ messageType: 'register', channelID: crypto.randomUUID() });
        await ua.none();
        await ua.hello();
        await ua.close();
    });

    test('only serves known paths, and websockets', async () => {
        const status = async (path: string, method = 'GET') =>
            (await node.fetch(path, { method })).status;

        assert.equal(await status('/push/healthcheck'), 204);
        assert.equal(await status('/push/'), 426);
        assert.equal(await status('/push'), 426);
        for (const path of ['/', '/pushy', '/push/x', '/push/wpush/v1/x']) {
            assert.equal(await status(path), 404);
        }
        assert.equal(await status('/push/wpush/v3/x', 'POST'), 400);
    });

    test('limits connections per address', async (t) => {
        const node = await startOwn(t, {
            MINIPUSH_RATE_LIMIT_CONNECTS_PER_IP: '1',
        });
        const ua = await node.connect();
        await assert.rejects(node.connect());
        await ua.close();
    });

    test('explains missing secrets', async (t) => {
        const node = await startOwn(t, { MINIPUSH_ENDPOINT_SECRET: 'short' });
        const res = await node.fetch('/push/healthcheck');
        assert.equal(res.status, 503);
        assert.match(await res.text(), /MINIPUSH_ENDPOINT_SECRET/);
    });
});

describe('vapid', () => {
    const makeSigner = async () => {
        const { privateKey, publicKey } = await crypto.subtle.generateKey(
            { name: 'ECDSA', namedCurve: 'P-256' },
            true,
            ['sign', 'verify'],
        );
        const encode = (data: string | ArrayBuffer) =>
            Buffer.from(data as string).toString('base64url');

        return {
            key: encode(await crypto.subtle.exportKey('raw', publicKey)),
            sign: async (claims: unknown) => {
                const input = [{ alg: 'ES256' }, claims]
                    .map((part) => encode(JSON.stringify(part)))
                    .join('.');
                const signature = await crypto.subtle.sign(
                    { name: 'ECDSA', hash: 'SHA-256' },
                    privateKey,
                    new TextEncoder().encode(input),
                );
                return `${input}.${encode(signature)}`;
            },
        };
    };

    const inHours = (n: number) => Math.floor(Date.now() / 1000) + n * 60 * 60;
    const claims = { aud: ORIGIN, exp: inHours(1) };

    test('accepts pushes signed with the right key', async () => {
        const ua = await node.connect();
        await ua.hello();
        const app = await makeSigner();
        const { endpoint } = await ua.register(undefined, app.key);
        assert.ok(endpoint.startsWith(`${ORIGIN}/push/wpush/v2/`));

        const token = await app.sign(claims);
        const credentials: Record<string, string>[] = [
            { authorization: `vapid t=${token}, k=${app.key}` },
            { authorization: `Vapid k="${app.key}",t="${token}"` },
            {
                authorization: `WebPush ${token}`,
                'crypto-key': `dh=abc;p256ecdsa=${app.key}`,
            },
            {
                authorization: `Bearer ${token}`,
                'crypto-key': `p256ecdsa=${app.key}, dh=abc`,
            },
        ];

        for (const headers of credentials) {
            assert.equal((await node.push(endpoint, 'x', headers)).status, 201);
            const message = await ua.notification();
            assert.equal(
                message.headers.crypto_key,
                headers['crypto-key'] && 'dh=abc',
            );
        }
        await ua.close();
    });

    test('rejects missing or invalid credentials', async (t) => {
        const node = await startOwn(t, {
            MINIPUSH_RATE_LIMIT_PER_CHANNEL: '1',
        });
        const ua = await node.connect();
        await ua.hello();
        const app = await makeSigner();
        const other = await makeSigner();
        const { endpoint } = await ua.register(undefined, app.key);
        const send = async (token: string, key = app.key) => {
            const authorization = `vapid t=${token}, k=${key}`;
            return (await node.push(endpoint, 'x', { authorization })).status;
        };

        const res = await node.push(endpoint, 'x');
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('www-authenticate'), 'vapid');

        const valid = await app.sign(claims);
        const [header, , signature] = valid.split('.');
        const [, forged] = (await other.sign({ ...claims, exp: inHours(2) }))
            .split('.');

        assert.equal(await send(await other.sign(claims), other.key), 403);
        assert.equal(await send(await other.sign(claims)), 403);
        assert.equal(await send(`${header}.${forged}.${signature}`), 403);
        assert.equal(await send(valid, 'garbage'), 403);
        assert.equal(await send('garbage'), 403);

        for (
            const invalid of [
                { aud: 'https://example.com' },
                { aud: undefined },
                { exp: undefined },
                { exp: inHours(-1) },
                { exp: inHours(48) },
            ]
        ) {
            const token = await app.sign({ ...claims, ...invalid });
            assert.equal(await send(token), 403);
        }

        // none of the above counted towards the rate limit
        assert.equal(await send(valid), 201);
        const authorization = `vapid t=${valid}, k=${app.key}`;
        const limited = await node.push(endpoint, 'x', { authorization });
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('retry-after'), '60');
        await ua.close();
    });

    test('refuses invalid keys without disconnecting', async () => {
        const ua = await node.connect();
        await ua.hello();
        for (const key of ['', '1234567890123', '103953800507']) {
            const channelID = crypto.randomUUID();
            ua.send({ messageType: 'register', channelID, key });
            const res = await ua.next((m) => m.messageType === 'register');
            assert.equal(res.status, 400);
        }

        await ua.register();
        await ua.close();
    });

    test('can be required', async (t) => {
        const lax = await node.connect();
        await lax.hello();
        const { endpoint } = await lax.register();
        await lax.close();

        const strict = await startOwn(t, { MINIPUSH_REQUIRE_VAPID: 'true' });
        assert.equal((await strict.push(endpoint, 'x')).status, 401);

        const ua = await strict.connect();
        await ua.hello();
        ua.send({ messageType: 'register', channelID: crypto.randomUUID() });
        const res = await ua.next((m) => m.messageType === 'register');
        assert.equal(res.status, 400);

        await ua.register(undefined, (await makeSigner()).key);
        await ua.close();
    });
});

test('message locations match the version and can be deleted', async () => {
    const ua = await node.connect();
    await ua.hello();
    const { endpoint } = await ua.register();

    const location = (await node.push(endpoint, 'x')).headers.get('location')!;
    const n = await ua.notification();
    assert.equal(location, `${ORIGIN}/push/m/${n.version}`);

    const remove = async (url: string) =>
        (await node.fetch(url, { method: 'DELETE' })).status;
    assert.equal(await remove(location), 204);
    assert.equal(await remove(`${ORIGIN}/push/m/AAAA`), 404);

    const last = n.version.endsWith('A') ? 'Q' : 'A';
    assert.equal(await remove(location.slice(0, -1) + last), 404);
    await ua.close();
});

describe('without any memory', () => {
    test('goes on after hibernating', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();

        await node.evict('hibernate');
        await node.push(endpoint, 'one');
        const one = await ua.notification();

        await node.evict('hibernate');
        ua.ack(one);
        await node.push(endpoint, 'two');
        const two = await ua.notification();

        // it still knows who is connected
        await node.evict('hibernate');
        const again = await node.reconnect(uaid, [channelID]);
        assert.equal((await ua.closed).code, 1001);
        assert.equal((await again.notification()).version, two.version);
        await again.noNotification();

        await node.evict('hibernate');
        await again.close();
        await node.push(endpoint, 'three');
        ua = await node.reconnect(uaid, [channelID]);
        assert.equal((await ua.notification()).version, two.version);
        assert.equal(text((await ua.notification()).data), 'three');
        await ua.close();
    });

    test('keeps messages when it restarts', async () => {
        let ua = await node.connect();
        const uaid = await ua.hello();
        const { channelID, endpoint } = await ua.register();
        await node.push(endpoint, 'in flight');
        await ua.notification();

        // this also drops all connections, as does a deployment
        await node.evict('close');
        await ua.closed;
        await node.push(endpoint, 'queued');
        await node.evict('close');

        ua = await node.reconnect(uaid, [channelID]);
        assert.equal(text((await ua.notification()).data), 'in flight');
        assert.equal(text((await ua.notification()).data), 'queued');
        await ua.close();
    });

    test('still notices missing acks', async (t) => {
        const node = await startOwn(t, { MINIPUSH_ACK_TIMEOUT_MS: '1000' });
        const ua = await node.connect();
        await ua.hello();
        const { endpoint } = await ua.register();
        // expires before the ack is due, which doesn't matter
        await node.push(endpoint, 'x', { ttl: '1' });
        await ua.notification();
        await node.evict('hibernate');
        assert.equal((await ua.closed).code, 3008);
    });
});

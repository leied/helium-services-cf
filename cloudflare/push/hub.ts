import { DurableObject } from 'cloudflare:workers';
import { encodeBase64Url } from '@std/encoding/base64url';
import {
    type ClientHello,
    type ClientMessage,
    clientMessage,
    type ClientRegister,
} from '../../svc/minipush/lib/ua/client-schema.ts';
import type {
    ServerMessage,
} from '../../svc/minipush/lib/ua/server-schema.ts';
import { CloseStatus } from '../../svc/minipush/lib/rfc/6455.ts';
import * as Crypto from '../../svc/minipush/lib/util/crypto.ts';
import * as HTTP from '../../svc/minipush/lib/util/http.ts';
import { type Connection, load, MAX_CHANNELS, save } from './connection.ts';
import { type AddResult, Mailbox, type Message } from './mailbox.ts';
import { RateLimiter } from './ratelimit.ts';
import * as Upstream from './upstream.ts';

const HELLO_TIMEOUT_MS = 10_000;

// More is sent once the browser has acked some of what it got so far.
const MAX_INFLIGHT_BYTES = 1024 * 1024;

// Leaves plenty of room for a hello listing every channel.
const MAX_FRAME_LENGTH = 256 * 1024;

export type PushResult = AddResult | 'rate-limited';

// Holds the connections of all browsers, and the messages for them.
//
// There's only ever one of these. A browser only tells who it is after it
// connected, too late to pick a Durable Object by that. A single one is
// plenty for the number of browsers which fit the free plan.
//
// While nothing happens it hibernates: connections stay open, but anything
// kept in memory is gone. So no timers here, those would keep it awake.
// Deadlines go through the one alarm instead.
export class Hub extends DurableObject {
    #upstream!: Upstream.Upstream;
    #mailbox!: Mailbox;
    #pushes!: RateLimiter;
    #connects!: RateLimiter;
    #intervalMs!: number;

    // the open connection of each browser, by uaid
    #clients = new Map<string, WebSocket>();

    // when the alarm is set to go off
    #alarmAt: number | null = null;
    // 0 after hibernating, which only makes the next one come early
    #keepaliveAt = 0;

    constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
        super(ctx, env);

        ctx.blockConcurrencyWhile(async () => {
            this.#upstream = await Upstream.load();
            this.#alarmAt = await ctx.storage.getAlarm();

            const { config } = this.#upstream;
            this.#mailbox = new Mailbox(ctx.storage.sql, {
                perChannel: config.maxQueuedPerChannel,
                maxBytes: config.maxMailboxBytes,
                ackTimeoutMs: config.ackTimeoutMs,
            });
            this.#pushes = new RateLimiter(
                config.rateLimitPerChannel,
                config.rateLimitWindowMs,
            );
            this.#connects = new RateLimiter(
                config.rateLimitConnectsPerIp,
                config.rateLimitWindowMs,
            );
            this.#intervalMs = config.idleTimeoutSeconds * 1000;
        });

        // Answers pings without waking up.
        ctx.setWebSocketAutoResponse(
            new WebSocketRequestResponsePair('{}', '{}'),
        );

        for (const ws of ctx.getWebSockets()) {
            const { uaid, closing } = load(ws);
            if (uaid && !closing) {
                this.#clients.set(uaid, ws);
            }
        }
    }

    // Requests to open a connection, everything else is an RPC.
    override fetch(request: Request) {
        const now = Date.now();
        const ip = request.headers.get('cf-connecting-ip') ?? '';
        if (!this.#connects.take(ip, now)) {
            const { rateLimitWindowMs } = this.#upstream.config;
            return new Response(null, {
                status: HTTP.status.TOO_MANY_REQUESTS,
                headers: {
                    'Retry-After': String(Math.ceil(rateLimitWindowMs / 1000)),
                },
            });
        }

        const helloBy = now + HELLO_TIMEOUT_MS;
        let wakeBy = helloBy;
        if (this.ctx.getWebSockets().length === 0) {
            this.#keepaliveAt = now + this.#intervalMs;
            wakeBy = Math.min(wakeBy, this.#keepaliveAt);
        }

        const { 0: client, 1: server } = new WebSocketPair();
        this.ctx.acceptWebSocket(server);
        save(server, {
            id: encodeBase64Url(Crypto.rand(9)),
            helloBy,
            channels: new Set(),
        });
        this.#wakeBy(wakeBy);

        return new Response(null, { status: 101, webSocket: client });
    }

    push(message: Message): PushResult {
        const { uaid, chid, expiresAt, payload } = message;
        const now = Date.now();
        if (!this.#pushes.take(`${uaid}:${chid}`, now)) {
            return 'rate-limited';
        }

        // Messages for channels which the browser hasn't told us about (yet)
        // are kept, it might still register them.
        const ws = this.#clients.get(uaid);
        const connection = ws && load(ws);
        const sentTo = connection?.channels.has(chid) &&
                this.#mailbox.inflightBytes(uaid, connection.id) <
                    MAX_INFLIGHT_BYTES
            ? connection.id
            : null;

        // A ttl of 0 means now or never, no point in storing those.
        if (expiresAt > now) {
            const result = this.#mailbox.add(message, sentTo, now);
            if (result !== 'ok') {
                return result;
            }

            this.#wakeBy(
                now + (sentTo
                    ? this.#upstream.config.ackTimeoutMs
                    : this.#intervalMs),
            );
        }

        if (ws && sentTo) {
            this.#send(ws, payload);
        }

        return 'ok';
    }

    remove(uaid: string, version: string) {
        this.#mailbox.remove(uaid, version);
    }

    override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
        if (load(ws).closing) {
            return;
        }

        if (typeof data === 'string' && data.length > MAX_FRAME_LENGTH) {
            return this.#close(ws, CloseStatus.MESSAGE_TOO_BIG);
        }

        let message;
        try {
            message = clientMessage.parse(JSON.parse(data as string));
        } catch {
            return this.#close(ws, CloseStatus.PROTOCOL_ERROR, 'invalid data');
        }

        try {
            await this.#handle(ws, message);
        } catch {
            this.#close(ws, CloseStatus.INTERNAL_ERROR);
        }
    }

    override webSocketClose(ws: WebSocket) {
        // Cloudflare only answers by itself for connections which can't
        // hibernate. The browser would wait for it.
        this.#close(ws);
    }

    override webSocketError(ws: WebSocket) {
        this.#forget(ws);
    }

    override alarm() {
        this.#alarmAt = null;

        const now = Date.now();
        const isKeepalive = now >= this.#keepaliveAt;
        if (isKeepalive) {
            this.#keepaliveAt = now + this.#intervalMs;
        }

        let next = Infinity;
        for (const ws of this.ctx.getWebSockets()) {
            const { id, uaid, helloBy, closing } = load(ws);
            if (closing) {
                continue;
            }

            const deadline = uaid ? this.#mailbox.ackBy(uaid, id) : helloBy!;
            if (deadline <= now) {
                this.#close(
                    ws,
                    CloseStatus.TIMED_OUT,
                    uaid ? 'ack timeout' : 'timed out waiting for hello',
                );
                continue;
            }

            // Cloudflare drops connections which are silent for too long. To
            // a browser this looks like the answer to a ping of its own.
            if (isKeepalive) {
                this.#send(ws, '{}');
            }

            next = Math.min(next, deadline, this.#keepaliveAt);
        }

        this.#mailbox.expire(now);
        if (next === Infinity) {
            // Nobody is connected, so this is only about freeing disk space.
            // Expired messages aren't delivered either way.
            next = Math.max(
                this.#mailbox.nextExpiry(),
                now + this.#intervalMs,
            );
        }

        this.#wakeBy(next);
    }

    // Makes sure the alarm goes off at `at` or earlier. Every change to the
    // alarm counts as a row written, so it's left alone if it's early enough:
    // it finds out by itself when it's needed next.
    #wakeBy(at: number) {
        if (at < (this.#alarmAt ?? Infinity)) {
            this.#alarmAt = at;
            this.ctx.storage.setAlarm(at);
        }
    }

    #send(ws: WebSocket, data: string) {
        try {
            ws.send(data);
        } catch {
            // Already gone. What it didn't ack is sent again once the browser
            // is back.
            this.#forget(ws);
        }
    }

    #reply(ws: WebSocket, message: ServerMessage) {
        this.#send(ws, JSON.stringify(message));
    }

    #close(ws: WebSocket, code?: number, reason?: string) {
        this.#forget(ws);
        try {
            ws.close(code, reason);
        } catch {
            // already gone
        }
    }

    #forget(ws: WebSocket) {
        const connection = load(ws);
        connection.closing = true;
        save(ws, connection);

        const { id, uaid } = connection;
        const current = uaid && this.#clients.get(uaid);
        if (current && load(current).id === id) {
            this.#clients.delete(uaid);
        }
    }

    // Sends whatever is waiting for channels which the browser has.
    #deliver(ws: WebSocket, { id, uaid, channels }: Connection) {
        if (!uaid) {
            return;
        }

        const now = Date.now();
        const messages = [];
        let bytes = this.#mailbox.inflightBytes(uaid, id);
        for (const message of this.#mailbox.unsent(uaid, id, now)) {
            if (bytes >= MAX_INFLIGHT_BYTES) {
                break;
            }

            if (channels.has(message.chid)) {
                messages.push(message);
                bytes += message.bytes;
            }
        }

        for (const message of messages) {
            this.#send(ws, this.#mailbox.take(uaid, message, id, now));
        }

        if (messages.length > 0) {
            this.#wakeBy(now + this.#upstream.config.ackTimeoutMs);
        }
    }

    get #maxChannels() {
        return Math.min(this.#upstream.config.maxChannelsPerUaid, MAX_CHANNELS);
    }

    #handle(ws: WebSocket, message: ClientMessage) {
        if (message.messageType === 'hello') {
            return this.#onHello(ws, message);
        }

        const connection = load(ws);
        const { id, uaid } = connection;
        switch (message.messageType) {
            case 'ping':
            case undefined:
                return this.#reply(ws, {});
            case 'broadcastSubscribe':
                // not supported by upstream either
                return;
        }

        // All others are ignored until it said hello.
        if (!uaid) {
            return;
        }

        switch (message.messageType) {
            case 'register':
                return this.#onRegister(ws, message);
            case 'unregister': {
                const chid = message.channelID.toLowerCase();
                connection.channels.delete(chid);
                save(ws, connection);
                this.#mailbox.removeChannel(uaid, chid);
                this.#reply(ws, {
                    messageType: 'unregister',
                    channelID: message.channelID,
                    status: 200,
                });
                break;
            }
            case 'ack':
                for (const { version } of message.updates) {
                    this.#mailbox.ack(uaid, version, id);
                }
                break;
            case 'nack':
                // Most likely it can't be decrypted, and trying again
                // wouldn't help. So this is no different from an ack.
                this.#mailbox.ack(uaid, message.version, id);
                break;
        }

        // Some messages might have been held back until now.
        this.#deliver(ws, connection);
    }

    async #onHello(ws: WebSocket, message: ClientHello) {
        const { Uaid } = this.#upstream;
        const channelIDs = message.channelIDs ?? [];

        // `signed` is what the browser gets to see, and comes back with.
        let signed = message.uaid;
        let uaid = signed && await Uaid.unwrap(signed).catch(() => undefined);
        const isKnown = signed && uaid &&
            channelIDs.length <= this.#maxChannels;
        if (!isKnown) {
            signed = await Uaid.generate();
            uaid = await Uaid.unwrap(signed);
        }

        // Loaded only now, as things might have changed in the meantime.
        const connection = load(ws);
        if (connection.closing) {
            return;
        }
        if (connection.uaid) {
            throw 'hello already handled';
        }

        connection.uaid = uaid!;
        delete connection.helloBy;
        if (isKnown) {
            for (const chid of channelIDs) {
                connection.channels.add(chid.toLowerCase());
            }
        }
        save(ws, connection);

        this.#reply(ws, {
            messageType: 'hello',
            uaid: signed!,
            status: 200,
            use_webpush: true,
            broadcasts: message.broadcasts,
        });

        const previous = this.#clients.get(uaid!);
        if (previous) {
            this.#close(previous, CloseStatus.GOING_AWAY, 'superseded');
        }

        this.#clients.set(uaid!, ws);
        this.#deliver(ws, connection);
    }

    async #onRegister(ws: WebSocket, { channelID, key }: ClientRegister) {
        const { config, Chid, Vapid } = this.#upstream;
        const refuse = (status: number) =>
            this.#reply(ws, { messageType: 'register', channelID, status });

        if (key === undefined ? config.requireVapid : !Vapid.isValidKey(key)) {
            return refuse(HTTP.status.BAD_REQUEST);
        }

        const chid = channelID.toLowerCase();
        const connection = load(ws);
        const { channels } = connection;
        if (!channels.has(chid) && channels.size >= this.#maxChannels) {
            return refuse(HTTP.status.PAYLOAD_TOO_LARGE);
        }

        channels.add(chid);
        save(ws, connection);

        this.#reply(ws, {
            messageType: 'register',
            channelID,
            status: 200,
            pushEndpoint: await Chid.makeEndpoint(
                connection.uaid!,
                channelID,
                key,
            ),
        });

        // There might be messages waiting for it already. Loaded again, since
        // the connection might have changed in the meantime.
        const current = load(ws);
        if (!current.closing) {
            this.#deliver(ws, current);
        }
    }
}

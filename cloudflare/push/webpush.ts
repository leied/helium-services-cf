import { encodeBase64Url } from '@std/encoding/base64url';
import type {
    ServerNotification,
} from '../../svc/minipush/lib/ua/server-schema.ts';
import * as HTTP from '../../svc/minipush/lib/util/http.ts';
import type { Hub, PushResult } from './hub.ts';
import type { Upstream } from './upstream.ts';

const MAX_PAYLOAD_BYTES = 4096;
const BODY_TIMEOUT_MS = 10_000;

const refuse = (status: number, headers?: Record<string, string>) =>
    new Response(null, { status, headers });

const getTtl = (headers: Headers, max: number) => {
    const ttl = headers.get('ttl') ?? '';
    return /^(0|[1-9]\d*)$/.test(ttl) ? Math.min(Number(ttl), max) : max;
};

// What the browser needs to know to decrypt the message.
const getCryptoHeaders = (headers: Headers, { Vapid }: Upstream) => {
    const unquoted = (name: string) => headers.get(name)?.replaceAll('"', '');

    return {
        encoding: headers.get('content-encoding'),
        encryption: unquoted('encryption'),
        encryption_key: headers.get('encryption-key'),
        crypto_key: Vapid.stripKey(unquoted('crypto-key')),
    };
};

const withoutEmpty = (headers: Record<string, string | null | undefined>) =>
    Object.fromEntries(
        Object.entries(headers).filter(([, value]) => value),
    ) as Record<string, string>;

const getLocation = (baseUrl: string, id: string) => {
    const url = new URL(baseUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/m/${id}`;
    return url.toString();
};

// Everything which can be checked without the hub is checked here, so that
// bogus pushes don't use up its share of the free plan.
export const handlePush = async (
    request: Request,
    [version, token]: string[],
    upstream: Upstream,
    hub: DurableObjectStub<Hub>,
) => {
    const { config, Chid, MessageId, Vapid } = upstream;

    let unwrapped;
    try {
        unwrapped = await Chid.unwrap(version!, token!);
    } catch {
        return refuse(HTTP.status.BAD_REQUEST);
    }

    const { uaid, chid, keyHash } = unwrapped;
    if (keyHash || config.requireVapid) {
        const authError = await Vapid.checkAuth(request.headers, keyHash);
        if (authError) {
            return authError;
        }
    }

    const contentLength = Number(request.headers.get('content-length'));
    const body = contentLength > MAX_PAYLOAD_BYTES
        ? null
        : await HTTP.readBoundedBodyWithTimeout(
            request,
            MAX_PAYLOAD_BYTES,
            BODY_TIMEOUT_MS,
        );
    if (body === null) {
        return refuse(HTTP.status.PAYLOAD_TOO_LARGE);
    }

    const hasBody = body.byteLength > 0;
    const id = await MessageId.make(uaid);
    const ttl = getTtl(request.headers, config.maxTtlSeconds);
    const notification: ServerNotification = {
        messageType: 'notification',
        channelID: chid,
        version: id,
        data: hasBody ? encodeBase64Url(body) : undefined,
        headers: withoutEmpty({
            ...(hasBody && getCryptoHeaders(request.headers, upstream)),
            ttl: String(ttl),
            topic: request.headers.get('topic'),
        }),
    };

    const result: PushResult | 'unavailable' = await hub.push({
        uaid,
        chid,
        version: id,
        expiresAt: Date.now() + ttl * 1000,
        payload: JSON.stringify(notification),
    }).catch(() => 'unavailable' as const);

    switch (result) {
        case 'ok':
            return new Response(null, {
                status: HTTP.status.CREATED,
                headers: {
                    Ttl: String(ttl),
                    Location: getLocation(config.baseUrl, id),
                },
            });
        case 'rate-limited':
            return refuse(HTTP.status.TOO_MANY_REQUESTS, {
                'Retry-After': String(
                    Math.ceil(config.rateLimitWindowMs / 1000),
                ),
            });
        case 'full':
            return refuse(HTTP.status.TOO_MANY_REQUESTS, {
                'Retry-After': '120',
            });
        default:
            return refuse(HTTP.status.SERVICE_UNAVAILABLE, {
                'Retry-After': '30',
            });
    }
};

export const handleDeletion = async (
    [id]: string[],
    { MessageId }: Upstream,
    hub: DurableObjectStub<Hub>,
) => {
    let uaid;
    try {
        uaid = await MessageId.unwrap(id!);
    } catch {
        return refuse(HTTP.status.NOT_FOUND);
    }

    try {
        await hub.remove(uaid, id!);
    } catch {
        return refuse(HTTP.status.SERVICE_UNAVAILABLE, { 'Retry-After': '30' });
    }

    return refuse(HTTP.status.NO_CONTENT);
};

// The parts of ../../svc/minipush which run here as they are.
//
// They read their settings from Deno while they load, and throw if a secret is
// missing. So they are only loaded once there's a request to answer: that way
// a deployment without secrets answers with 503, and isn't refused by
// Cloudflare as a Worker which fails to start.

import { env } from 'cloudflare:workers';

declare global {
    var Deno: { env: { get: (name: string) => string | undefined } };
    // Cloudflare's types are stricter about this than the ones upstream uses.
    function clearTimeout(id?: number): void;
}

globalThis.Deno = {
    env: {
        get: (name) => (env as unknown as Record<string, string>)[name],
    },
};

export const load = async () => {
    const [{ env: config }, Chid, MessageId, Uaid, Vapid] = await Promise.all([
        import('../../svc/minipush/lib/env.ts'),
        import('../../svc/minipush/lib/webpush/chid.ts'),
        import('../../svc/minipush/lib/webpush/message-id.ts'),
        import('../../svc/minipush/lib/ua/uaid.ts'),
        import('../../svc/minipush/lib/webpush/vapid.ts'),
    ]);

    return { config, Chid, MessageId, Uaid, Vapid };
};

export type Upstream = Awaited<ReturnType<typeof load>>;

// Returns what's wrong with the secrets, if anything.
export const checkSecrets = () => {
    if (!Deno.env.get('MINIPUSH_HMAC_SECRET')) {
        return 'MINIPUSH_HMAC_SECRET is not set';
    }

    // used as an AES-256 key
    const secret = Deno.env.get('MINIPUSH_ENDPOINT_SECRET') ?? '';
    if (new TextEncoder().encode(secret).length !== 32) {
        return 'MINIPUSH_ENDPOINT_SECRET is not set, or not 32 characters long';
    }
};

// Downloads are proxied as well, but only for links that were handed out
// here. Without the signature this would be an open proxy.

import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import { HttpError } from './http.ts';

const LIFETIME_MS = 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;

const message = (url: string, expiry: number) =>
    new TextEncoder().encode(JSON.stringify({ url, expiry }));

export const isFetchable = (value: string) => {
    const url = URL.parse(value);

    return url !== null &&
        ['http:', 'https:'].includes(url.protocol) &&
        url.username === '' &&
        url.password === '' &&
        url.port === '';
};

export class UrlSigner {
    #secret: string;
    #key?: CryptoKey;

    private constructor(secret: string) {
        this.#secret = secret;
    }

    /** Returns nothing if there is no secret, or one that is too short. */
    static from(secret?: string) {
        if (secret && secret.length >= MIN_SECRET_LENGTH) {
            return new UrlSigner(secret);
        }
    }

    async #getKey() {
        this.#key ??= await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(this.#secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign', 'verify'],
        );

        return this.#key;
    }

    /** Returns a link to `proxy` which leads to `url` for the next hour. */
    async wrap(proxy: string, url: string, now = Date.now()) {
        const expiry = now + LIFETIME_MS;
        const signature = await crypto.subtle.sign(
            'HMAC',
            await this.#getKey(),
            message(url, expiry),
        );

        const query = new URLSearchParams({
            url,
            sig: encodeBase64Url(signature),
            exp: String(expiry),
        });
        return `${proxy}?${query}`;
    }

    /** Returns the URL a link leads to, throws an HttpError if it's bad. */
    async unwrap(query: URLSearchParams, now = Date.now()) {
        const malformed = new HttpError('malformed url');
        const url = query.get('url');
        const expiry = query.get('exp');
        let signature;

        try {
            signature = decodeBase64Url(query.get('sig') ?? '');
        } catch {
            throw malformed;
        }

        if (
            !url || !isFetchable(url) ||
            !expiry || !/^\d{1,15}$/.test(expiry) ||
            signature.length === 0
        ) {
            throw malformed;
        }

        const valid = await crypto.subtle.verify(
            'HMAC',
            await this.#getKey(),
            signature,
            message(url, Number(expiry)),
        );
        if (!valid) {
            throw new HttpError('signature verification failed');
        }
        if (now > Number(expiry)) {
            throw new HttpError('URL expired', 410);
        }

        return url;
    }
}

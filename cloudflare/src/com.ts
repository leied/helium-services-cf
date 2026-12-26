// Component updates. Helium's own server does the work, this only keeps the
// browser's address and cookies out of it. The files it then downloads come
// straight from Helium: they are the same for everyone, and signed.

import type { Handler } from './env.ts';

const UPSTREAM = 'https://components.helium.computer/';
const MAX_BODY_BYTES = 64 * 1024;
const TIMEOUT_MS = 15_000;

const REQUEST_HEADERS = [
    'content-type',
    'user-agent',
    'x-goog-update-appid',
    'x-goog-update-interactivity',
    'x-goog-update-updater',
];

// the signature covers the exact bytes of the body, so that isn't touched
const RESPONSE_HEADERS = [
    'content-type',
    'etag',
    'x-cup-server-proof',
    'x-retry-after',
];

const text = (status: number, message: string, headers?: HeadersInit) =>
    new Response(`${message}\n`, { status, headers });

const pick = (headers: Headers, names: string[]) =>
    names.flatMap((name): [string, string][] => {
        const value = headers.get(name);
        return value === null ? [] : [[name, value]];
    });

const readBody = async (request: Request) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > MAX_BODY_BYTES) {
            return null;
        }
        chunks.push(chunk);
    }

    return new Blob(chunks).arrayBuffer();
};

export const handle: Handler = async (request) => {
    if (request.method !== 'POST') {
        return text(405, 'method not allowed', { Allow: 'POST' });
    }

    const body = await readBody(request);
    if (!body) {
        return text(413, 'too large');
    }

    try {
        const url = new URL(UPSTREAM);
        url.search = new URL(request.url).search;

        const response = await fetch(url, {
            method: 'POST',
            headers: pick(request.headers, REQUEST_HEADERS),
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        return new Response(response.body, {
            status: response.status,
            headers: [
                ...pick(response.headers, RESPONSE_HEADERS),
                ['Cache-Control', 'no-store'],
            ],
        });
    } catch {
        return text(502, 'could not reach the component server');
    }
};

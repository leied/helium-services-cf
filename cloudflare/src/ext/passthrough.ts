// Fetches extension downloads and store listings, without passing on who
// asked for them.

import { type ChromeVersions, userAgent } from './chrome-versions.ts';
import { HttpError } from './http.ts';
import { isCrxId } from './omaha.ts';
import type { UrlSigner } from './signed-url.ts';

const SNIPPET_URL = 'https://chromewebstore.googleapis.com/v2/items';

const REQUEST_HEADERS = [
    'range',
    'if-match',
    'if-none-match',
    'if-modified-since',
    'if-range',
];

const RESPONSE_HEADERS = [
    'content-type',
    'etag',
    'last-modified',
    'accept-ranges',
    'vary',
    'content-range',
];

const filtered = (from: Headers, names: string[]) =>
    new Headers(
        names
            .map((name) => [name, from.get(name)] as const)
            .filter((header): header is [string, string] => header[1] !== null),
    );

const forward = async (
    name: string,
    url: string,
    init: RequestInit,
    chrome: ChromeVersions,
    ctx: ExecutionContext,
) => {
    await chrome.load(ctx);
    const version = chrome.pick();
    const headers = new Headers(init.headers);
    headers.set('accept', '*/*');
    if (version) {
        headers.set('user-agent', userAgent(version));
    }

    let upstream;
    try {
        upstream = await fetch(url, { ...init, headers });
    } catch (error) {
        console.error(`${name}:`, String(error));
        throw new HttpError(`${name} failed`, 502);
    }

    return new Response(upstream.body, {
        status: upstream.status,
        headers: filtered(upstream.headers, RESPONSE_HEADERS),
    });
};

export const download = async (
    request: Request,
    signer: UrlSigner | undefined,
    chrome: ChromeVersions,
    ctx: ExecutionContext,
) => {
    if (request.method !== 'GET') {
        throw new HttpError('method not allowed', 405);
    }
    if (!signer) {
        throw new HttpError('content proxying is disabled', 404);
    }

    const url = await signer.unwrap(new URL(request.url).searchParams);
    const headers = filtered(request.headers, REQUEST_HEADERS);
    // Ranges are about the file as it is, not about a compressed copy, and
    // the cache would drop them.
    headers.set('accept-encoding', 'identity');

    const init = { headers, cache: 'no-store' as const };
    return forward('download', url, init, chrome, ctx);
};

export const snippet = (
    request: Request,
    chrome: ChromeVersions,
    ctx: ExecutionContext,
) => {
    if (request.method !== 'GET' && request.method !== 'POST') {
        throw new HttpError('method not allowed', 405);
    }

    const id = new URL(request.url).searchParams.get('id') ?? '';
    if (!isCrxId(id)) {
        throw new HttpError('missing or invalid extension id');
    }

    const url = `${SNIPPET_URL}/${id}:fetchItemSnippet`;
    const init = {
        method: 'POST',
        headers: {
            'content-type': 'application/x-protobuf',
            'x-http-method-override': 'GET',
        },
        // a protobuf message with the id, 32 bytes long, as its first field
        body: `\x0a\x20${id}`,
    };
    return forward('snippet request', url, init, chrome, ctx);
};

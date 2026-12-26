// Block lists are static files, refreshed every few hours. This gets the rest
// from its source while the browser waits: lists that were too large or not
// reachable when the static files were made, and the small patches uBlock
// updates its lists with, which only exist for a few days.

import type { Env, Handler } from './env.ts';

// written by scripts/static/filter-lists.ts, and the only places this Worker
// will fetch anything from
type Sources = {
    lists: Record<string, string[]>;
    patches: Record<string, string[]>;
};

const TIMEOUT_MS = 15_000;
const PATCH_NAME = /^[\w-][\w.-]*\.patch$/;

const text = (status: number, message: string, headers?: HeadersInit) =>
    new Response(`${message}\n`, { status, headers });

// the static files can't change without a new version of the Worker
let sources: Sources | undefined;

const getSources = async (env: Env, origin: string) => {
    if (!sources) {
        const response = await env.ASSETS.fetch(`${origin}/ubo/sources.json`);
        if (!response.ok) {
            throw new Error(`no sources.json: ${response.status}`);
        }
        sources = await response.json<Sources>();
    }

    return sources;
};

const findURLs = ({ lists, patches }: Sources, path: string) => {
    if (Object.hasOwn(lists, path)) {
        return lists[path];
    }

    const slash = path.lastIndexOf('/') + 1;
    const [dir, name] = [path.slice(0, slash), path.slice(slash)];
    if (Object.hasOwn(patches, dir) && PATCH_NAME.test(name)) {
        return patches[dir].map((base) => base + name);
    }
};

// Whichever source answers first wins, like upstream. The body is passed on
// as it arrives, because one of the lists is too large to hold on to.
const fetchFirst = async (urls: string[]) => {
    const attempts = [...new Set(urls)].map((url) => {
        const controller = new AbortController();
        const response = (async () => {
            const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
            const response = await fetch(url, {
                signal: controller.signal,
                cf: { cacheEverything: true },
            }).finally(() => clearTimeout(timeout));

            // some hosts have a friendly web page for files they don't have
            const type = response.headers.get('content-type') ?? '';
            if (response.status !== 200 || /html/i.test(type)) {
                controller.abort();
                throw new Error(`${response.status} ${type}`);
            }

            return { response, controller };
        })();

        return { controller, response };
    });

    try {
        const winner = await Promise.any(attempts.map((a) => a.response));
        for (const { controller } of attempts) {
            if (controller !== winner.controller) {
                controller.abort();
            }
        }
        return winner.response;
    } catch {
        return null;
    }
};

export const handle: Handler = async (request, env) => {
    const { origin, pathname } = new URL(request.url);
    const urls = findURLs(
        await getSources(env, origin),
        pathname.slice('/ubo/'.length),
    );
    if (!urls) {
        return text(404, 'not found');
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return text(405, 'method not allowed', { Allow: 'GET, HEAD' });
    }

    const response = await fetchFirst(urls);
    if (!response) {
        // uBlock asks for patches that aren't out yet, and expects a 404
        return pathname.endsWith('.patch')
            ? text(404, 'not found')
            : text(502, 'could not reach the source of this list');
    }

    const headers = new Headers({
        'Cache-Control': 'public, max-age=3600',
        'Content-Type': 'text/plain; charset=utf-8',
    });
    const etag = response.headers.get('etag');
    if (etag) {
        headers.set('ETag', etag);
    }

    if (request.method === 'HEAD') {
        await response.body?.cancel();
        return new Response(null, { headers });
    }

    return new Response(response.body, { headers });
};

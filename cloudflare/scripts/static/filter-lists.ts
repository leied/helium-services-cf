// Runs upstream's own block list service (../../../svc/ubo) in this process
// and saves everything it would have served. Its manifest, paths and
// allow-list stay upstream's, so they keep matching what Helium asks for.

import { mkdir, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import * as Posix from 'node:path/posix';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import { download, isHtml } from './download.ts';

export type Sources = {
    /** lists that are not in the static files, and where to get them */
    lists: Record<string, readonly string[]>;
    /** folders with differential updates, and where those live */
    patches: Record<string, string[]>;
};

type Asset = { contentURL: string | string[]; patchURLs?: string[] };
type Service = { default: { fetch(request: Request): Promise<Response> } };
type Allowlist = {
    getURLsForPath(path: string): readonly string[] | undefined;
};

const UPSTREAM = '../../../svc/ubo';
const CONCURRENCY = 12;
// the most Cloudflare takes per static file
const MAX_BYTES = 25 * 1024 * 1024;
// A few of the smaller hosts are always having a bad day. If this many are
// gone the problem is on our side, and the previous deployment is better.
const MAX_FAILED = 0.2;

// Upstream takes whichever source answers first. Give the others a head start
// over jsDelivr, which can be half a day behind, and over the uncompiled
// uBlock lists, which come in a dozen pieces and without any patches.
const HEAD_START_MS = 3000;
const LAST_RESORT =
    /^https:\/\/(cdn\.jsdelivr\.net\/gh|ublockorigin\.github\.io\/uAssets)\//;

const failures = new Map<string, string>();

const fetchSource = async (
    input: string | URL | Request,
    init?: RequestInit,
) => {
    const url = String(input);
    const signal = init?.signal ?? undefined;
    if (LAST_RESORT.test(url)) {
        await sleep(HEAD_START_MS, undefined, { signal });
    }

    try {
        const bytes = await download(url, { signal });
        if (isHtml(bytes)) {
            throw new Error('got a web page instead of a list');
        }
        if (bytes.length === 0) {
            throw new Error('empty');
        }
        return new Response(bytes);
    } catch (e) {
        if (!signal?.aborted) {
            failures.set(url, (e as Error).message);
        }
        throw e;
    }
};

const load = async (baseUrl: string) => {
    registerHooks({
        resolve: (specifier, context, next) =>
            next(
                specifier === '@std/path/posix'
                    ? 'node:path/posix'
                    : specifier,
                context,
            ),
    });

    // anything else from upstream's README works too, like UBO_ASSETS_JSON_URL
    const env = { ...process.env, UBO_PROXY_BASE_URL: baseUrl };
    Object.assign(globalThis, {
        Deno: { env: { get: (name: keyof typeof env) => env[name] } },
    });

    // Cloudflare compresses by itself, so save upstream the effort
    Object.assign(zlib, {
        brotliCompress: (
            text: string,
            _: unknown,
            done: (error: null, data: Buffer) => void,
        ) => done(null, Buffer.from(text)),
    });

    // upstream is a server with chores to do now and then, which would keep
    // this process from ever ending
    const { setInterval } = globalThis;
    Object.assign(globalThis, {
        setInterval: (...args: Parameters<typeof setInterval>) =>
            setInterval(...args).unref(),
    });

    const service: Service = await import(`${UPSTREAM}/main.ts`);
    const allowlist: Allowlist = await import(`${UPSTREAM}/lib/allowlist.ts`);
    globalThis.setInterval = setInterval;

    return { service: service.default, allowlist };
};

const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

const getPatchDirs = (
    path: string,
    text: string,
    urls: readonly string[],
    asset: Asset,
    baseUrl: string,
) => {
    let diffPath = text
        .match(/^! Diff-Path: *([\w./-]+\.patch)(?:#|\s|$)/m)?.[1];
    // some sources of a list have this line and some don't
    diffPath ??= asset.patchURLs && '../patches/x.patch';
    if (!diffPath) {
        return {};
    }

    const good = urls.filter((url) => !LAST_RESORT.test(url));
    const sources = [
        ...new Set(
            (good.length > 0 ? good : urls)
                .map((url) => dirOf(new URL(diffPath, url).href)),
        ),
    ];

    // where upstream serves patches
    const dirs = [dirOf(Posix.join(Posix.dirname(path), diffPath))];
    // Where uBlock looks for them, which isn't the same: the patchURLs in
    // upstream's manifest lack the slash at the end, so ../ goes up twice.
    for (const base of asset.patchURLs ?? []) {
        const { href } = new URL(diffPath, base);
        if (href.startsWith(baseUrl)) {
            dirs.push(dirOf(href.slice(baseUrl.length)));
        }
    }

    return Object.fromEntries(dirs.map((dir) => [dir, sources]));
};

// Paths are as they appear in a URL. Cloudflare wants files to have the name
// that the URL stands for. Lists can include whatever they like, so this is
// null for paths that would end up in the wrong place.
const getFileName = (path: string) => {
    try {
        const name = decodeURIComponent(path);
        return Posix.join('/', name) === `/${name}`
                && name.split('/').length === path.split('/').length
            ? name
            : null;
    } catch {
        return null;
    }
};

const getIncludes = (path: string, text: string) =>
    [...text.matchAll(/^!#include +(\S+)/gm)]
        .map(([, include]) => Posix.join(Posix.dirname(path), include));

export const build = async (outDir: string, baseUrl: string) => {
    const { service, allowlist } = await load(baseUrl);
    globalThis.fetch = fetchSource;

    const get = async (path: string) => {
        const response = await service.fetch(
            new Request(new URL(path, 'http://localhost/'), {
                headers: { 'accept-encoding': 'br' },
            }),
        );
        return response.ok ? await response.text() : null;
    };

    const save = async (name: string, text: string) => {
        const file = join(outDir, name);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
    };

    // upstream checks this one against a hash, so there's no doubt about it
    const manifestText = await get('assets.json');
    if (!manifestText) {
        throw new Error('could not get assets.json');
    }
    await save('assets.json', manifestText);

    const queue: { path: string; asset: Asset }[] = [];
    for (const [id, asset] of Object.entries<Asset>(JSON.parse(manifestText))) {
        const url = [asset.contentURL].flat()[0];
        if (id !== 'assets.json') {
            if (!url.startsWith(baseUrl)) {
                throw new Error(`${id} is not on ${baseUrl}: ${url}`);
            }
            queue.push({ path: url.slice(baseUrl.length), asset });
        }
    }

    const saved: string[] = [];
    const live: { path: string; reasons: string[] }[] = [];
    let failed = 0;
    const sources: Sources = { lists: {}, patches: {} };
    const seen = new Set(queue.map(({ path }) => path));

    const crawl = async ({ path, asset }: (typeof queue)[number]) => {
        const urls = allowlist.getURLsForPath(path) ?? [];
        const text = await get(path);
        const size = Buffer.byteLength(text ?? '');
        const name = getFileName(path);

        if (text === null) {
            failed++;
            const reasons = urls.map((url) => `${url}: ${failures.get(url)}`);
            live.push({ path, reasons });
            sources.lists[path] = urls;
        } else if (size > MAX_BYTES) {
            live.push({ path, reasons: [`${size} bytes is too large`] });
            sources.lists[path] = urls;
        } else if (name === null) {
            live.push({ path, reasons: ['cannot be a file name'] });
            sources.lists[path] = urls;
        } else {
            await save(name, text);
            saved.push(path);
        }

        Object.assign(
            sources.patches,
            getPatchDirs(path, text ?? '', urls, asset, baseUrl),
        );

        for (const include of getIncludes(path, text ?? '')) {
            // upstream decides which ones are fine
            if (!seen.has(include) && allowlist.getURLsForPath(include)) {
                seen.add(include);
                queue.push({ path: include, asset: { contentURL: [] } });
            }
        }
    };

    const work = async () => {
        for (let next; (next = queue.shift());) {
            await crawl(next);
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));

    if (failed > seen.size * MAX_FAILED) {
        throw new Error(
            `could not get ${failed} of ${seen.size} lists:\n`
                + live.flatMap(({ reasons }) => reasons).join('\n'),
        );
    }

    // in a fixed order, so the file only changes when its content does
    const sort = <T>(record: Record<string, T>) =>
        Object.fromEntries(
            Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1),
        );
    await save(
        'sources.json',
        JSON.stringify({
            lists: sort(sources.lists),
            patches: sort(sources.patches),
        }),
    );

    return { saved: saved.sort(), live };
};

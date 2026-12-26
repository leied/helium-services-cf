// A port of ../../../svc/extension-proxy, which stands between the browser
// and the Chrome Web Store so that Google doesn't get to know who has which
// extensions.

import type { Env, Handler } from '../env.ts';
import { answer } from './check.ts';
import { ChromeVersions } from './chrome-versions.ts';
import { Cup, type CupKey } from './cup.ts';
import { HttpError, readBody, text } from './http.ts';
import { Pool } from './mixins.ts';
import * as Omaha from './omaha.ts';
import * as Passthrough from './passthrough.ts';
import { UrlSigner } from './signed-url.ts';
import * as Update2 from './update2.ts';

const decode = async (request: Request) => {
    switch (request.method) {
        case 'GET':
            return Update2.decodeQuery(new URL(request.url).searchParams);
        case 'POST': {
            // says how many apps there are before anything has to be read
            const ids = request.headers.get('x-goog-update-appid') ?? '';
            if (ids.split(',').length > Omaha.MAX_APPS) {
                throw new HttpError('too many apps');
            }

            const body = await readBody(request, Omaha.MAX_BODY_BYTES);
            return { apps: Omaha.decodeRequest(body), redirect: false };
        }
        default:
            throw new HttpError('use POST or GET', 405);
    }
};

const encode = (method: string, redirect: boolean, answers: Omaha.Answer[]) => {
    if (redirect) {
        const [{ updatecheck }] = answers;
        if (updatecheck?.status !== 'ok') {
            throw new HttpError('no package', 404);
        }

        return new Response(null, {
            status: 302,
            headers: { Location: updatecheck.url },
        });
    }

    return method === 'GET'
        ? new Response(Update2.encodeXml(answers), {
            headers: { 'Content-Type': 'text/xml; charset=utf-8' },
        })
        : new Response(Omaha.encodeResponse(answers), {
            headers: { 'Content-Type': 'application/json' },
        });
};

const NO_CACHE = {
    'Cache-Control': 'no-cache, no-store, max-age=0, must-revalidate',
    'Pragma': 'no-cache',
};

/** `cupKey` is what answers have to be signed with to be believed. */
export const createHandler = (cupKey: CupKey): Handler => {
    // These outlive a request, but only for as long as Cloudflare keeps this
    // copy of the Worker running. Nothing breaks when they are gone.
    const chrome = new ChromeVersions();
    const google = { cup: new Cup(cupKey), chrome, pool: new Pool() };
    let signer: UrlSigner | undefined;

    const update = async (
        request: Request,
        signer: UrlSigner | undefined,
        ctx: ExecutionContext,
    ) => {
        const { apps, redirect } = await decode(request);
        const proxy = new URL('/ext/proxy', request.url).href;
        // like upstream, sends clients straight to Google without a secret
        const signUrl = async (url: string) =>
            signer ? await signer.wrap(proxy, url) : url;

        const answers = await answer(apps, google, signUrl, ctx);
        return encode(request.method, redirect, answers);
    };

    const route = async (
        pathname: string,
        request: Request,
        env: Env,
        ctx: ExecutionContext,
    ) => {
        signer ??= UrlSigner.from(env.HMAC_SECRET);

        switch (pathname) {
            case '/ext/':
                return update(request, signer, ctx);
            case '/ext/proxy':
                return Passthrough.download(request, signer, chrome, ctx);
            case '/ext/cws_snippet':
                return Passthrough.snippet(request, chrome, ctx);
            case '/ext/health':
                return text(200, 'ok');
            default:
                throw new HttpError('not found', 404);
        }
    };

    return async (request, env, ctx) => {
        let { pathname } = new URL(request.url);
        if (pathname === '/ext') {
            pathname += '/';
        }

        let response;
        try {
            response = await route(pathname, request, env, ctx);
        } catch (error) {
            if (!(error instanceof HttpError)) {
                throw error;
            }

            const { status, message } = error;
            response = text(status, `error ${status}: ${message}`);
        }

        if (pathname === '/ext/') {
            for (const [name, value] of Object.entries(NO_CACHE)) {
                response.headers.set(name, value);
            }
        }

        return response;
    };
};

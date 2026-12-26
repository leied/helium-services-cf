import type { Env } from './env.ts';
import * as Com from './com.ts';
import * as Ext from './ext/index.ts';
import * as RateLimit from './rate-limit.ts';
import * as Ubo from './ubo.ts';

const findHandler = (pathname: string) => {
    if (pathname === '/ext' || pathname.startsWith('/ext/')) {
        return Ext.handle;
    }
    if (pathname === '/com') {
        return Com.handle;
    }
    // block lists normally come straight from the static files, so this only
    // sees the ones that are missing there
    if (pathname.startsWith('/ubo/')) {
        return Ubo.handle;
    }
};

const route = async (request: Request, env: Env, ctx: ExecutionContext) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/') {
        return Response.redirect('https://helium.computer/', 302);
    }

    const handle = findHandler(pathname);
    if (!handle) {
        return new Response('not found\n', { status: 404 });
    }

    // these all make requests to others
    return await RateLimit.refuse(request, env.LIMITER) ??
        await handle(request, env, ctx);
};

export default {
    async fetch(request, env, ctx) {
        const response = await route(request, env, ctx);
        const headers = new Headers(response.headers);
        headers.set('Strict-Transport-Security', 'max-age=63072000');

        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
    },
} satisfies ExportedHandler<Env>;

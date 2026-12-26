import type { Env } from './env.ts';
import * as Com from './com.ts';
import * as Ext from './ext/index.ts';
import * as Ubo from './ubo.ts';

const route = (request: Request, env: Env, ctx: ExecutionContext) => {
    const { pathname } = new URL(request.url);

    if (pathname === '/') {
        return Response.redirect('https://helium.computer/', 302);
    }
    if (pathname === '/ext' || pathname.startsWith('/ext/')) {
        return Ext.handle(request, env, ctx);
    }
    if (pathname === '/com') {
        return Com.handle(request, env, ctx);
    }
    // block lists normally come straight from the static files, so this only
    // sees the ones that are missing there
    if (pathname.startsWith('/ubo/')) {
        return Ubo.handle(request, env, ctx);
    }

    return new Response('not found\n', { status: 404 });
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

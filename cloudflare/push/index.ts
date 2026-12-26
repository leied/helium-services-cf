// Web push server, a port of ../../svc/minipush.

import * as HTTP from '../../svc/minipush/lib/util/http.ts';
import * as RateLimit from '../src/rate-limit.ts';
import type { Hub } from './hub.ts';
import * as Upstream from './upstream.ts';
import * as Webpush from './webpush.ts';

export { Hub } from './hub.ts';

type Env = {
    HUB: DurableObjectNamespace<Hub>;
    LIMITER: RateLimit;
};

const connect = async (request: Request, hub: DurableObjectStub<Hub>) => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response(null, { status: HTTP.status.UPGRADE_REQUIRED });
    }

    try {
        return await hub.fetch(request);
    } catch {
        return new Response(null, {
            status: HTTP.status.SERVICE_UNAVAILABLE,
            headers: { 'Retry-After': '30' },
        });
    }
};

export default {
    async fetch(request, env) {
        const problem = Upstream.checkSecrets();
        if (problem) {
            return new Response(`not configured: ${problem}\n`, {
                status: HTTP.status.SERVICE_UNAVAILABLE,
            });
        }

        // The hub has limits of its own, like upstream. This one is checked
        // before it gets woken up.
        const refused = await RateLimit.refuse(request, env.LIMITER);
        if (refused) {
            return refused;
        }

        const upstream = await Upstream.load();
        const hub = env.HUB.getByName('hub');

        // Everything is below the path of the base url.
        const base = new URL(upstream.config.baseUrl).pathname
            .replace(/\/$/, '');
        const { pathname } = new URL(request.url);
        const [root, action, ...params] = pathname.startsWith(base)
            ? pathname.slice(base.length).split('/')
            : ['?'];
        if (root === '') {
            const route = `${request.method} /${action ?? ''}`;
            if (route === 'GET /' && params.length === 0) {
                return connect(request, hub);
            } else if (route === 'GET /healthcheck' && params.length === 0) {
                return new Response(null, { status: HTTP.status.NO_CONTENT });
            } else if (route === 'POST /wpush' && params.length === 2) {
                return Webpush.handlePush(request, params, upstream, hub);
            } else if (route === 'DELETE /m' && params.length === 1) {
                return Webpush.handleDeletion(params, upstream, hub);
            }
        }

        return new Response(null, { status: HTTP.status.NOT_FOUND });
    },
} satisfies ExportedHandler<Env>;

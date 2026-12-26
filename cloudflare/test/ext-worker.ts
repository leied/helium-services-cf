// The extension proxy as the tests run it: the same code, but it trusts the
// key of a made-up Google. Every hostname gets a proxy of its own, so that
// tests don't see what others left in memory.

import type { Env, Handler } from '../src/env.ts';
import { createHandler } from '../src/ext/handler.ts';

const proxies = new Map<string, Handler>();

export default {
    fetch(request, env, ctx) {
        const { hostname } = new URL(request.url);
        const proxy = proxies.get(hostname) ??
            createHandler({ VERSION: 16, KEY: env.TEST_CUP_KEY });
        proxies.set(hostname, proxy);

        return proxy(request, env, ctx);
    },
} satisfies ExportedHandler<Env & { TEST_CUP_KEY: string }>;

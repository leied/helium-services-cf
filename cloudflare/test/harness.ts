// Runs the real Workers from the real wrangler configs in a local workerd.
// Everything a Worker fetches goes through `upstream`, so no test ever
// touches the network.

import { fileURLToPath } from 'node:url';
import { createTestHarness, experimental_readRawConfig } from 'wrangler';

export const ORIGIN = 'https://helium.services.edlei.dev';

type Upstream = (request: Request) => Response | Promise<Response>;

type Options = {
    /** config file name, relative to cloudflare/ */
    config: 'wrangler.jsonc' | 'wrangler.push.jsonc';
    /** entry file to use in place of the one in the config */
    main?: string;
    /** vars and secrets on top of the ones in the config */
    vars?: Record<string, string>;
    /** requests per minute, no test should run into it by accident */
    limit?: number;
    /** folder to serve in place of the static files */
    assets?: string;
    upstream?: Upstream;
};

const root = fileURLToPath(new URL('..', import.meta.url));

export const start = async (options: Options) => {
    const { rawConfig } = experimental_readRawConfig({
        config: `${root}/${options.config}`,
    });

    const config = {
        ...rawConfig,
        main: options.main ?? rawConfig.main,
        vars: { ...rawConfig.vars, ...options.vars },
    };
    delete config.env;
    // the custom domain would only be used to pick a Worker, and there is one
    delete config.routes;
    for (const { simple } of config.ratelimits ?? []) {
        simple.limit = options.limit ?? 100_000;
    }
    if (config.assets) {
        config.assets = {
            ...config.assets,
            directory: options.assets ?? `${root}/test/fixtures/assets`,
        };
    }

    const refuse: Upstream = (request) => {
        throw new Error(`unexpected request: ${request.method} ${request.url}`);
    };
    const state = { upstream: options.upstream ?? refuse };

    // the harness sends every outgoing request of the Worker through here
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (
        input: string | URL | Request,
        init?: RequestInit,
    ) => await state.upstream(new Request(input, init));

    const server = createTestHarness({ root, workers: [{ config }] });
    const { url } = await server.listen();

    return {
        server,
        /** address to open WebSockets on */
        url,
        /** the Worker sees the path on the real hostname */
        fetch: (path: string, init?: Parameters<typeof server.fetch>[1]) =>
            server.fetch(new URL(path, ORIGIN).href, {
                redirect: 'manual',
                ...init,
            }),
        setUpstream: (upstream: Upstream) => {
            state.upstream = upstream;
        },
        close: async () => {
            await server.close();
            globalThis.fetch = realFetch;
        },
    };
};

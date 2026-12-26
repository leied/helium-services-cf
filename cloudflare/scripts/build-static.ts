// Collects everything that can be served as a plain file into one folder:
// block lists, spelling dictionaries and bangs. A GitHub workflow reruns this
// every few hours, see ../../.github/workflows/cloudflare.yml.

import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { experimental_readRawConfig } from 'wrangler';
import * as Bangs from './static/bangs.ts';
import * as Dictionaries from './static/dictionaries.ts';
import * as FilterLists from './static/filter-lists.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cacheDir = join(root, 'node_modules/.cache/helium-services');
const buildDir = join(cacheDir, `build-${process.pid}`);

const readConfig = () => {
    const { rawConfig } = experimental_readRawConfig({
        config: join(root, 'wrangler.jsonc'),
    });
    const route = rawConfig.routes?.[0];
    const directory = rawConfig.assets?.directory;
    if (typeof route !== 'object' || !directory) {
        throw new Error('no custom domain or assets in wrangler.jsonc');
    }

    return {
        origin: `https://${route.pattern}`,
        outDir: join(root, directory),
    };
};

// Cloudflare guesses the type from the file name. Block lists are text no
// matter what they are called.
const getHeaders = (lists: string[]) => {
    const odd = lists.filter((path) => !path.endsWith('.txt'));

    return `/*
  Strict-Transport-Security: max-age=63072000

/bangs.json
  Cache-Control: public, max-age=86400, stale-if-error=604800
  Access-Control-Allow-Origin: *

/ubo/*
  Cache-Control: public, max-age=3600

/dict/*
  Cache-Control: public, max-age=86400
${
        odd.map((path) => `
/ubo/${path}
  Content-Type: text/plain; charset=utf-8
`).join('')
    }`;
};

const build = async () => {
    const { origin, outDir } = readConfig();
    await mkdir(buildDir, { recursive: true });
    const write = (name: string, text: string) =>
        writeFile(join(buildDir, name), text);

    const parts = [
        Bangs.build(),
        Dictionaries.build(join(buildDir, 'dict'), cacheDir),
        FilterLists.build(join(buildDir, 'ubo'), `${origin}/ubo/`),
    ] as const;
    // if one fails the others are still writing, let them finish
    await Promise.allSettled(parts);
    const [bangs, dictionaries, lists] = await Promise.all(parts);

    const status = {
        built_at: new Date().toISOString(),
        bangs: { count: bangs.count, source: bangs.source },
        dictionaries,
        // the ones under `live` are fetched when asked for, see ../src/ubo.ts
        lists: { count: lists.saved.length, live: lists.live },
    };

    await write('bangs.json', bangs.text);
    await write('robots.txt', 'User-agent: *\nDisallow: /\n');
    await write('_headers', getHeaders(lists.saved));
    await write('status.json', `${JSON.stringify(status, null, 2)}\n`);

    // only replace the last one now that nothing can go wrong anymore
    await rm(outDir, { recursive: true, force: true });
    await mkdir(dirname(outDir), { recursive: true });
    await rename(buildDir, outDir);

    return status;
};

try {
    console.log(JSON.stringify(await build(), null, 2));
} catch (e) {
    console.error(e);
    process.exitCode = 1;
} finally {
    await rm(buildDir, { recursive: true, force: true });
}

// Creates the secrets which the Workers need, on Cloudflare. Run it once,
// after the first deployment.
//
// Secrets that exist are never replaced: every push subscription is tied to
// them, and there's no way to read them back. So if it's not certain which
// ones there are, this stops.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SECRETS = {
    'wrangler.jsonc': ['HMAC_SECRET'],
    'wrangler.push.jsonc': ['MINIPUSH_HMAC_SECRET', 'MINIPUSH_ENDPOINT_SECRET'],
};

const root = fileURLToPath(new URL('..', import.meta.url).href);

// 32 characters, MINIPUSH_ENDPOINT_SECRET has to be exactly that long
const generate = () => randomBytes(24).toString('base64url');

const wrangler = (args: string[], input = '') => {
    const { status, stdout } = spawnSync(
        process.execPath,
        ['node_modules/wrangler/bin/wrangler.js', ...args],
        {
            cwd: root,
            input,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'inherit'],
        },
    );
    if (status !== 0) {
        console.error(stdout);
        console.error(
            `wrangler ${args.slice(0, 2).join(' ')} failed. Did you run`
                + ' `pnpm run deploy` first?',
        );
        process.exit(1);
    }

    return stdout;
};

for (const [config, names] of Object.entries(SECRETS)) {
    const list = wrangler(['secret', 'list', '-c', config, '--format', 'json']);
    const existing = (JSON.parse(list) as { name: string }[])
        .map(({ name }) => name);
    const missing = names.filter((name) => !existing.includes(name));

    if (missing.length > 0) {
        const values = missing.map((name) => [name, generate()]);
        wrangler(
            ['secret', 'bulk', '-c', config],
            JSON.stringify(Object.fromEntries(values)),
        );
    }

    for (const name of names) {
        console.log(`${name}: ${missing.includes(name) ? 'created' : 'kept'}`);
    }
}

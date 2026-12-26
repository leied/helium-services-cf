// In a file of its own because upstream's service remembers failures.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a build that is missing too much fails', async () => {
    const manifest = JSON.stringify(
        Object.fromEntries(
            Array.from({ length: 10 }, (_, i) => [
                `list-${i}`,
                {
                    content: 'filters',
                    contentURL: `https://${i}.example/l.txt`,
                },
            ]),
        ),
    );
    process.env.UBO_ASSETS_JSON_URL = 'https://manifest.example/assets.json';
    process.env.UBO_ASSETS_JSON_SHA256 = createHash('sha256')
        .update(manifest)
        .digest('hex');
    globalThis.fetch = async (input) => {
        const { host } = new URL(String(input));
        return host === 'manifest.example'
            ? new Response(manifest)
            : new Response('! list', { status: host < '3' ? 403 : 200 });
    };

    const dir = await mkdtemp(join(tmpdir(), 'lists-'));
    try {
        const { build } = await import('../scripts/static/filter-lists.ts');
        await assert.rejects(
            build(dir, 'https://helium.example/ubo/'),
            /could not get 3 of 10 lists:\n.*example\/l\.txt: HTTP 403/,
        );
    } finally {
        await rm(dir, { recursive: true });
    }
});

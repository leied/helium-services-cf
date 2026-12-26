import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from '../scripts/static/dictionaries.ts';

test('dictionaries and their licences are taken from the tarball', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dictionaries-'));
    try {
        const script = await readFile(
            new URL('../../svc/nginx/refresh-dicts.sh', import.meta.url),
            'utf8',
        );
        const commit = script.match(/DICT_COMMIT="(\w+)"/)?.[1];

        const source = join(dir, 'source');
        await mkdir(join(source, 'af_ZA'), { recursive: true });
        const names = [
            ...Array.from({ length: 40 }, (_, i) => `xx-XX-${i}-0.bdic`),
            'xx_XX.dic',
            'xx_XX.aff',
            'update_dictionaries.py',
            'COPYING.MIT',
            'README_xx_XX.txt',
            'af_ZA/README-af-ZA.txt',
            'af_ZA/af-ZA.dic',
        ];
        for (const name of names) {
            await writeFile(join(source, name), name);
        }

        // already downloaded, so there is no need for the network
        const tarball = join(dir, `dictionaries-${commit}.tar.gz`);
        execFileSync('tar', ['-czf', tarball, '-C', source, '.']);

        const out = join(dir, 'out');
        assert.deepEqual(await build(out, dir), { count: 40, commit });

        const files = (await readdir(out, { recursive: true }))
            .filter((name) => !name.endsWith('.bdic'))
            .sort();
        assert.deepEqual(files, [
            'COPYING.MIT',
            'README_xx_XX.txt',
            'af_ZA',
            'af_ZA/README-af-ZA.txt',
            'index.html',
        ]);
        assert.equal(
            await readFile(join(out, 'xx-XX-7-0.bdic'), 'utf8'),
            'xx-XX-7-0.bdic',
        );

        const index = await readFile(join(out, 'index.html'), 'utf8');
        assert.match(index, /<a href="xx-XX-7-0\.bdic">/);
        assert.match(index, new RegExp(`hunspell_dictionaries/\\+/${commit}`));
    } finally {
        await rm(dir, { recursive: true });
    }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const BASE = 'https://helium.example/ubo/';
const MANIFEST_URL = 'https://manifest.example/assets.json';

const filler = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
        `filler-${i}`,
        { content: 'filters', contentURL: `https://ok.example/${i}.txt` },
    ]),
);

const manifest = JSON.stringify({
    'assets.json': { content: 'internal', contentURL: 'https://x.example/a' },
    'suffixes.dat': {
        content: 'internal',
        contentURL: ['https://ok.example/suffixes.dat', 'assets/suffixes.dat'],
    },
    patched: {
        content: 'filters',
        contentURL: 'https://a.example/filters/patched.txt',
        cdnURLs: [
            'https://b.example/filters/patched.txt',
            'https://cdn.jsdelivr.net/gh/u/r@main/filters/patched.txt',
        ],
        patchURLs: ['https://b.example/filters/'],
    },
    split: { content: 'filters', contentURL: 'https://ok.example/d/split.txt' },
    broken: {
        content: 'filters',
        contentURL: 'https://bad.example/gone.txt',
        cdnURLs: ['https://bad.example/page.txt'],
    },
    huge: { content: 'filters', contentURL: 'https://ok.example/huge.txt' },
    ...filler,
});

const files: Record<string, string> = {
    [MANIFEST_URL]: manifest,
    'https://ok.example/suffixes.dat': 'com\n',
    'https://a.example/filters/patched.txt': '<!DOCTYPE html>moved',
    'https://b.example/filters/patched.txt':
        '! Diff-Path: ../patches/2026.1.2.3.patch#patched\n||b.example^\n',
    'https://cdn.jsdelivr.net/gh/u/r@main/filters/patched.txt': 'stale\n',
    'https://ok.example/d/split.txt':
        '!#include sub%20folder/one.txt\n!#include https://evil.example/x\n'
        + '!#include up%2F..%2Fup.txt\n',
    'https://ok.example/d/sub%20folder/one.txt': '||one.example^\n',
    'https://ok.example/d/up%2F..%2Fup.txt': '||up.example^\n',
    'https://bad.example/page.txt': '\n <html>go away</html>',
    'https://ok.example/huge.txt': 'x'.repeat(25 * 1024 * 1024 + 1),
    ...Object.fromEntries(
        Object.keys(filler).map((_, i) => [`https://ok.example/${i}.txt`, '!']),
    ),
};

let dir: string;
let result: Awaited<
    ReturnType<typeof import('../scripts/static/filter-lists.ts').build>
>;
const asked = new Set<string>();

before(async () => {
    process.env.UBO_ASSETS_JSON_URL = MANIFEST_URL;
    process.env.UBO_ASSETS_JSON_SHA256 = createHash('sha256')
        .update(manifest)
        .digest('hex');
    globalThis.fetch = async (input) => {
        asked.add(String(input));
        const body = files[String(input)];
        return new Response(body, { status: body === undefined ? 404 : 200 });
    };

    dir = await mkdtemp(join(tmpdir(), 'lists-'));
    // imported late, it holds on to the fetch from above
    const { build } = await import('../scripts/static/filter-lists.ts');
    result = await build(dir, BASE);
});
after(() => rm(dir, { recursive: true }));

const paths = async () => {
    const assets = JSON.parse(await readFile(join(dir, 'assets.json'), 'utf8'));
    return (id: string) => {
        const url: string = [assets[id].contentURL].flat()[0];
        assert.ok(url.startsWith(BASE), url);
        return url.slice(BASE.length);
    };
};

test('every list in the manifest is stored where it points to', async () => {
    const pathOf = await paths();
    for (const id of ['suffixes.dat', 'patched', 'split', 'filler-3']) {
        assert.ok(result.saved.includes(pathOf(id)), id);
        assert.ok((await stat(join(dir, pathOf(id)))).size > 0, id);
    }
});

test('the freshest working source is used', async () => {
    const pathOf = await paths();
    assert.match(
        await readFile(join(dir, pathOf('patched')), 'utf8'),
        /b\.example/,
    );
});

test('included lists are stored under their real name', async () => {
    const pathOf = await paths();
    const folder = pathOf('split').replace(/split\.txt$/, '');
    assert.equal(
        await readFile(join(dir, folder, 'sub folder/one.txt'), 'utf8'),
        '||one.example^\n',
    );
    assert.ok(![...asked].some((url) => url.includes('evil.example')));
});

test('the rest is left to the Worker', async () => {
    const pathOf = await paths();
    const { lists, patches } = JSON.parse(
        await readFile(join(dir, 'sources.json'), 'utf8'),
    );

    const odd = pathOf('split').replace('split.txt', 'up%2F..%2Fup.txt');
    assert.deepEqual(lists, {
        [odd]: ['https://ok.example/d/up%2F..%2Fup.txt'],
        [pathOf('broken')]: [
            'https://bad.example/gone.txt',
            'https://bad.example/page.txt',
        ],
        [pathOf('huge')]: ['https://ok.example/huge.txt'],
    });
    assert.deepEqual(result.live.map(({ path }) => path).sort(), [
        pathOf('broken'),
        pathOf('huge'),
        odd,
    ]);
    assert.deepEqual(
        result.live.find(({ path }) => path === pathOf('broken'))?.reasons,
        [
            'https://bad.example/gone.txt: HTTP 404',
            'https://bad.example/page.txt: got a web page instead of a list',
        ],
    );

    // the address uBlock comes up with, and the one upstream means
    const [id, hash] = pathOf('patched').split('/');
    const sources = [
        'https://a.example/patches/',
        'https://b.example/patches/',
    ];
    assert.deepEqual(patches, {
        [`${id}/${hash}/patches/`]: sources,
        [`${id}/patches/`]: sources,
    });
});

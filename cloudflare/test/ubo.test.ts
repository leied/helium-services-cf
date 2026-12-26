import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { start } from './harness.ts';

const LIVE = '/ubo/live/1/2/filters.txt';
const PATCH = '/ubo/stored/patches/2026.12.26.1092.patch';

const plain = (body: string, status = 200) =>
    new Response(body, { status, headers: { 'content-type': 'text/plain' } });
const page = () =>
    new Response('<!doctype html><title>Hello</title>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
    });

let app: Awaited<ReturnType<typeof start>>;
let requests: Request[];

const respond = (reply: (url: URL) => Response) =>
    app.setUpstream((request) => {
        requests.push(request);
        return reply(new URL(request.url));
    });

before(async () => {
    app = await start({
        config: 'wrangler.jsonc',
        assets: fileURLToPath(new URL('fixtures/ubo', import.meta.url)),
    });
});
beforeEach(() => {
    requests = [];
    respond(() => plain('nothing should have asked for this'));
});
after(() => app.close());

test('stored lists are served without asking anyone', async () => {
    const response = await app.fetch('/ubo/stored/1/2/filters.txt');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /stored\.example/);
    assert.equal(requests.length, 0);
});

test('other known lists come from their source', async () => {
    const list = '! Title: live\n!#include more.txt\n||live.example^\n';
    respond(() => plain(list));

    const response = await app.fetch(`${LIVE}?_=1`, {
        headers: { cookie: 'a=b', referer: 'https://x.example/' },
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), list);
    assert.equal(
        response.headers.get('content-type'),
        'text/plain; charset=utf-8',
    );
    assert.equal(
        response.headers.get('cache-control'),
        'public, max-age=3600',
    );
    assert.ok(response.headers.has('strict-transport-security'));

    for (const { url, headers } of requests) {
        assert.match(url, /^https:\/\/(one|two)\.example\/filters\.txt$/);
        assert.equal(headers.get('cookie'), null);
        assert.equal(headers.get('referer'), null);
    }
});

test('one working source is enough', async () => {
    respond(({ host }) =>
        host === 'one.example' ? plain('oh no', 503) : plain('! fine\n')
    );

    const response = await app.fetch(LIVE);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '! fine\n');
});

test('web pages and errors are not passed off as lists', async () => {
    respond(({ host }) =>
        host === 'one.example' ? page() : plain('not found', 404)
    );

    assert.equal((await app.fetch(LIVE)).status, 502);
    // uBlock takes a 404 to mean that there is no patch yet
    assert.equal((await app.fetch(PATCH)).status, 404);
});

test('patches come from the folders of known lists', async () => {
    respond(({ host }) => host === 'one.example' ? page() : plain('diff'));

    const response = await app.fetch(PATCH);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'diff');
    assert.deepEqual(
        requests.map(({ url }) => url).sort(),
        ['one', 'two'].map((name) =>
            `https://${name}.example/patches/2026.12.26.1092.patch`
        ),
    );
});

test('nothing else can be fetched', async () => {
    const paths = [
        '/ubo/',
        '/ubo/live',
        '/ubo/live/1/2/other.txt',
        '/ubo/__proto__',
        '/ubo/stored/patches/filters.txt',
        '/ubo/stored/patches/.patch',
        '/ubo/stored/patches/deeper/x.patch',
        '/ubo/stored/patches/..%2Fx.patch',
        '/ubo/stored/patches/..%5Cx.patch',
        '/ubo/stored/patches/x.patch%3Fy.patch',
        '/ubo/other/patches/x.patch',
        '/ubo/https://evil.example/x.patch',
        '/ubo//evil.example/x.patch',
    ];

    for (const path of paths) {
        assert.equal((await app.fetch(path)).status, 404, path);
    }
    assert.equal(requests.length, 0);
});

test('lists can only be read', async () => {
    const response = await app.fetch(LIVE, { method: 'POST', body: 'x' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    assert.equal(requests.length, 0);

    respond(() => plain('! live\n'));
    const head = await app.fetch(LIVE, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
});

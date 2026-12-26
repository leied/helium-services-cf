import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { start } from './harness.ts';

const ANSWER = ')]}\'\n{"response":{"protocol":"4.0","apps":[{"urls":'
    + '["https://components.helium.computer/files/a/b.crx3"]}]}}';

let app: Awaited<ReturnType<typeof start>>;
let requests: { request: Request; body: string }[] = [];

before(async () => {
    app = await start({
        config: 'wrangler.jsonc',
        upstream: async (request) => {
            requests.push({ request, body: await request.text() });
            return new Response(ANSWER, {
                headers: {
                    'content-type': 'application/json',
                    'x-cup-server-proof': 'c0ffee:abad1dea',
                    'set-cookie': 'id=1',
                    server: 'nginx',
                },
            });
        },
    });
});
after(() => app.close());

test('update checks go to Helium without anything personal', async () => {
    const response = await app.fetch('/com?cup2key=1:abc&cup2hreq=def', {
        method: 'POST',
        body: '{"request":{}}',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'Helium',
            'x-goog-update-appid': 'abc',
            'x-goog-update-interactivity': 'bg',
            'accept-language': 'de',
            authorization: 'Basic eDp5',
            cookie: 'a=b',
            'x-forwarded-for': '203.0.113.7',
            'cf-connecting-ip': '203.0.113.7',
        },
    });

    assert.equal(response.status, 200);
    // to the byte, or else the signature is worth nothing
    assert.equal(await response.text(), ANSWER);
    assert.equal(response.headers.get('x-cup-server-proof'), 'c0ffee:abad1dea');
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('set-cookie'), null);

    const [{ request, body }] = requests;
    assert.equal(
        request.url,
        'https://components.helium.computer/?cup2key=1:abc&cup2hreq=def',
    );
    assert.equal(request.method, 'POST');
    assert.equal(body, '{"request":{}}');
    assert.equal(request.headers.get('x-goog-update-appid'), 'abc');
    assert.equal(request.headers.get('user-agent'), 'Helium');

    const sent = [...request.headers].flat().join('\n');
    for (const secret of ['203.0.113.7', 'a=b', 'eDp5']) {
        assert.ok(!sent.includes(secret), secret);
    }
    assert.notEqual(request.headers.get('accept-language'), 'de');
});

test('only small POST requests are passed on', async () => {
    requests = [];

    const get = await app.fetch('/com');
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');

    const large = await app.fetch('/com', {
        method: 'POST',
        body: 'x'.repeat(64 * 1024 + 1),
    });
    assert.equal(large.status, 413);
    assert.equal((await app.fetch('/com/files/x')).status, 404);
    assert.equal(requests.length, 0);
});

test('the browser gets to see when Helium wants to be left alone', async () => {
    app.setUpstream(() =>
        new Response('busy', {
            status: 503,
            headers: { 'x-retry-after': '3600' },
        })
    );

    const response = await app.fetch('/com', { method: 'POST', body: '{}' });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('x-retry-after'), '3600');
});

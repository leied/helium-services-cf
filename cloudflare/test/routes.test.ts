import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { start } from './harness.ts';

let app: Awaited<ReturnType<typeof start>>;
before(async () => {
    app = await start({ config: 'wrangler.jsonc' });
});
after(() => app.close());

test('the front page leads to helium.computer', async () => {
    const response = await app.fetch('/');
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), 'https://helium.computer/');
});

test('static files are served, anything unknown is a 404', async () => {
    assert.equal(await (await app.fetch('/robots.txt')).text(), 'hi\n');
    assert.equal((await app.fetch('/nope')).status, 404);
});

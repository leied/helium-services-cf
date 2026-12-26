import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getClient } from '../src/rate-limit.ts';
import { start } from './harness.ts';

const from = (ip: string) => ({ headers: { 'cf-connecting-ip': ip } });

test('IPv6 addresses count by the network they are in', () => {
    assert.equal(getClient('192.0.2.1'), '192.0.2.1');
    assert.equal(getClient('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2');
    assert.equal(getClient('2001:0db8:0001:0002::1'), '2001:db8:1:2');
    assert.equal(getClient('2001:db8::1'), '2001:db8:0:0');
    assert.equal(getClient('2001:db8::3:4:5:6:7'), '2001:db8:0:3');
    assert.equal(getClient('2001:db8:1:2:3:4:5::'), '2001:db8:1:2');
    assert.equal(getClient('::1'), '0:0:0:0');
});

test('requests to others are limited, static files are not', async () => {
    let sent = 0;
    const app = await start({
        config: 'wrangler.jsonc',
        limit: 3,
        upstream: () => {
            sent++;
            return new Response('{}');
        },
    });

    try {
        const statuses = [];
        for (let i = 0; i < 5; i++) {
            const { status } = await app.fetch('/com', {
                method: 'POST',
                body: '{}',
                ...from('192.0.2.1'),
            });
            statuses.push(status);
        }
        assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
        assert.equal(sent, 3);

        const refused = await app.fetch('/ext/health', from('192.0.2.1'));
        assert.equal(refused.status, 429);
        assert.equal(refused.headers.get('retry-after'), '60');

        const other = await app.fetch('/ext/health', from('192.0.2.2'));
        assert.equal(other.status, 200);

        const file = await app.fetch('/robots.txt', from('192.0.2.1'));
        assert.equal(file.status, 200);
    } finally {
        await app.close();
    }
});

test('the push server is limited too', async () => {
    const app = await start({
        config: 'wrangler.push.jsonc',
        limit: 2,
        vars: {
            MINIPUSH_HMAC_SECRET: 'x'.repeat(32),
            MINIPUSH_ENDPOINT_SECRET: 'y'.repeat(32),
        },
    });

    try {
        const push = async (ip: string) =>
            (await app.fetch('/push/wpush/v1/made-up', {
                method: 'POST',
                ...from(ip),
            })).status;

        assert.equal(await push('2001:db8::1'), 400);
        assert.equal(await push('2001:db8::2'), 400);
        assert.equal(await push('2001:db8::3'), 429);
        assert.equal(await push('2001:db8:0:1::1'), 400);
    } finally {
        await app.close();
    }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

type Call = { method: string; path: string; body: string };

// a made-up Cloudflare, with the secrets of each Worker
let workers: Record<string, string[]>;
let calls: Call[];

const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
        body += chunk;
    }

    const { method = '', url: path = '' } = request;
    calls.push({ method, path, body });

    const name = path.match(/\/workers\/scripts\/([\w-]+)\/secrets/)?.[1];
    const secrets = name && workers[name];
    response.statusCode = secrets ? 200 : 404;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({
        success: Boolean(secrets),
        errors: secrets ? [] : [{ code: 10007, message: 'no such Worker' }],
        messages: [],
        result: (secrets || []).map((name) => ({ name, type: 'secret_text' })),
    }));
});

const setup = async () => {
    const { port } = server.address() as AddressInfo;
    const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../scripts/create-secrets.ts', import.meta.url).href)],
        {
            env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH,
                WRANGLER_SEND_METRICS: 'false',
                CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${port}/client/v4`,
                CLOUDFLARE_API_TOKEN: 'made-up',
                CLOUDFLARE_ACCOUNT_ID: 'made-up',
            },
        },
    );

    let output = '';
    child.stdout.on('data', (data) => output += data);
    child.stderr.on('data', (data) => output += data);
    const code = await new Promise((resolve) => child.on('close', resolve));

    return { code, output };
};

const writes = () => calls.filter(({ method }) => method !== 'GET');

before(() => new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
}));
after(() => server.close());
beforeEach(() => {
    calls = [];
});

test('creates what is missing, and never shows it', async () => {
    workers = { 'helium-services': [], 'helium-push': [] };
    const { code, output } = await setup();
    assert.equal(code, 0, output);

    const sent = writes().map(({ body }) => body).join('\n');
    for (
        const name of [
            'HMAC_SECRET',
            'MINIPUSH_HMAC_SECRET',
            'MINIPUSH_ENDPOINT_SECRET',
        ]
    ) {
        assert.match(output, new RegExp(`^${name}: created$`, 'm'));
        assert.ok(sent.includes(`"${name}"`), sent);
    }

    const values = [...sent.matchAll(/"([\w-]{32})"/g)].map(([, v]) => v!);
    assert.equal(new Set(values).size, 3, sent);
    for (const value of values) {
        assert.ok(!output.includes(value));
    }
});

test('leaves existing secrets alone', async () => {
    workers = {
        'helium-services': ['HMAC_SECRET'],
        'helium-push': ['MINIPUSH_HMAC_SECRET'],
    };
    const { code, output } = await setup();
    assert.equal(code, 0, output);
    assert.match(output, /^HMAC_SECRET: kept$/m);
    assert.match(output, /^MINIPUSH_HMAC_SECRET: kept$/m);

    const sent = writes();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.path, /helium-push/);
    assert.ok(sent[0]!.body.includes('"MINIPUSH_ENDPOINT_SECRET"'));
    assert.ok(!sent[0]!.body.includes('"MINIPUSH_HMAC_SECRET"'));
});

test('changes nothing if it cannot tell what is there', async () => {
    workers = {};
    const { code, output } = await setup();
    assert.equal(code, 1);
    assert.match(output, /pnpm run deploy/);
    assert.deepEqual(writes(), []);
});

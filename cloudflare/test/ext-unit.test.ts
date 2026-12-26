import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChromeVersions, userAgent } from '../src/ext/chrome-versions.ts';
import { createHandler } from '../src/ext/handler.ts';
import { mixinCount, Pool } from '../src/ext/mixins.ts';
import { isFetchable, UrlSigner } from '../src/ext/signed-url.ts';
import * as Version from '../src/ext/version.ts';

test('version numbers are parsed like Chromium does', () => {
    for (const version of ['1.2.3.4', '0', '4294967295']) {
        assert.equal(Version.parse(version), version);
    }
    assert.equal(Version.parse('1.02'), '1.2');

    for (
        const bad of ['', '.', '1.', '.1', '1..2', '01', '+1', '-1', '1.+2',
            '1.a', ' 1', '1\n', '4294967296']
    ) {
        assert.equal(Version.parse(bad), undefined, bad);
    }
});

test('version numbers are compared one by one', () => {
    assert.ok(Version.isNewer('1.0.0.1', '1'));
    assert.ok(Version.isNewer('1.10', '1.9'));
    assert.ok(Version.isNewer('2', '1.99.99.99'));
    assert.ok(!Version.isNewer('1.0', '1'));
    assert.ok(!Version.isNewer('1', '1.0'));
});

test('bigger requests get more extensions mixed in', () => {
    assert.deepEqual([0, 1, 4, 100].map(mixinCount), [0, 2, 6, 16]);
});

test('the pool keeps the newest version, and skips excluded apps', () => {
    const pool = new Pool();
    pool.add('a', '1');
    pool.add('a', '3');
    pool.add('a', '2');
    pool.add('b', '1');

    assert.deepEqual(pool.pick(new Set(['a']), 5), [
        { appid: 'b', version: '1' },
    ]);
    const all = pool.pick(new Set(), 5);
    assert.equal(all.length, 2);
    assert.equal(all.find(({ appid }) => appid === 'a')?.version, '3');
    assert.equal(pool.pick(new Set(), 1).length, 1);
});

test('the pool does not grow forever', () => {
    const pool = new Pool();
    for (let i = 0; i < 2100; i++) {
        pool.add(String(i), '1');
    }

    const all = pool.pick(new Set(), 3000);
    assert.equal(new Set(all.map(({ appid }) => appid)).size, 2048);
    assert.ok(all.some(({ appid }) => appid === '2099'));
});

// taken from ../../svc/extension-proxy/src/signed.rs
const SECRET = '0123456789abcdef0123456789abcdef-test';
const URL_ =
    'https://clients2.googleusercontent.com/crx/blobs/AV8Xwo6/ext_1_2_3.crx?x=1&y=ü';
const EXPIRY = 1_800_000_000_000;
const PROXY = 'https://services.helium.imput.net/ext/proxy';
const LINK = `${PROXY}?url=https%3A%2F%2Fclients2.googleusercontent.com%2Fcrx%2Fblobs%2FAV8Xwo6%2Fext_1_2_3.crx%3Fx%3D1%26y%3D%C3%BC&sig=dNy1b4fyG53maFE4pg2K4FBeBvW8BNclYejbTffq2m4&exp=1800000000000`;

const query = (link: string) => new URL(link).searchParams;

test('links are signed the same way as upstream', async () => {
    const signer = UrlSigner.from(SECRET)!;
    assert.equal(await signer.wrap(PROXY, URL_, EXPIRY - 3_600_000), LINK);
    assert.equal(await signer.unwrap(query(LINK), EXPIRY - 1), URL_);
});

test('bad links are refused', async () => {
    const signer = UrlSigner.from(SECRET)!;
    const refuses = (link: string, status: number, now = 0, by = signer) =>
        assert.rejects(by.unwrap(query(link), now), { status });

    await refuses(LINK, 410, EXPIRY + 1);
    await refuses(LINK.replace('=18', '=19'), 400);
    await refuses(LINK, 400, 0, UrlSigner.from('x'.repeat(32)));
    await refuses(`${PROXY}?url=x`, 400);
    await refuses(
        await signer.wrap(PROXY, 'https://user:pw@evil.example/', 0),
        400,
    );
});

test('a short secret is as good as none', () => {
    assert.equal(UrlSigner.from('short'), undefined);
    assert.equal(UrlSigner.from(undefined), undefined);
});

test('only plain web addresses are fetched', () => {
    assert.ok(isFetchable('https://a.example/x'));
    assert.ok(isFetchable('http://a.example:80/x'));
    assert.ok(!isFetchable('https://a.example:8443/x'));
    assert.ok(!isFetchable('file:///etc/passwd'));
    assert.ok(!isFetchable('https://u@a.example/'));
    assert.ok(!isFetchable('x'));
});

test('the user agent only has the major version', () => {
    assert.equal(
        userAgent('150.0.7000.12'),
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
    );
});

test('Chrome versions are refreshed in time', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: EXPIRY });
    t.mock.method(console, 'error', () => {});
    const list = (version: string) => async () => Response.json([{ version }]);
    const fetch = t.mock.method(globalThis, 'fetch', list('1.0'));
    const versions = new ChromeVersions();
    const background: Promise<unknown>[] = [];
    const ctx = {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
    } as unknown as ExecutionContext;
    const load = async () => {
        await versions.load(ctx);
        return versions.pick();
    };

    // a failure is not retried right away
    fetch.mock.mockImplementationOnce(async () => {
        throw new Error('unreachable');
    });
    assert.equal(await load(), undefined);
    assert.equal(await load(), undefined);
    assert.equal(fetch.mock.callCount(), 1);
    t.mock.timers.tick(60_000);
    assert.equal(await load(), '1.0');

    // an old list is used while a new one takes its time
    t.mock.timers.tick(3_600_000);
    const { promise, resolve } = Promise.withResolvers<Response>();
    fetch.mock.mockImplementation(() => promise);
    assert.equal(await load(), '1.0');
    assert.equal(await load(), '1.0');
    assert.equal(fetch.mock.callCount(), 3);

    resolve(Response.json([{ version: '2.0' }, { version: 'x' }]));
    await Promise.all(background);
    assert.equal(await load(), '2.0');
    assert.equal(fetch.mock.callCount(), 3);
});

test('a download that fails is reported as such', async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async () => {
        throw new Error('unreachable');
    });

    const handle = createHandler({ VERSION: 16, KEY: '' });
    const link = await UrlSigner.from(SECRET)!.wrap(PROXY, URL_);
    const response = await handle(
        new Request(link) as never,
        { HMAC_SECRET: SECRET } as never,
        {} as never,
    );
    assert.equal(response.status, 502);
});

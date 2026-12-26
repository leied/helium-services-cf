import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { UrlSigner } from '../src/ext/signed-url.ts';
import {
    CRX,
    CRX_URL,
    CUP_KEY,
    Google,
    OTHER,
    sentIds,
    UBOL,
} from './ext-google.ts';
import { start } from './harness.ts';

const CHROME_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

const SECRET = 'x'.repeat(40);

let app: Awaited<ReturnType<typeof start>>;
let google: Google;
let origin: string;
let count = 0;

const restart = (vars: Record<string, string>) =>
    app.server.update((options) => ({
        ...options,
        workers: options.workers.map((worker) =>
            'config' in worker
                ? {
                    config: {
                        ...worker.config,
                        main: 'test/ext-worker.ts',
                        vars: { TEST_CUP_KEY: CUP_KEY, ...vars },
                    },
                }
                : worker
        ),
    }));

before(async () => {
    app = await start({ config: 'wrangler.jsonc' });
    await restart({ HMAC_SECRET: SECRET });
});
after(() => app.close());

beforeEach(() => {
    google = new Google();
    app.setUpstream(google.fetch);
    // Every hostname is a new proxy, see ext-worker.ts. The local runtime
    // only ever hands http URLs to a Worker.
    origin = `http://proxy-${count++}.example`;
});

type Init = Parameters<typeof app.server.fetch>[1];

const request = (path: string, init?: Init) =>
    app.server.fetch(`${origin}${path}`, { redirect: 'manual', ...init });

type Answer = {
    appid: string;
    status: string;
    updatecheck?: { status: string; nextversion?: string; pipelines?: any[] };
    events?: { status: string }[];
};

const parse = async (response: { text(): Promise<string> }) => {
    const body = await response.text();
    assert.ok(body.startsWith(")]}'\n"), body);
    return JSON.parse(body.slice(5)).response as {
        protocol: string;
        daystart: { elapsed_days: number; elapsed_seconds: number };
        apps: Answer[];
    };
};

const checkBody = (apps: object[], extra = {}) =>
    JSON.stringify({ request: { protocol: '4.0', apps, ...extra } });

const check = async (...apps: (string | object)[]) => {
    const body = checkBody(apps.map((app) =>
        typeof app === 'string'
            ? { appid: app, version: '1.0', updatecheck: {} }
            : app
    ));
    const response = await request('/ext/', { method: 'POST', body });
    assert.equal(response.status, 200);
    return (await parse(response)).apps;
};

const downloadUrl = ({ updatecheck }: Answer): string =>
    updatecheck!.pipelines![0].operations[0].urls[0].url;

/** makes up as many extension ids as needed */
const makeIds = (length: number) =>
    Array.from(
        { length },
        (_, i) =>
            i.toString(16).padStart(32, '0').replace(
                /./g,
                (digit) => String.fromCharCode(97 + parseInt(digit, 16)),
            ),
    );

test('answers are rewritten, nothing about the client gets out', async () => {
    const id = (n: number) =>
        `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
    const installed = (appid: string, version: string) => ({
        appid,
        version,
        brand: 'GGLS',
        cohort: 'private-cohort',
        installdate: 7000,
        installsource: 'private-source',
        ping: { rd: 7250, ping_freshness: `{${id(1)}}` },
        updatecheck: {},
    });
    const response = await request('/ext/?cup2key=ML-DSA-44-16:private-nonce', {
        method: 'POST',
        headers: {
            'user-agent': 'Helium/157 private',
            'accept-language': 'private',
            'cf-connecting-ip': '192.0.2.77',
            'cookie': 'private=1',
            'referer': 'https://private.example/',
            'x-forwarded-for': '192.0.2.77',
            'x-private': 'private',
        },
        body: checkBody([installed(UBOL, '1.0'), installed(OTHER, '3.0')], {
            '@os': 'private-os',
            acceptformat: 'crx3,download',
            prodversion: '157.0.1.2',
            requestid: `{${id(2)}}`,
            sessionid: `{${id(3)}}`,
        }),
    });
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.match(response.headers.get('cache-control')!, /no-store/);

    const { protocol, daystart, apps } = await parse(response);
    assert.equal(protocol, '4.0');
    assert.equal(
        daystart.elapsed_days,
        Math.floor((Date.now() / 1000 - 1_167_609_600) / 86_400),
    );

    const url = downloadUrl(apps[0]);
    const prefix = `${origin}/ext/proxy?url=${encodeURIComponent(CRX_URL)}&`;
    assert.ok(url.startsWith(prefix), url);
    const { sha256 } = apps[0].updatecheck!.pipelines![0].operations[1].in;
    assert.deepEqual(apps, [{
        appid: UBOL,
        status: 'ok',
        updatecheck: {
            status: 'ok',
            nextversion: '2.0',
            pipelines: [{
                pipeline_id: 'full',
                operations: [
                    {
                        type: 'download',
                        size: CRX.length,
                        out: { sha256 },
                        urls: [{ url }],
                    },
                    { type: 'crx3', in: { sha256 } },
                ],
            }],
        },
    }, { appid: OTHER, status: 'ok', updatecheck: { status: 'noupdate' } }]);

    const [{ headers, body, url: asked }] = google.checks;
    const everything = [asked.href, body, ...[...headers].flat()].join('\n');
    for (
        const secret of [
            'private', '192.0.2.77', '11111111', '22222222', '33333333', 'GGLS',
            'installdate', '157', '"ping"', 'Helium', 'proxy-',
        ]
    ) {
        assert.ok(!everything.includes(secret), `${secret}: ${everything}`);
    }

    assert.equal(headers.get('user-agent'), CHROME_UA);
    assert.equal(headers.get('x-goog-update-interactivity'), 'bg');
    assert.match(
        headers.get('x-goog-update-updater')!,
        /^chrome-150\.0\.7000\.[12]$/,
    );
    const sent = JSON.parse(body).request;
    assert.match(sent.prodversion, /^150\.0\.7000\.[12]$/);
    assert.match(sent.sessionid, /^\{[0-9a-f-]{13}-4[0-9a-f-]{21}\}$/);
    assert.deepEqual(
        sent.apps.map((app: any) => app.appid),
        sentIds(google.checks[0]),
    );
    assert.deepEqual(
        sent.apps.find((app: any) => app.appid === OTHER),
        {
            appid: OTHER,
            enabled: true,
            installsource: 'ondemand',
            lang: '',
            updatecheck: {},
            version: '3.0',
        },
    );
});

test('nothing but the known headers is sent to Google', async () => {
    await check(UBOL);
    const connection = ['accept-encoding', 'content-length', 'host'];
    const names = [...google.checks[0].headers.keys()]
        .filter((name) => !connection.includes(name));
    assert.deepEqual(names.sort(), [
        'accept',
        // added by Cloudflare, says which domain the Worker belongs to
        'cf-worker',
        'content-type',
        'priority',
        'sec-fetch-dest',
        'sec-fetch-mode',
        'sec-fetch-site',
        'user-agent',
        'x-goog-update-appid',
        'x-goog-update-interactivity',
        'x-goog-update-updater',
    ]);
});

test('extensions others have are mixed in, but not answered', async () => {
    await check(UBOL);
    const apps = await check(OTHER);

    assert.deepEqual(apps.map(({ appid }) => appid), [OTHER]);
    assert.deepEqual(sentIds(google.checks[1]).sort(), [OTHER, UBOL]);
    const { apps: sent } = JSON.parse(google.checks[1].body).request;
    assert.equal(
        sent.find((app: any) => app.appid === UBOL).version,
        '2.0',
        'mixed in as if it was up to date',
    );
});

test('batches never mix in what the client has itself', async () => {
    await check(UBOL);
    const ids = [...makeIds(60), UBOL];
    const apps = await check(...ids);

    assert.deepEqual(apps.map(({ appid }) => appid), ids);
    assert.equal(apps[60].updatecheck!.status, 'ok');
    assert.equal(google.checks.length, 3, '61 apps go up in two batches');
    const sent = google.checks.slice(1).flatMap(sentIds);
    assert.deepEqual(sent.sort(), ids.sort());
});

test('requests at the same time do not get in each other\'s way', async () => {
    const answers = await Promise.all(
        [UBOL, OTHER, UBOL].map((id) => check(id)),
    );
    assert.deepEqual(
        answers.map(([app]) => app.updatecheck!.status),
        ['ok', 'noupdate', 'ok'],
    );
});

test('the most apps there can be are answered', async () => {
    const ids = makeIds(256);
    const apps = await check(...ids);
    assert.equal(apps.length, 256);
    assert.ok(apps.every((app) => app.updatecheck!.status === 'noupdate'));
    assert.equal(google.checks.length, 6);
});

const flip = (text: string) =>
    (text[0] === 'a' ? 'b' : 'a') + text.slice(1);

for (
    const [what, tamper] of Object.entries<Google['tamper']>({
        'a wrong signature': (body, proof) => ({ body, proof: flip(proof) }),
        'a changed answer': (body, proof) => ({ body: `${body} `, proof }),
        'the hash of another request': (body, proof) => {
            const [signature, hash] = proof.split(':');
            return { body, proof: `${signature}:${flip(hash)}` };
        },
        'no proof': (body) => ({ body, proof: '' }),
        'no body': (_, proof) => ({ body: '', proof }),
    })
) {
    test(`answers with ${what} are not believed`, async () => {
        google.tamper = tamper;
        const [app] = await check(UBOL);
        assert.deepEqual(app, {
            appid: UBOL,
            status: 'ok',
            updatecheck: { status: 'error-internal' },
        });
    });
}

test('the proof may also come as an etag', async () => {
    google.proofHeader = 'etag';
    google.tamper = (body, proof) => ({ body, proof: `W/"${proof}"` });
    assert.equal((await check(UBOL))[0].updatecheck!.status, 'ok');
});

test('apps that Google does not answer properly get an error', async () => {
    const [unknown, garbled, missing, patchOnly] = makeIds(4);
    const original = google.answerApp;
    google.answerApp = (app) => {
        switch (app.appid) {
            case unknown:
                return { appid: unknown, status: 'error-unknownApplication' };
            case garbled:
                return { appid: garbled, status: 'ok', updatecheck: 'what' };
            case missing:
                return null;
            case patchOnly:
                return {
                    appid: patchOnly,
                    status: 'ok',
                    updatecheck: {
                        status: 'ok',
                        nextversion: '2',
                        pipelines: [],
                    },
                };
            default:
                return original(app);
        }
    };

    const apps = await check(unknown, garbled, missing, patchOnly, UBOL);
    assert.equal(apps[0].status, 'error-unknownApplication');
    assert.equal(apps[0].updatecheck, undefined);
    assert.deepEqual(
        apps.slice(1).map(({ updatecheck }) => updatecheck!.status),
        ['error-internal', 'error-internal', 'error-internal', 'ok'],
    );
});

test('reports are acknowledged without passing them on', async () => {
    const event = { eventtype: 3, eventresult: 1 };
    const apps = await check(
        { appid: UBOL, version: '2.0', events: [event, event] },
        { appid: 'not-an-extension', updatecheck: {} },
    );
    assert.deepEqual(apps, [
        {
            appid: UBOL,
            status: 'ok',
            events: [{ status: 'ok' }, { status: 'ok' }],
        },
        { appid: 'not-an-extension', status: 'error-unknownApplication' },
    ]);
    assert.equal(google.checks.length, 0);
});

test('only what was asked for is answered', async () => {
    const [app] = await check({ appid: UBOL, version: '1.0' });
    assert.deepEqual(app, { appid: UBOL, status: 'ok' });
});

test('what the client accepts as an update is passed on', async () => {
    await check({
        appid: UBOL,
        updatecheck: {
            sameversionupdate: '1',
            rollback_allowed: 'false',
            targetversionprefix: '1.',
            other: 'private',
        },
    });
    const [app] = JSON.parse(google.checks[0].body).request.apps;
    assert.equal(app.version, '0.0.0.0');
    assert.deepEqual(app.updatecheck, {
        sameversionupdate: true,
        targetversionprefix: '1.',
    });
});

test('invalid update checks are refused', async () => {
    const app = { appid: UBOL, version: '1.0', updatecheck: {} };
    const post = async (body: string, headers = {}) =>
        (await request('/ext/', { method: 'POST', body, headers })).status;

    assert.equal(await post('{'), 400);
    assert.equal(await post('{}'), 400);
    assert.equal(await post(checkBody([app], { protocol: '3.1' })), 400);
    assert.equal(await post(checkBody([{ ...app, appid: 'a b' }])), 400);
    assert.equal(await post(checkBody([{ ...app, version: '01' }])), 400);
    assert.equal(
        await post(checkBody([{ ...app, updatecheck: { updatedisabled: 2 } }])),
        400,
    );
    assert.equal(await post(checkBody(Array(257).fill(app))), 400);
    assert.equal(
        await post(checkBody([app]), {
            'x-goog-update-appid': Array(257).fill(UBOL).join(),
        }),
        400,
    );
    assert.equal(await post(checkBody([app]) + ' '.repeat(256 * 1024)), 413);
    assert.equal((await request('/ext/', { method: 'PUT' })).status, 405);
    assert.equal((await request('/ext/')).status, 400);
    assert.equal(google.checks.length, 0);
});

test('update2 requests are answered with XML', async () => {
    const x = (id: string) => `x=${encodeURIComponent(`id=${id}&v=1.0&uc`)}`;
    const response = await request(`/ext/?${x(UBOL)}&${x(OTHER)}`);
    assert.equal(
        response.headers.get('content-type'),
        'text/xml; charset=utf-8',
    );

    const xml = await response.text();
    assert.match(
        xml,
        /^<\?xml version="1\.0" encoding="UTF-8"\?><gupdate xmlns="http:\/\/www\.google\.com\/update2\/response" protocol="2\.0"><daystart /,
    );
    assert.match(xml, / version="2\.0" hash_sha256="[0-9a-f]{64}" size="26"\/>/);
    assert.ok(xml.includes(
        `<app appid="${OTHER}" status="ok"><updatecheck status="noupdate"/></app></gupdate>`,
    ));

    const codebase = xml.match(/codebase="([^"]+)"/)![1];
    assert.ok(
        codebase.startsWith(
            `${origin}/ext/proxy?url=${encodeURIComponent(CRX_URL)}&amp;sig=`,
        ),
        codebase,
    );
});

const install = (id: string) =>
    request(
        `/ext/?response=redirect&x=${
            encodeURIComponent(`id=${id}&v=0.0.0.0&uc`)
        }`,
    );

test('extensions can be installed through the proxy', async () => {
    const redirect = await install(UBOL);
    assert.equal(redirect.status, 302);

    const { pathname, search } = new URL(redirect.headers.get('location')!);
    const download = (headers = {}) =>
        request(pathname + search, {
            headers: {
                'user-agent': 'private',
                cookie: 'private=1',
                ...headers,
            },
        });

    const response = await download();
    assert.equal(response.status, 200);
    assert.equal(await response.text(), CRX);
    assert.equal(
        response.headers.get('content-type'),
        'application/x-chrome-extension',
    );
    assert.equal(response.headers.get('set-cookie'), null);

    const [seen] = google.downloads;
    assert.equal(seen.headers.get('user-agent'), CHROME_UA);
    assert.ok(![...seen.headers].flat().join().includes('private'));

    const part = await download({ range: 'bytes=5-11' });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 5-11/26');
    assert.equal(await part.text(), CRX.slice(5, 12));

    const same = await download({ 'if-none-match': '"crx"' });
    assert.equal(same.status, 304);
});

test('there is nothing to install if Google has nothing', async () => {
    assert.equal((await install(OTHER)).status, 404);
    const two = `x=id%3D${UBOL}&x=id%3D${OTHER}`;
    assert.equal(
        (await request(`/ext/?response=redirect&${two}`)).status,
        400,
    );
});

test('downloads that were not handed out here are refused', async () => {
    const status = async (query: string) =>
        (await request(`/ext/proxy${query}`)).status;

    assert.equal(await status(''), 400);
    assert.equal(
        await status(
            '?url=http%3A%2F%2Fexample.com%2F&sig=AAAA&exp=99999999999999',
        ),
        400,
    );
    assert.equal(
        (await request('/ext/proxy', { method: 'POST' })).status,
        405,
    );

    const signer = UrlSigner.from(SECRET)!;
    const old = await signer.wrap('', CRX_URL, Date.now() - 3_601_000);
    assert.equal(await status(old), 410);
    const other = await UrlSigner.from('y'.repeat(40))!.wrap('', CRX_URL);
    assert.equal(await status(other), 400);

    assert.equal(google.downloads.length, 0);
});

test('snippets are requested like Chromium does', async () => {
    const response = await request(`/ext/cws_snippet?id=${UBOL}`, {
        headers: { 'user-agent': 'private', cookie: 'private=1' },
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '\x0a\x03abc');
    assert.equal(
        response.headers.get('content-type'),
        'application/x-protobuf',
    );
    assert.equal(response.headers.get('set-cookie'), null);

    const [{ url, method, headers, body }] = google.snippets;
    assert.equal(
        url.href,
        `https://chromewebstore.googleapis.com/v2/items/${UBOL}:fetchItemSnippet`,
    );
    assert.equal(method, 'POST');
    assert.equal(headers.get('x-http-method-override'), 'GET');
    assert.equal(headers.get('content-type'), 'application/x-protobuf');
    assert.equal(headers.get('user-agent'), CHROME_UA);
    assert.notEqual(headers.get('accept'), 'application/x-protobuf');
    assert.ok(![...headers].flat().join().includes('private'));
    assert.equal(body, `\x0a\x20${UBOL}`);

    assert.equal((await request('/ext/cws_snippet?id=nope')).status, 400);
});

test('the remaining paths', async () => {
    const health = await request('/ext/health');
    assert.equal(await health.text(), 'ok');
    assert.equal((await request('/ext/nope')).status, 404);
});

// has to come last, the Worker is restarted with other settings for it
test('without a proper secret, downloads come from Google', async () => {
    await restart({ HMAC_SECRET: 'short' });

    const [app] = await check(UBOL);
    assert.equal(downloadUrl(app), CRX_URL);
    assert.equal((await request('/ext/proxy?url=x')).status, 404);
});

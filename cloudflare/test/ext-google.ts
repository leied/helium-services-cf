// A made-up Google for the extension proxy to talk to. It answers like the
// real one, signatures included, and remembers what it was sent.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-44');

/** what the proxy has to trust for this Google's answers to be accepted */
export const CUP_KEY = publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');

export const UBOL = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
export const OTHER = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
export const CRX = 'Cr24 pretend this is a crx';
export const CRX_URL = 'https://dl.example/a.crx';

const sha256 = (...parts: (string | Uint8Array)[]) => {
    const hash = createHash('sha256');
    parts.forEach((part) => hash.update(part));
    return hash.digest();
};

type AppRequest = { appid: string; version: string };

const crx = { sha256: sha256(CRX).toString('hex') };

/** There is an update for one extension, all others are up to date. */
const answerApp = ({ appid }: AppRequest) => ({
    appid,
    status: 'ok',
    cohort: 'upstream-cohort',
    updatecheck: appid !== UBOL
        ? { status: 'noupdate', info: 'upstream-only detail' }
        : {
            status: 'ok',
            info: 'upstream-only detail',
            nextversion: '2.0',
            pipelines: [{
                pipeline_id: 'patch',
                operations: [
                    {
                        type: 'download',
                        size: 1,
                        out: crx,
                        urls: [{ url: 'https://dl.example/patch' }],
                    },
                    { type: 'puff', previous: crx, out: crx },
                    { type: 'crx3', in: crx },
                ],
            }, {
                pipeline_id: 'full',
                operations: [
                    {
                        type: 'download',
                        size: CRX.length,
                        out: crx,
                        urls: [
                            { url: 'http://dl.example/a.crx' },
                            { url: CRX_URL },
                        ],
                    },
                    { type: 'crx3', in: crx },
                ],
            }],
        },
});

export type Seen = { url: URL; method: string; headers: Headers; body: string };

export class Google {
    checks: Seen[] = [];
    snippets: Seen[] = [];
    downloads: Seen[] = [];

    /** how to put together an answer to an update check */
    answerApp: (app: AppRequest) => unknown = answerApp;
    /** something done to the answer and its proof on the way back */
    tamper = (body: string, proof: string) => ({ body, proof });
    proofHeader = 'x-cup-server-proof';

    #check({ url, body }: Seen) {
        const { apps } = JSON.parse(body).request;
        const answer = ")]}'\n" + JSON.stringify({
            response: {
                protocol: '4.0',
                server: 'fake',
                apps: apps.map(this.answerApp),
            },
        });

        const requestHash = sha256(body);
        const signature = sign(
            null,
            sha256(
                requestHash,
                sha256(answer),
                url.searchParams.get('cup2key')!,
            ),
            privateKey,
        );
        const proof = [signature, requestHash]
            .map((bytes) => bytes.toString('hex'))
            .join(':');

        const sent = this.tamper(answer, proof);
        return new Response(sent.body, {
            headers: { [this.proofHeader]: sent.proof },
        });
    }

    fetch = async (request: Request) => {
        const url = new URL(request.url);
        const seen = {
            url,
            method: request.method,
            headers: request.headers,
            body: await request.text(),
        };

        switch (url.hostname) {
            case 'chromiumdash.appspot.com':
                return Response.json([
                    { version: '150.0.7000.1' },
                    { version: '150.0.7000.2' },
                ]);
            case 'clients2.google.com':
                this.checks.push(seen);
                return this.#check(seen);
            case 'chromewebstore.googleapis.com':
                this.snippets.push(seen);
                return new Response('\x0a\x03abc', {
                    headers: {
                        'content-type': 'application/x-protobuf',
                        'set-cookie': 'tracker=1',
                    },
                });
            case 'dl.example': {
                this.downloads.push(seen);
                if (url.pathname !== '/a.crx') {
                    throw new Error('unreachable');
                }

                const range = seen.headers.get('range')
                    ?.match(/^bytes=(\d+)-(\d+)$/);
                const headers = {
                    'content-type': 'application/x-chrome-extension',
                    'etag': '"crx"',
                    'set-cookie': 'tracker=1',
                };
                if (seen.headers.get('if-none-match') === '"crx"') {
                    return new Response(null, { status: 304, headers });
                }

                return range
                    ? new Response(CRX.slice(+range[1], +range[2] + 1), {
                        status: 206,
                        headers: {
                            ...headers,
                            'content-range':
                                `bytes ${range[1]}-${range[2]}/${CRX.length}`,
                        },
                    })
                    : new Response(CRX, { headers });
            }
            default:
                throw new Error(`unexpected request to ${url}`);
        }
    };
}

export const sentIds = (check: Seen) =>
    check.headers.get('x-goog-update-appid')!.split(',');

import type { ChromeVersions } from './chrome-versions.ts';
import type { Cup } from './cup.ts';
import { mixinCount, type Pool } from './mixins.ts';
import type { Answer, App, UpstreamAnswer } from './omaha.ts';
import { isCrxId } from './omaha.ts';
import { sample } from './random.ts';
import * as Upstream from './upstream.ts';

// A full request of 256 apps makes 6 batches, which is also how many
// connections a Worker may open at a time.
const BATCH = 48;

type Google = { cup: Cup; chrome: ChromeVersions; pool: Pool };
type SignUrl = (url: string) => Promise<string>;

const isPingback = (app: App) => !app.updatecheck && app.events > 0;

/** Asks about up to one batch of apps. If it fails, there are no answers. */
const ask = async (
    apps: App[],
    exclude: ReadonlySet<string>,
    { cup, chrome, pool }: Google,
) => {
    const mixins = pool.pick(exclude, mixinCount(apps.length));

    try {
        const version = chrome.pick();
        if (!version) {
            throw new Error('no chrome version');
        }

        const all = sample([...apps, ...mixins]);
        const answers = await Upstream.check(all, version, cup);
        for (const { appid, version } of answers) {
            if (version) {
                pool.add(appid, version);
            }
        }

        return answers;
    } catch (error) {
        console.error('upstream:', String(error));
        return [];
    }
};

const toUpdateCheck = async (
    answer: UpstreamAnswer,
    signUrl: SignUrl,
): Promise<Answer['updatecheck']> => {
    if (!answer.version) {
        return { status: 'noupdate' };
    }
    if (!answer.package) {
        return { status: 'error-internal' };
    }

    const { id, urls, sha256, size } = answer.package;
    const url = urls.find((url) => url.startsWith('https://')) ?? urls.at(-1)!;

    return {
        status: 'ok',
        version: answer.version,
        pipeline: id,
        url: await signUrl(url),
        sha256,
        size,
    };
};

/** Answers every app, in the order they were asked about. */
export const answer = async (
    apps: App[],
    google: Google,
    signUrl: SignUrl,
    ctx: ExecutionContext,
): Promise<Answer[]> => {
    const asked = apps.filter((app) => !isPingback(app) && isCrxId(app.appid));
    const ids = new Set(asked.map(({ appid }) => appid));
    const answers = new Map<string, UpstreamAnswer>();

    if (asked.length > 0) {
        await google.chrome.load(ctx);

        const batches = [];
        for (let i = 0; i < asked.length; i += BATCH) {
            batches.push(ask(asked.slice(i, i + BATCH), ids, google));
        }
        for (const answer of (await Promise.all(batches)).flat()) {
            answers.set(answer.appid, answer);
        }
    }

    return Promise.all(apps.map(async (app): Promise<Answer> => {
        const { appid, updatecheck, events } = app;

        if (isPingback(app)) {
            return { appid, status: 'ok', events };
        }
        if (!isCrxId(appid)) {
            return { appid, status: 'error-unknownApplication' };
        }

        const answer = answers.get(appid);
        if (answer && answer.status !== 'ok') {
            return { appid, status: answer.status };
        }
        if (!updatecheck) {
            return { appid, status: 'ok' };
        }

        return {
            appid,
            status: 'ok',
            updatecheck: answer
                ? await toUpdateCheck(answer, signUrl)
                : { status: 'error-internal' },
        };
    }));
};

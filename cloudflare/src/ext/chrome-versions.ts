// Requests to Google pretend to come from a current Chrome. This keeps the
// list of versions which one could be running.

import { pick } from './random.ts';
import * as Version from './version.ts';

const RELEASES =
    'https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Windows&num=5&offset=0';

const REFRESH_SECONDS = 60 * 60;
const RETRY_SECONDS = 60;
const TIMEOUT_MS = 10_000;

export const userAgent = (version: string) =>
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    `(KHTML, like Gecko) Chrome/${version.split('.')[0]}.0.0.0 Safari/537.36`;

const fetchVersions = async () => {
    const response = await fetch(RELEASES, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // Workers are started and stopped all the time, and don't share
        // memory. The cache saves most of them from having to ask.
        cf: {
            cacheEverything: true,
            cacheTtlByStatus: { '200-299': REFRESH_SECONDS, '300-599': -1 },
        },
    });
    if (!response.ok) {
        throw new Error(`status ${response.status}`);
    }

    const releases = await response.json<{ version: string }[]>();
    const versions = releases
        .map(({ version }) => Version.parse(version))
        .filter((version) => version !== undefined);
    if (versions.length === 0) {
        throw new Error('empty list');
    }

    return versions;
};

export class ChromeVersions {
    #versions: string[] = [];
    #next = 0;

    async #refresh() {
        let wait = RETRY_SECONDS;

        try {
            this.#versions = await fetchVersions();
            wait = REFRESH_SECONDS;
        } catch (error) {
            console.error('chrome versions:', String(error));
        }

        this.#next = Date.now() + wait * 1000;
    }

    /** Makes sure there is a list, if at all possible. */
    async load(ctx: ExecutionContext) {
        if (Date.now() < this.#next) {
            return;
        }

        // Requests that come in while there is no list yet all fetch their
        // own: Workers can't wait for something another request has started.
        if (this.#versions.length === 0) {
            await this.#refresh();
            return;
        }

        // An old list is still good enough to answer with. The next request
        // needn't refresh it too while this one is at it.
        this.#next = Date.now() + RETRY_SECONDS * 1000;
        ctx.waitUntil(this.#refresh());
    }

    /** Returns a random current version, or undefined if none are known. */
    pick() {
        return pick(this.#versions);
    }
}

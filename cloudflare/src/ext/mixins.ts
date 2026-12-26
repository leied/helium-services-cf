// Every request to Google also asks about a few extensions that somebody else
// has, so that it doesn't tell what a single person has installed.

import { sample } from './random.ts';
import * as Version from './version.ts';

const CAPACITY = 2048;

export const mixinCount = (requested: number) =>
    requested === 0 ? 0 : Math.ceil(2 * (1 + Math.log2(requested)));

/** Extensions that were asked about recently, with their newest version. */
export class Pool {
    #apps = new Map<string, string>();

    add(appid: string, version: string) {
        const known = this.#apps.get(appid);
        if (known !== undefined && !Version.isNewer(version, known)) {
            return;
        }

        if (known === undefined && this.#apps.size >= CAPACITY) {
            const [evicted] = sample([...this.#apps.keys()], 1);
            this.#apps.delete(evicted);
        }

        this.#apps.set(appid, version);
    }

    pick(exclude: ReadonlySet<string>, count: number) {
        const candidates = [...this.#apps]
            .filter(([appid]) => !exclude.has(appid));

        return sample(candidates, count)
            .map(([appid, version]) => ({ appid, version }));
    }
}

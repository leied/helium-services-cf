// Asks Google about extensions, in the name of a made-up Chrome.

import { userAgent } from './chrome-versions.ts';
import type { Cup } from './cup.ts';
import * as Omaha from './omaha.ts';
import { pick } from './random.ts';

const UPDATE_URL = 'https://clients2.google.com/service/update2/json';
const TIMEOUT_MS = 30_000;

/** Throws unless Google answers, and has signed what it says. */
export const check = async (
    apps: Pick<Omaha.App, 'appid' | 'version' | 'updatecheck'>[],
    chrome: string,
    cup: Cup,
) => {
    const memory = pick([4, 8, 16])!;
    const body = new TextEncoder().encode(
        Omaha.encodeRequest(apps, { chrome, memory }),
    );
    const { query, verify } = await cup.prepare(body);

    const response = await fetch(`${UPDATE_URL}?${query}`, {
        method: 'POST',
        // these are what Chrome sends, and all that is sent: nothing of the
        // request that was made to us is passed on
        headers: {
            'accept': '*/*',
            'content-type': 'application/json',
            'priority': 'u=4, i',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'no-cors',
            'sec-fetch-site': 'none',
            'user-agent': userAgent(chrome),
            'x-goog-update-appid': apps.map(({ appid }) => appid).join(','),
            'x-goog-update-interactivity': 'bg',
            'x-goog-update-updater': `chrome-${chrome}`,
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`status ${response.status}`);
    }

    const answer = await response.arrayBuffer();
    await verify(answer, response.headers);

    return Omaha.decodeResponse(new TextDecoder().decode(answer));
};

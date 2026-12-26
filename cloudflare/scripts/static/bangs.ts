import { readFile } from 'node:fs/promises';
import { download } from './download.ts';

const read = (name: string) =>
    readFile(new URL(`../../../svc/${name}`, import.meta.url), 'utf8');

// Only checks that the file is whole, it is served exactly as it came. It has
// a licence in // comments at the top and trailing commas, which Helium reads
// fine and JSON.parse doesn't.
const count = (text: string) => {
    const bangs = JSON.parse(
        text.replace(/^(\s*\/\/.*\n)+/, '').replace(/,(?=\s*\])/g, ''),
    );
    if (!Array.isArray(bangs) || bangs.length < 1000) {
        throw new Error('this does not look like the list of bangs');
    }

    return bangs.length;
};

export const build = async () => {
    // same place upstream's nginx container gets it from
    const script = await read('nginx/refresh-bangs.sh');
    const url = script.match(/BANG_SOURCE="(https:[^"]+)"/)?.[1];

    try {
        if (!url) {
            throw new Error('no BANG_SOURCE in refresh-bangs.sh');
        }
        const text = new TextDecoder().decode(await download(url));
        return { text, count: count(text), source: url };
    } catch (e) {
        console.warn(`bangs: using the copy in this repo, ${e}`);
        const text = await read('bangs/bangs.json');
        return { text, count: count(text), source: 'svc/bangs/bangs.json' };
    }
};

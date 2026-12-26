import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { download } from './download.ts';

const run = promisify(execFile);
const maxBuffer = 16 * 1024 * 1024;

// Browsers only ever ask for the compiled .bdic files. The sources they are
// made from are five times the size, so the index links to Chromium instead.
const wanted = (path: string) =>
    /^([\w-]+\/)?[\w.-]+$/.test(path)
    && /(\.bdic|^(.*\/)?(COPYING|LICENSE|README)[\w.-]*)$/.test(path);

const exists = (path: string) => stat(path).then(() => true, () => false);

const getTarball = async (cacheDir: string) => {
    const script = await readFile(
        new URL('../../../svc/nginx/refresh-dicts.sh', import.meta.url),
        'utf8',
    );
    const commit = script.match(/DICT_COMMIT="([0-9a-f]{40})"/)?.[1];
    const url = script.match(/DICT_TARBALL="(https:[^"]+)"/)?.[1];
    if (!commit || !url) {
        throw new Error('no dictionary commit in refresh-dicts.sh');
    }

    const file = join(cacheDir, `dictionaries-${commit}.tar.gz`);
    if (!await exists(file)) {
        console.log(`dictionaries: downloading ${commit}`);
        const bytes = await download(
            url.replace('$DICT_COMMIT', commit),
            { timeoutMs: 300_000 },
        );
        await mkdir(cacheDir, { recursive: true });
        await writeFile(`${file}.part`, bytes);
        await rename(`${file}.part`, file);
    }

    return { commit, file };
};

export const build = async (outDir: string, cacheDir: string) => {
    const { commit, file } = await getTarball(cacheDir);

    const { stdout } = await run('tar', ['-tzf', file], { maxBuffer });
    const names = stdout.split('\n');
    // keep the names exactly as tar prints them, it only finds them that way
    const files = names.filter((name) => wanted(name.replace(/^\.\//, '')));
    const count = files.filter((name) => name.endsWith('.bdic')).length;
    if (count < 40) {
        throw new Error(`only ${count} dictionaries in the tarball`);
    }

    await mkdir(outDir, { recursive: true });
    await run('tar', ['-xzf', file, '-C', outDir, ...files], { maxBuffer });

    const source = 'https://chromium.googlesource.com/chromium/deps/'
        + `hunspell_dictionaries/+/${commit}`;
    const links = files
        .map((name) => name.replace(/^\.\//, ''))
        .sort()
        .map((name) => `<li><a href="${name}">${name}</a></li>`);
    await writeFile(
        join(outDir, 'index.html'),
        `<!doctype html>
<meta charset="utf-8">
<title>Dictionaries</title>
<h1>Dictionaries</h1>
<p>From <a href="${source}">Chromium</a>, which also has their sources.</p>
<ul>
${links.join('\n')}
</ul>
`,
    );

    return { count, commit };
};

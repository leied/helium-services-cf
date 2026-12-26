// The older protocol, which extension installs still use: a GET request with
// one `x=` parameter per extension, answered with XML or a redirect.

import { HttpError } from './http.ts';
import * as Omaha from './omaha.ts';

const decodeApp = (x: string): Omaha.App => {
    const params = new URLSearchParams(x);

    return {
        appid: Omaha.appid('id', params.get('id')),
        version: Omaha.version('v', params.get('v')),
        updatecheck: params.has('uc') ? {} : undefined,
        events: 0,
    };
};

export const decodeQuery = (query: URLSearchParams) => {
    const xs = query.getAll('x');
    const redirect = query.getAll('response').includes('redirect');

    if (xs.length === 0) {
        throw new HttpError('missing x');
    }
    if (xs.length > Omaha.MAX_APPS) {
        throw new HttpError('too many apps');
    }
    if (redirect && xs.length > 1) {
        throw new HttpError('invalid x');
    }

    return { apps: xs.map(decodeApp), redirect };
};

const ENTITIES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
};

const element = (
    name: string,
    attributes: Record<string, string | number>,
    children = '',
) => {
    const list = Object.entries(attributes)
        .map(([key, value]) => {
            const escaped = String(value)
                .replace(/[&<>"']/g, (char) => ENTITIES[char]);
            return ` ${key}="${escaped}"`;
        })
        .join('');

    return children
        ? `<${name}${list}>${children}</${name}>`
        : `<${name}${list}/>`;
};

const encodeUpdateCheck = (check: NonNullable<Omaha.Answer['updatecheck']>) => {
    if (check.status !== 'ok') {
        return element('updatecheck', { status: check.status });
    }

    return element('updatecheck', {
        status: 'ok',
        codebase: check.url,
        version: check.version,
        hash_sha256: check.sha256,
        // clients read this as a 32-bit number
        ...(check.size < 2 ** 31 && { size: check.size }),
    });
};

export const encodeXml = (answers: Omaha.Answer[]) => {
    const apps = answers.map(({ appid, status, updatecheck }) =>
        element(
            'app',
            { appid, status },
            updatecheck && encodeUpdateCheck(updatecheck),
        )
    );

    return '<?xml version="1.0" encoding="UTF-8"?>' + element(
        'gupdate',
        {
            xmlns: 'http://www.google.com/update2/response',
            protocol: '2.0',
        },
        element('daystart', Omaha.daystart()) + apps.join(''),
    );
};

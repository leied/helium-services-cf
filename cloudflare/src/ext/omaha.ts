// Omaha 4, the JSON protocol browsers check for updates with:
// https://chromium.googlesource.com/chromium/src/+/main/docs/updater/protocol_4.md
//
// Only what an answer depends on is ever read from a request. Session ids,
// install dates and the like never make it past this file.

import { HttpError } from './http.ts';
import * as Version from './version.ts';

const PROTOCOL = '4.0';
// keeps responses from being run as a script
const PREFIX = ")]}'";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_APPS = 256;
const MAX_STRING_LENGTH = 1024;
const MAX_LIST_LENGTH = 64;

/** What a client may ask of an update, in the form it's sent in. */
export type UpdateCheck = {
    rollback_allowed?: true;
    sameversionupdate?: true;
    targetversionprefix?: string;
    updatedisabled?: true;
};

export type App = {
    appid: string;
    version?: string;
    /** missing if the client won't act on an update */
    updatecheck?: UpdateCheck;
    /** how many events the client reports on */
    events: number;
};

export type Update = {
    status: 'ok';
    version: string;
    pipeline: string;
    url: string;
    sha256: string;
    size: number;
};

export type Answer = {
    appid: string;
    status: string;
    updatecheck?: Update | { status: 'noupdate' | 'error-internal' };
    /** how many events to acknowledge */
    events?: number;
};

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** A string member, undefined if it's missing or empty. */
export const string = (name: string, value: unknown) => {
    if (value === undefined || value === null || value === '') {
        return;
    }
    if (typeof value !== 'string') {
        throw new HttpError(`invalid ${name}`);
    }
    if (value.length > MAX_STRING_LENGTH) {
        throw new HttpError(`${name} too long`);
    }

    return value;
};

export const appid = (name: string, value: unknown) => {
    const id = string(name, value);
    if (!id || !/^[!-~]+$/.test(id)) {
        throw new HttpError(`invalid ${name}`);
    }

    return id;
};

/** Whether this can be an extension or component, or is something else. */
export const isCrxId = (id: string) => /^[a-p]{32}$/.test(id);

export const version = (name: string, value: unknown) => {
    const raw = string(name, value);
    if (raw === undefined) {
        return;
    }

    const parsed = Version.parse(raw);
    if (parsed === undefined) {
        throw new HttpError(`invalid ${name}`);
    }

    return parsed;
};

/** Reads a boolean in any of the forms Chromium has sent them in. */
const flag = (name: string, value: unknown) => {
    switch (value) {
        case true:
        case 1:
        case '1':
        case 'true':
            return true;
        case undefined:
        case null:
        case false:
        case 0:
        case '0':
        case 'false':
        // unknown
        case -1:
        case '-1':
            return;
        default:
            throw new HttpError(`invalid ${name}`);
    }
};

const decodeUpdateCheck = (value: unknown): UpdateCheck | undefined => {
    if (value === undefined || value === null) {
        return;
    }
    if (!isObject(value)) {
        throw new HttpError('invalid updatecheck');
    }

    const check: UpdateCheck = {};
    for (
        const name of [
            'rollback_allowed',
            'sameversionupdate',
            'updatedisabled',
        ] as const
    ) {
        if (flag(name, value[name])) {
            check[name] = true;
        }
    }

    const prefix = string('targetversionprefix', value.targetversionprefix);
    if (prefix) {
        check.targetversionprefix = prefix;
    }

    return check;
};

const countEvents = (value: unknown) => {
    const events = list(value);
    if (events.length > MAX_LIST_LENGTH) {
        throw new HttpError('events too long');
    }

    return events.length;
};

/** Decodes an update check, throws an HttpError if it isn't a valid one. */
export const decodeRequest = (body: string): App[] => {
    let request: unknown;
    try {
        request = JSON.parse(body)?.request;
    } catch {
        // told apart below
    }

    if (!isObject(request)) {
        throw new HttpError('malformed request');
    }
    if (request.protocol !== PROTOCOL) {
        const got = JSON.stringify(request.protocol ?? '').slice(0, 32);
        throw new HttpError(`unsupported protocol ${got}`);
    }

    const apps = list(request.apps);
    if (apps.length > MAX_APPS) {
        throw new HttpError('too many apps');
    }

    return apps.map((app) => {
        if (!isObject(app)) {
            throw new HttpError('malformed request');
        }

        return {
            appid: appid('appid', app.appid),
            version: version('version', app.version),
            updatecheck: decodeUpdateCheck(app.updatecheck),
            events: countEvents(app.events),
        };
    });
};

const encodeUpdateCheck = (check: Answer['updatecheck']) => {
    if (check?.status !== 'ok') {
        return check;
    }

    const { version, pipeline, url, sha256, size } = check;
    return {
        status: 'ok',
        nextversion: version,
        pipelines: [{
            pipeline_id: pipeline,
            operations: [
                { type: 'download', size, out: { sha256 }, urls: [{ url }] },
                { type: 'crx3', in: { sha256 } },
            ],
        }],
    };
};

const EPOCH_2007 = Date.UTC(2007, 0, 1);

/** The server's date, which clients keep to report how old an install is. */
export const daystart = (now = Date.now()) => ({
    elapsed_days: Math.floor((now - EPOCH_2007) / 86_400_000),
    elapsed_seconds: Math.floor(now / 1000) % 86_400,
});

export const encodeResponse = (answers: Answer[]) => {
    const apps = answers.map(({ appid, status, updatecheck, events }) => ({
        appid,
        status,
        updatecheck: encodeUpdateCheck(updatecheck),
        events: events && Array(events).fill({ status: 'ok' }),
    }));

    const response = { protocol: PROTOCOL, daystart: daystart(), apps };
    return `${PREFIX}\n${JSON.stringify({ response })}`;
};

/** What Google said about an app. */
export type UpstreamAnswer = {
    appid: string;
    status: string;
    /** set if there is an update */
    version?: string;
    /** the whole extension, missing if there are only ways to patch it */
    package?: { id: string; urls: string[]; sha256: string; size: number };
};

const isHttpUrl = (url: unknown): url is string =>
    typeof url === 'string' &&
    /^https?:\/\/[^/\s\p{Cc}][^\s\p{Cc}]*$/u.test(url);

const sha256 = (value: unknown) => {
    const hash = isObject(value) ? value.sha256 : undefined;
    if (typeof hash === 'string' && /^[0-9a-f]{64}$/i.test(hash)) {
        return hash.toLowerCase();
    }
};

const isSize = (size: unknown): size is number =>
    Number.isSafeInteger(size) && (size as number) > 0;

/** Finds the first pipeline that downloads and installs the whole thing. */
const findPackage = (pipelines: unknown): UpstreamAnswer['package'] => {
    for (const pipeline of list(pipelines)) {
        if (!isObject(pipeline)) {
            continue;
        }

        const operations = list(pipeline.operations);
        const [download, crx3] = operations;
        if (
            operations.length !== 2 ||
            !isObject(download) || download.type !== 'download' ||
            !isObject(crx3) || crx3.type !== 'crx3'
        ) {
            continue;
        }

        const { size } = download;
        const hash = sha256(download.out);
        const urls = list(download.urls)
            .map((url) => isObject(url) ? url.url : undefined)
            .filter(isHttpUrl);

        if (!hash || hash !== sha256(crx3.in) || !isSize(size) || !urls[0]) {
            continue;
        }

        const id = pipeline.pipeline_id;
        return {
            id: typeof id === 'string' ? id : '',
            urls,
            sha256: hash,
            size,
        };
    }
};

const decodeUpstreamApp = (app: unknown): UpstreamAnswer | undefined => {
    if (
        !isObject(app) ||
        typeof app.appid !== 'string' ||
        typeof app.status !== 'string'
    ) {
        return;
    }

    const answer = { appid: app.appid, status: app.status };
    const check = app.updatecheck;
    if (app.status !== 'ok' || check === undefined) {
        return answer;
    }
    if (!isObject(check) || typeof check.status !== 'string') {
        return;
    }
    if (check.status !== 'ok') {
        return answer;
    }

    const next = Version.parse(String(check.nextversion));
    if (next === undefined) {
        return;
    }

    return { ...answer, version: next, package: findPackage(check.pipelines) };
};

/** Decodes Google's answer. Like Chromium, skips apps that make no sense. */
export const decodeResponse = (body: string) => {
    if (!body.startsWith(PREFIX)) {
        throw new Error('response has no safe JSON prefix');
    }

    const response = JSON.parse(body.slice(PREFIX.length))?.response;
    if (response?.protocol !== PROTOCOL) {
        throw new Error('response has an unsupported protocol');
    }

    return list(response.apps)
        .map(decodeUpstreamApp)
        .filter((app) => app !== undefined);
};

const uuid = () => `{${crypto.randomUUID()}}`;

/** Encodes an update check the way desktop Chrome on Windows sends it. */
export const encodeRequest = (
    apps: Pick<App, 'appid' | 'version' | 'updatecheck'>[],
    { chrome, memory }: { chrome: string; memory: number },
) =>
    // Chromium writes members in alphabetical order, so these are too
    JSON.stringify({
        request: {
            '@os': 'win',
            '@updater': 'chrome',
            acceptformat: 'crx3,download,run',
            apps: apps.map(({ appid, version, updatecheck }) => ({
                appid,
                enabled: true,
                installsource: 'ondemand',
                lang: '',
                updatecheck: updatecheck ?? {},
                version: version ?? '0.0.0.0',
            })),
            arch: 'x86_64',
            dedup: 'cr',
            domainjoined: false,
            hw: {
                avx: false,
                physmemory: memory,
                sse: false,
                sse2: false,
                sse3: false,
                sse41: false,
                sse42: false,
                ssse3: false,
            },
            ismachine: false,
            os: {
                arch: 'x86_64',
                platform: 'Windows',
                version: '10.0.26100.3476',
            },
            prodversion: chrome,
            protocol: PROTOCOL,
            requestid: uuid(),
            sessionid: uuid(),
            updaterversion: chrome,
        },
    });

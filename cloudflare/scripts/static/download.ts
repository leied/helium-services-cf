import { setTimeout as sleep } from 'node:timers/promises';

// the block list build swaps out the global one, see filter-lists.ts
const { fetch } = globalThis;

type Options = {
    timeoutMs?: number;
    attempts?: number;
    signal?: AbortSignal;
};

const message = (e: unknown) => {
    const { name, message, cause } = e as Error;
    if (name === 'TimeoutError') {
        return 'timed out';
    }
    return cause instanceof Error ? cause.message : message;
};

const attempt = async (
    url: string,
    timeoutMs: number,
    signal?: AbortSignal,
) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });

    if (response.status !== 200) {
        await response.body?.cancel();
        const retry = response.status === 429 || response.status >= 500;
        throw Object.assign(new Error(`HTTP ${response.status}`), {
            final: !retry,
        });
    }

    return new Uint8Array(await response.arrayBuffer());
};

export const download = async (
    url: string,
    { timeoutMs = 30_000, attempts = 3, signal }: Options = {},
) => {
    for (let n = 1;; n++) {
        try {
            return await attempt(url, timeoutMs, signal);
        } catch (e) {
            signal?.throwIfAborted();
            if (n >= attempts || (e as { final?: boolean }).final) {
                throw new Error(message(e));
            }
            await sleep(n * 1000, undefined, { signal });
        }
    }
};

export const isHtml = (bytes: Uint8Array) =>
    /^\s*(<!doctype html|<html|<head)/i.test(
        new TextDecoder().decode(bytes.subarray(0, 200)),
    );

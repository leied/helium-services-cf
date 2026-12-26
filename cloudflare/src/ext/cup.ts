// Client Update Protocol: Google signs every answer together with the request
// it belongs to, so nobody in between can change or replay either of them.
// https://chromium.googlesource.com/chromium/src/+/main/docs/updater/cup.md

import { decodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { decodeHex, encodeHex } from '@std/encoding/hex';

const ALGORITHM = 'ML-DSA-44';
const SIGNATURE_BYTES = 2420;

export type CupKey = {
    VERSION: number;
    /** base64 of the DER-encoded public key */
    KEY: string;
};

const sha256 = async (data: BufferSource) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', data));

const parseProof = (proof: string | null) => {
    const match = proof?.match(/^(?:W\/)?"?([0-9a-f]+):([0-9a-f]{64})"?$/i);
    if (!match || match[1].length !== SIGNATURE_BYTES * 2) {
        throw new Error('malformed or missing CUP proof');
    }

    return {
        signature: decodeHex(match[1]),
        requestHash: match[2].toLowerCase(),
    };
};

export class Cup {
    #keyId: string;
    #spki: string;
    #key?: CryptoKey;

    constructor({ VERSION, KEY }: CupKey) {
        this.#keyId = `${ALGORITHM}-${VERSION}`;
        this.#spki = KEY;
    }

    async #getKey() {
        this.#key ??= await crypto.subtle.importKey(
            'spki',
            decodeBase64(this.#spki),
            ALGORITHM,
            false,
            ['verify'],
        );

        return this.#key;
    }

    /** Returns what to add to the URL, and what to check the answer with. */
    async prepare(request: Uint8Array<ArrayBuffer>) {
        const nonce = crypto.getRandomValues(new Uint8Array(32));
        const cup2key = `${this.#keyId}:${encodeBase64Url(nonce)}`;
        const requestHash = await sha256(request);

        return {
            query: `cup2key=${cup2key}&cup2hreq=${encodeHex(requestHash)}`,

            /** Throws unless Google signed this very answer to our request. */
            verify: async (response: ArrayBuffer, headers: Headers) => {
                if (response.byteLength === 0) {
                    throw new Error('empty CUP response');
                }

                // proxies may drop the first one, so it's sent twice
                const proof = parseProof(
                    headers.get('x-cup-server-proof') ?? headers.get('etag'),
                );
                if (proof.requestHash !== encodeHex(requestHash)) {
                    throw new Error('CUP server saw a different request');
                }

                const signed = await sha256(
                    new Uint8Array([
                        ...requestHash,
                        ...await sha256(response),
                        ...new TextEncoder().encode(cup2key),
                    ]),
                );
                const valid = await crypto.subtle.verify(
                    ALGORITHM,
                    await this.#getKey(),
                    proof.signature,
                    signed,
                );
                if (!valid) {
                    throw new Error('bad CUP signature');
                }
            },
        };
    }
}

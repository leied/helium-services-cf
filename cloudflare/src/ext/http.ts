export const text = (status: number, message: string) =>
    new Response(message, {
        status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });

/** Errors a client is told about, with the status to send. */
export class HttpError extends Error {
    status: number;

    constructor(message: string, status = 400) {
        super(message);
        this.status = status;
    }
}

/** Reads a body of at most `limit` bytes, without buffering more than that. */
export const readBody = async (request: Request, limit: number) => {
    const chunks: Uint8Array[] = [];
    let size = 0;

    for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > limit) {
            throw new HttpError('request too large', 413);
        }

        chunks.push(chunk);
    }

    const decoder = new TextDecoder();
    return chunks
        .map((chunk) => decoder.decode(chunk, { stream: true }))
        .concat(decoder.decode())
        .join('');
};

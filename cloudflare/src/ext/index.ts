import type { Handler } from '../env.ts';

export const handle: Handler = () =>
    new Response('not implemented\n', { status: 501 });

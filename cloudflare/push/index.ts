import { DurableObject } from 'cloudflare:workers';

export class Hub extends DurableObject {}

export default {
    fetch: () => new Response('not implemented\n', { status: 501 }),
} satisfies ExportedHandler;

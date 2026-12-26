// Nothing here asks for a password, Helium has no way to send one. So this
// keeps strangers from using it to flood Google, Helium or the push server.
//
// The numbers are in the wrangler configs. Cloudflare counts separately in
// each of its locations, and only roughly. A refused request still counts
// towards the daily limit of the free plan.

const PERIOD_SECONDS = 60;

/** What to count requests by: the address, or the network it's in for IPv6. */
export const getClient = (ip: string) => {
    if (!ip.includes(':')) {
        return ip;
    }

    // Everyone with IPv6 has at least a /64, which is more addresses than
    // could ever be counted one by one.
    const [before, after] = ip.split('::').map((part) =>
        part === '' ? [] : part.split(':')
    );
    const zeros = after ? 8 - before!.length - after.length : 0;
    const groups = [...before!, ...Array(zeros).fill('0'), ...after ?? []];

    return groups
        .slice(0, 4)
        .map((group) => parseInt(group, 16).toString(16))
        .join(':');
};

/** Returns what to answer if this is one request too many. */
export const refuse = async (request: Request, limiter: RateLimit) => {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const { success } = await limiter.limit({ key: getClient(ip) });

    if (!success) {
        return new Response('too many requests\n', {
            status: 429,
            headers: { 'Retry-After': String(PERIOD_SECONDS) },
        });
    }
};

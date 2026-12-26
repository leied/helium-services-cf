export const pick = <T>(items: readonly T[]): T | undefined =>
    items[crypto.getRandomValues(new Uint32Array(1))[0] % items.length];

/** Moves `count` randomly chosen items to the front and returns them. */
export const sample = <T>(items: T[], count = items.length) => {
    const chosen = Math.min(count, items.length);
    const random = crypto.getRandomValues(new Uint32Array(chosen));

    for (let i = 0; i < chosen; i++) {
        const j = i + (random[i] % (items.length - i));
        [items[i], items[j]] = [items[j], items[i]];
    }

    return items.slice(0, chosen);
};

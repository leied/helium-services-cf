// Version numbers with the rules of Chromium's base::Version: dot-separated
// 32-bit numbers, where missing trailing ones count as zero.

const MAX = 0xffff_ffff;

const components = (version: string) => version.split('.').map(Number);

/** The version as Chromium would write it, or undefined if it isn't one. */
export const parse = (version: string) => {
    // only the first number may not have leading zeros
    if (!/^(0|[1-9]\d*)(\.\d+)*$/.test(version)) {
        return;
    }

    const numbers = components(version);
    return numbers.every((n) => n <= MAX) ? numbers.join('.') : undefined;
};

/** Whether `a` is newer than `b`. Both must have been through `parse`. */
export const isNewer = (a: string, b: string) => {
    const [left, right] = [components(a), components(b)];

    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const difference = (left[i] ?? 0) - (right[i] ?? 0);
        if (difference !== 0) {
            return difference > 0;
        }
    }

    return false;
};

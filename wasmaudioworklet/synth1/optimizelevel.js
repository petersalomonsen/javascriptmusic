// The optimize level of live compiles, set by the "Optimize AssemblyScript"
// checkbox and kept in localStorage: -O0 when it is off, -O2 when it is on.
// -O1 was the level of "on" before; it runs heavy Faust instruments about 4x slower
// than -O2, so a stored 1 now means 2. Exports don't use this.
const KEY = 'asOptimizeLevel';
const OPTIMIZED = 2;

export function getLiveOptimizeLevel() {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    if (stored === null) return OPTIMIZED;
    const level = Number(stored);
    return level === 0 ? 0 : Math.max(OPTIMIZED, level || 0);
}

export function setLiveOptimize(on) {
    localStorage.setItem(KEY, String(on ? OPTIMIZED : 0));
}

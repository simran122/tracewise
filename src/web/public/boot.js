// Runs before the app's modules (classic script, same origin, CSP-safe).
// Zod reads this when it loads: with jitless it never probes `new Function`, which the CSP forbids (no 'unsafe-eval').
globalThis.__zod_globalConfig = Object.assign(globalThis.__zod_globalConfig || {}, { jitless: true });

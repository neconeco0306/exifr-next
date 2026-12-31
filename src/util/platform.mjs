import g from '../polyfill/global.mjs'

export const node = !!(typeof global !== 'undefined' && typeof process !== 'undefined' && process.versions && process.versions.node)
// Node.js has a navigator too, since version 21. Electron has a real one.
export const browser = typeof navigator !== 'undefined' && !(node && /^Node\.js/.test(navigator.userAgent))
export const worker = browser && typeof HTMLImageElement === 'undefined'

// Needed for webpack. It otherwise packs 'buffer' npm module with the code
export const Buffer = g.Buffer
// Needed for ESLint. It doesn't yet support global BigInt.
export const BigInt = g.BigInt
export const hasBuffer = !!Buffer
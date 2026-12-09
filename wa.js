// The ONE place that loads the WhatsApp library (Baileys). Lumi now runs on @itsliaaa/baileys (an enhanced Baileys v7 fork).
//  - BAILEYS_PACKAGE=@whiskeysockets/baileys switches back to the original with no code change (set it on Railway).
//  - If the chosen package isn't installed, she falls back to @whiskeysockets/baileys instead of crashing (and says so in the log).
const WANTED = process.env.BAILEYS_PACKAGE || '@itsliaaa/baileys';
const FALLBACK = '@whiskeysockets/baileys';

function load(name) { return require(name); }
let lib; let used = WANTED;
try { lib = load(WANTED); }
catch (e) {
  const missing = e && e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(WANTED);
  if (!missing || WANTED === FALLBACK) throw e;
  console.warn(`[wa] ${WANTED} is not installed, using ${FALLBACK} instead. Run "npm install" to get it.`);
  used = FALLBACK; lib = load(FALLBACK);
}
// The fork exports makeWASocket by name; the rest of Lumi uses `.default`. Give it both.
const sock = lib.default && typeof lib.default === 'function' ? lib.default : lib.makeWASocket || (lib.default && lib.default.makeWASocket);
// Always a plain copy: an ES module's exports object is frozen, so we can't add to it or change it.
const out = { ...lib, default: sock };
Object.defineProperty(out, '__package', { value: used, enumerable: false });
module.exports = out;

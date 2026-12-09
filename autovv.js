// .autovv on|off (main owner, only from her own number): every view-once photo, video or voice note she sees is forwarded to
// the private chat where you switched it on, with who sent it and where. Off by default. Nothing is forwarded for linked (paired) accounts,
// for messages from owners, or for anything she could not save (too big, expired): for those she sends a short note instead.
// She keeps the copy in memory only (see vault.js) and sends it as soon as the message arrives, so it works even if it is opened first.
const config = require('./config');
const settings = require('./settings');
const log = require('./logger');
const vault = require('./vault');
const viewonce = require('./viewonce');
const { numberOf } = require('./jid');
const { createStore } = require('./jsonStore');

const store = createStore('autovv', { on: false, dest: null });
const sentAt = []; // timestamps, to cap a flood
const MAX_PER_HOUR = parseInt(process.env.AUTOVV_MAX_PER_HOUR, 10) || 60;

const destination = () => store.data.dest || (config.owner.ids[0] ? `${config.owner.ids[0]}@s.whatsapp.net` : null);
const phoneOf = (msg) => [msg.key.participantPn, msg.key.participantAlt, msg.key.participant, msg.key.remoteJidAlt, msg.key.remoteJid]
  .filter((j) => j && /@s\.whatsapp\.net$/.test(j)).map(numberOf)[0] || null;

async function where(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!jid.endsWith('@g.us')) return 'a private chat';
  try { const meta = await sock.groupMetadata(jid); if (meta && meta.subject) return `the group "${meta.subject}"`; } catch (_) { /* fall back */ }
  return 'a group';
}

// Called by the message handler once the copy has been saved (cached = it worked). Never throws.
async function forward(sock, msg, cached) {
  try {
    if (!store.data.on || msg.key.fromMe) return false;
    const rec = vault.lookup(msg.key.remoteJid, msg.key.id);
    if (!rec || !rec.viewOnce) return false;
    const ids = [msg.key.participant, msg.key.participantAlt, msg.key.participantPn, msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean).map(numberOf);
    if (ids.some((n) => settings.isOwner(n))) return false; // your own and your sub-owners' view-once messages are not forwarded
    const dest = destination(); if (!dest) return false;
    const now = Date.now();
    while (sentAt.length && now - sentAt[0] > 3600000) sentAt.shift();
    if (sentAt.length >= MAX_PER_HOUR) return false;
    sentAt.push(now);

    const num = phoneOf(msg);
    const who = `${rec.pushName ? `${rec.pushName} ` : ''}${num ? `(+${num})` : '(hidden number)'}`.trim();
    const header = `👁️ View-once from ${who} in ${await where(sock, msg)}`;
    const found = viewonce.findViewOnce(msg.message) || viewonce.findViewOnce(rec.raw && rec.raw.message);
    if (!cached || !rec.mediaBuffer || !found) { await sock.sendMessage(dest, { text: `${header}\nI couldn't save it (too big, or WhatsApp stopped serving it).` }); return true; }
    const content = viewonce.buildContent(found, rec.mediaBuffer);
    if (content.image || content.video) content.caption = `${header}${content.caption ? `\n${content.caption}` : ''}`;
    await sock.sendMessage(dest, content);
    if (!content.image && !content.video) await sock.sendMessage(dest, { text: header });
    return true;
  } catch (e) { log.warn('autovv forward failed:', e.message); return false; }
}

module.exports = [
  {
    name: 'autovv', aliases: ['autoreveal'], category: 'OWNER', menu: ['autovv on', 'autovv off'], mainOwnerOnly: true, mainOnly: true,
    run: async (ctx) => {
      const a = (ctx.args[0] || '').toLowerCase();
      if (a !== 'on' && a !== 'off') {
        return ctx.reply(`Auto-forward of view-once messages is *${store.data.on ? 'on' : 'off'}*${store.data.on ? ` (to ${store.data.dest === `${ctx.jid}` ? 'this chat' : 'your private chat'})` : ''}.\nUse ${settings.prefix()}autovv on or off, in the private chat where you want them.`);
      }
      if (a === 'off') { store.data.on = false; store.save(); return ctx.reply('Okay. I stop forwarding view-once messages. .vv still works on the ones I saved.'); }
      if (ctx.isGroup && !config.owner.ids[0]) return ctx.reply('Switch it on in our private chat, so I know where to send them.');
      store.data.on = true; store.data.dest = ctx.isGroup ? null : ctx.jid; store.save();
      return ctx.reply(`Done. Every view-once photo, video or voice note I see will be forwarded ${ctx.isGroup ? 'to your number' : 'to this chat'}, with who sent it and where. The senders won't know.\nI skip yours and your sub-owners', and anything on linked accounts. Turn it off with ${settings.prefix()}autovv off.`);
    },
  },
];
module.exports.forward = forward;
module.exports.init = () => store.load();
module.exports._store = store;

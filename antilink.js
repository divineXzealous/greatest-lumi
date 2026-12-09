// Anti-link: Lumi deletes every link sent in a group where it is switched on.
//   .antilink on        delete links and say so once in a while      .antilink silent   delete links, say nothing
//   .antilink off       let links through again                      .antilink          show the current state here
// Group admins and owners can switch it and are never touched. She must be a group admin herself, because
// WhatsApp only lets admins delete other people's messages (if she isn't, she says so once and doesn't pretend).
// ANTILINK_DEFAULT=on switches it on in every group that hasn't been set (default off).
const settings = require('./settings');
const log = require('./logger');
const { numberOf } = require('./jid');
const { groupInfo } = require('./groupTools');
const { createStore } = require('./jsonStore');
const { getText, unwrap } = require('./helpers');

const store = createStore('antilink', { groups: {} });
const TLDS = 'com|net|org|io|me|co|ng|xyz|info|link|ly|gg|app|dev|tv|cc|to|in|uk|us|biz|site|online|shop|store|live|club|top|vip|ru|de|fr|es|br|za|gh|ke|click|page|pro|ai|fun|cloud|tech|world|win|bid|icu';
const LINK = new RegExp(`(?:https?:\\/\\/|www\\.|wa\\.me\\/|chat\\.whatsapp\\.com\\/|t\\.me\\/)\\S+|\\b[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})\\b(?:\\/\\S*)?`, 'i');
const noticeAt = new Map(); // group -> last "no links" notice
const adminWarnAt = new Map(); // group -> last "make me admin" warning

// All the text a message could hold a link in: body, caption, and the link preview's own address.
function textsOf(msg) {
  const m = unwrap(msg.message) || {};
  const ext = m.extendedTextMessage || {};
  return [getText(m), ext.matchedText, ext.canonicalUrl, ext.title, m.documentMessage && m.documentMessage.caption, m.buttonsResponseMessage && m.buttonsResponseMessage.selectedDisplayText]
    .filter(Boolean).join(' ');
}
const hasLink = (msg) => LINK.test(textsOf(msg).replace(/[​-‍⁠﻿]/g, '')); // zero-width tricks don't hide it

const defaultMode = () => (/^(on|1|true|yes)$/i.test(process.env.ANTILINK_DEFAULT || '') ? 'on' : 'off');
const modeOf = (jid) => (store.data.groups[jid] || defaultMode());
const senderIds = (msg) => [...new Set([msg.key.participant, msg.key.participantAlt, msg.key.participantPn].filter(Boolean).map(numberOf))];

// Called for every group message. true = it was a link and it has been dealt with (nothing else should run for it).
async function check(ctx) {
  if (!ctx.isGroup || ctx.paired || ctx.msg.key.fromMe) return false;
  const mode = modeOf(ctx.jid);
  if (mode === 'off') return false;
  if (ctx.isOwner || settings.isOwner(ctx.senderNum)) return false;
  if (!hasLink(ctx.msg)) return false;
  let info;
  try { info = await groupInfo(ctx.sock, ctx.jid); } catch (_) { return false; }
  if (senderIds(ctx.msg).some((n) => info.admins.has(n)) || info.botNumbers.includes(ctx.senderNum)) return false; // admins may post links
  if (!info.botIsAdmin) {
    if (Date.now() - (adminWarnAt.get(ctx.jid) || 0) > 3600000) {
      adminWarnAt.set(ctx.jid, Date.now());
      await ctx.sock.sendMessage(ctx.jid, { text: "Anti-link is on, but I'm not an admin here, so I can't delete links. Make me an admin." }).catch(() => {});
    }
    return false;
  }
  try { await ctx.sock.sendMessage(ctx.jid, { delete: ctx.msg.key }); }
  catch (e) { log.warn('Anti-link delete failed:', e.message); return false; }
  if (mode === 'on' && Date.now() - (noticeAt.get(ctx.jid) || 0) > 60000) {
    noticeAt.set(ctx.jid, Date.now());
    await ctx.sock.sendMessage(ctx.jid, { text: `No links in here, @${ctx.senderNum}.`, mentions: [`${ctx.senderNum}@s.whatsapp.net`] }).catch(() => {});
  }
  return true;
}

module.exports = [
  {
    name: 'antilink', aliases: ['nolinks'], category: 'GROUP TOOLS', menu: ['antilink on', 'antilink off'],
    run: async (ctx) => {
      if (!ctx.isGroup) return ctx.reply('Anti-link is for groups.');
      const info = await groupInfo(ctx.sock, ctx.jid);
      const a = (ctx.args[0] || '').toLowerCase();
      if (!a) return ctx.reply(`Anti-link is *${modeOf(ctx.jid)}* here.${modeOf(ctx.jid) !== 'off' && !info.botIsAdmin ? " (I'm not an admin yet, so I can't delete anything.)" : ''}\nUse ${settings.prefix()}antilink on | silent | off`);
      if (!ctx.isOwner && !info.admins.has(ctx.senderNum)) return ctx.reply('Admins only.');
      if (!['on', 'off', 'silent'].includes(a)) return ctx.reply(`Use ${settings.prefix()}antilink on | silent | off`);
      store.data.groups[ctx.jid] = a; store.save();
      if (a === 'off') return ctx.reply('Anti-link is off. Links are allowed again.');
      return ctx.reply(`${info.botIsAdmin ? '' : "Anti-link is on, but make me an admin or I can't delete anything.\n"}Anti-link is on${a === 'silent' ? ' (silent)' : ''}. I delete every link from non-admins. Admins and owners can still post them.`.trim());
    },
  },
];
module.exports.check = check;
module.exports.hasLink = hasLink;
module.exports.init = () => store.load();
module.exports._store = store;

// Lumi can HEAR voice notes: she turns them into text, then answers what was said like a normal message.
//   (automatic)               a voice note sent to her (private chat, or in a group as a reply to her / with her tagged)
//   .transcribe               reply to any voice note: she writes out what was said          (also .hear / .stt)
//   .listen on|off            owner: switch hearing voice notes on or off in THIS chat (on by default)
//   .vnreply text|voice       owner: how she answers a voice note in THIS chat. text (default) or a voice note
// Speech-to-text: Groq Whisper first (GROQ_API_KEY), Gemini as backup (GEMINI_API_KEY). Each voice note she hears uses a little of that quota.
// Limits: LISTEN_MAX_SECONDS (default 120), LISTEN_COOLDOWN_MS per person (default 8000, owners exempt).
// RECAP_VOICE=on also writes out group voice notes (<= 60 s, max 40 an hour) so .recap knows what was said in them.
const config = require('./config');
const log = require('./logger');
const settings = require('./settings');
const { request } = require('./http');
const { findMedia, download } = require('./helpers');

const MAX_BYTES = 8 * 1024 * 1024;
const maxSeconds = () => { const n = parseInt(process.env.LISTEN_MAX_SECONDS, 10); return Number.isFinite(n) && n > 0 ? n : 120; };
const cooldownMs = () => { const n = parseInt(process.env.LISTEN_COOLDOWN_MS, 10); return Number.isFinite(n) ? n : 8000; };
const groqModel = () => process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const geminiModel = () => process.env.STT_GEMINI_MODEL || config.ai.gemini.model;
const enabled = () => Boolean(config.ai.groq.key || config.ai.gemini.key);

const cache = new Map();   // message id -> { text, provider }
const lastAt = new Map();  // person -> time
const remember = (id, v) => { if (!id) return; cache.set(id, v); if (cache.size > 300) cache.delete(cache.keys().next().value); };

// Speech to text. -> { text, provider } | { text: '' } (no speech) | null (every service failed)
async function transcribe(buf, mime = 'audio/ogg') {
  const type = /^audio\//.test(mime || '') ? String(mime).split(';')[0] : 'audio/ogg';
  const ext = /mp4|m4a|aac/.test(type) ? 'm4a' : /mpeg|mp3/.test(type) ? 'mp3' : /wav/.test(type) ? 'wav' : 'ogg';
  if (config.ai.groq.key) {
    try {
      const form = new FormData();
      form.append('file', new Blob([buf], { type }), `voice.${ext}`);
      form.append('model', groqModel());
      form.append('response_format', 'json');
      form.append('temperature', '0');
      const data = await request('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: `Bearer ${config.ai.groq.key}` }, body: form, timeoutMs: 40000,
      });
      return { text: clean(data && data.text), provider: 'Groq' };
    } catch (e) { log.warn('Groq speech-to-text failed:', e.message); }
  }
  if (config.ai.gemini.key) {
    try {
      const data = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel())}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.ai.gemini.key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: type, data: buf.toString('base64') } }, { text: 'Transcribe this voice note exactly as spoken, in the language spoken. Output only the words, nothing else. If there is no speech, output exactly: [no speech]' }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 1000 },
        }),
        timeoutMs: 40000,
      });
      const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
      return { text: clean(text), provider: 'Gemini' };
    } catch (e) { log.warn('Gemini speech-to-text failed:', e.message); }
  }
  return null;
}
const clean = (t) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return /^\[?\s*no speech\s*\]?\.?$/i.test(s) ? '' : s; };

// Download + transcribe the voice note of a message (its own, or the one it replies to when `quoted`).
// -> { text, provider } | { error: 'none'|'long'|'big'|'download'|'fail'|'off' }
async function hearMessage(sock, msg, { quoted = true } = {}) {
  if (!enabled()) return { error: 'off' };
  const media = quoted ? findMedia(msg, ['audio']) : (() => { const own = require('./helpers').unwrap(msg.message); return own && own.audioMessage ? { node: own.audioMessage, source: { key: msg.key, message: msg.message } } : null; })();
  if (!media) return { error: 'none' };
  const id = media.source.key && media.source.key.id;
  if (id && cache.has(id)) return cache.get(id);
  if ((Number(media.node.seconds) || 0) > maxSeconds()) return { error: 'long' };
  if ((Number(media.node.fileLength) || 0) > MAX_BYTES) return { error: 'big' };
  let buf;
  try { buf = await download(sock, media.source); } catch (_) { return { error: 'download' }; }
  if (!buf || !buf.length || buf.length > MAX_BYTES) return { error: 'big' };
  const res = await transcribe(buf, media.node.mimetype);
  if (!res) return { error: 'fail' };
  remember(id, res);
  return res;
}

// ---- per-chat switches ----
const prefs = (jid) => (settings.getVoiceNote ? settings.getVoiceNote(jid) : { listen: true, reply: 'text' });
const isListening = (jid) => prefs(jid).listen !== false;
const replyMode = (jid) => (prefs(jid).reply === 'voice' ? 'voice' : 'text');

// Called by the chat flow for a voice note sent to her. -> { text } to answer like a typed message,
// { done: true } if she already answered (too long, couldn't hear...), or null to ignore it.
async function hearForChat(ctx) {
  const { sock, msg, jid } = ctx;
  if (!enabled() || !isListening(jid)) return null;
  if (!ctx.isOwner) {
    if (Date.now() - (lastAt.get(ctx.senderNum) || 0) < cooldownMs()) return { done: true };
    lastAt.set(ctx.senderNum, Date.now());
    if (lastAt.size > 2000) lastAt.delete(lastAt.keys().next().value);
  }
  if (!require('./human').enabled()) await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  const r = await hearMessage(sock, msg, { quoted: false });
  if (r.error === 'none') return null;
  if (r.error === 'long') { await ctx.say(`That voice note is too long for me (${Math.round(maxSeconds() / 60 * 10) / 10} min max). Send a shorter one?`); return { done: true }; }
  if (r.error === 'big') { await ctx.say('That voice note is too big for me.'); return { done: true }; }
  if (r.error) { await ctx.say("I couldn't listen to that one. Try sending it again, or type it."); return { done: true }; }
  if (!r.text) { await ctx.say("I couldn't make out anything in that voice note. Can you say it again?"); return { done: true }; }
  return { text: r.text };
}

// Group voice notes -> text for .recap (only when RECAP_VOICE=on). Quiet and capped.
const recapBudget = []; // timestamps of the last hour
async function hearForRecap(sock, msg) {
  if (!/^(1|true|on|yes)$/i.test(process.env.RECAP_VOICE || '') || !enabled()) return null;
  const now = Date.now();
  while (recapBudget.length && now - recapBudget[0] > 3600000) recapBudget.shift();
  const own = require('./helpers').unwrap(msg.message);
  if (!own || !own.audioMessage || (Number(own.audioMessage.seconds) || 0) > 60 || recapBudget.length >= 40) return null;
  recapBudget.push(now);
  const r = await hearMessage(sock, msg, { quoted: false });
  return r && r.text ? r.text : null;
}

module.exports = [
  {
    name: 'transcribe', aliases: ['hear', 'stt'], category: 'AI SYSTEM', menu: ['transcribe'],
    run: async (ctx) => {
      if (!enabled()) return ctx.reply("I can't listen right now: no Groq or Gemini key is set.");
      if (!ctx.isOwner) {
        const wait = cooldownMs() * 2 - (Date.now() - (lastAt.get(ctx.senderNum) || 0));
        if (wait > 0) return ctx.reply(`Give me ${Math.ceil(wait / 1000)} seconds.`);
        lastAt.set(ctx.senderNum, Date.now());
      }
      await ctx.sock.sendPresenceUpdate('composing', ctx.jid).catch(() => {});
      const r = await hearMessage(ctx.sock, ctx.msg, { quoted: true });
      await ctx.sock.sendPresenceUpdate('paused', ctx.jid).catch(() => {});
      if (r.error === 'none') return ctx.reply(`Reply to a voice note with ${settings.prefix()}transcribe and I'll write out what was said.`);
      if (r.error === 'long') return ctx.reply(`That one is too long for me (${maxSeconds()} seconds max).`);
      if (r.error === 'big') return ctx.reply('That audio is too big for me.');
      if (r.error === 'download') return ctx.reply("I couldn't download that voice note.");
      if (r.error) return ctx.reply("I couldn't make sense of that one. Try again in a bit.");
      if (!r.text) return ctx.reply("I couldn't hear any speech in that.");
      return ctx.reply(`🎙️ ${r.text}`);
    },
  },
  {
    name: 'listen', category: 'OWNER', menu: ['listen on|off'], ownerOnly: true,
    run: async (ctx) => {
      const a = (ctx.args[0] || '').toLowerCase();
      if (a !== 'on' && a !== 'off') return ctx.reply(`Hearing voice notes is ${isListening(ctx.jid) ? 'on' : 'off'} here${enabled() ? '' : ' (but no Groq or Gemini key is set, so I cannot)'}.\nUse ${settings.prefix()}listen on or off.`);
      settings.setVoiceNote(ctx.jid, { listen: a === 'on' });
      return ctx.reply(a === 'on' ? "Okay. I'll listen to voice notes sent to me here." : "Okay. I'll ignore voice notes here.");
    },
  },
  {
    name: 'vnreply', aliases: ['vnmode'], category: 'OWNER', menu: ['vnreply text|voice'], ownerOnly: true,
    run: async (ctx) => {
      const a = (ctx.args[0] || '').toLowerCase();
      if (a !== 'text' && a !== 'voice') return ctx.reply(`When someone sends me a voice note here, I answer in ${replyMode(ctx.jid)}.\nChange it: ${settings.prefix()}vnreply text or ${settings.prefix()}vnreply voice`);
      settings.setVoiceNote(ctx.jid, { reply: a });
      return ctx.reply(a === 'voice' ? "Okay. I'll answer voice notes with a voice note here. Long answers stay as text." : "Okay. I'll answer voice notes in text here.");
    },
  },
];
module.exports.transcribe = transcribe;
module.exports.hearMessage = hearMessage;
module.exports.hearForChat = hearForChat;
module.exports.hearForRecap = hearForRecap;
module.exports.replyMode = replyMode;
module.exports.isListening = isListening;
module.exports.enabled = enabled;

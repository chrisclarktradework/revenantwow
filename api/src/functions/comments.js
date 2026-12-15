// GET  /api/comments?addon=<id>  : the comments of one addon, newest first.
// POST /api/comments             : {addon, name, body, website} adds one comment. It shows at once.
// The comments are rows in the Azure table "comments" of the storage account strevenantwowcmnt.
// The connection string is the app setting COMMENTS_CONN of the Static Web App. It is not in the repo.
// Protection: allowed origin, bot trap field, rate limit for each address, length caps, control
// characters removed. The page puts the text in with textContent, so a comment cannot bring in HTML.
const { app } = require('@azure/functions');
const { TableClient } = require('@azure/data-tables');

const ADDONS = ['mana-maximizer', 'pom-bounce', 'shadow-priest-dot-timers'];
const ALLOWED_ORIGINS = [
  'https://www.revenantwow.com',
  'https://revenantwow.com',
  'https://lemon-dune-01b6cce10.5.azurestaticapps.net'
];
const MAX_NAME = 40, MAX_BODY = 1200, MAX_LIST = 100;
const hits = new Map(); // best effort limit: 3 comments per 10 minutes for each address

function text(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/[ \t]+\n/g, '\n').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function json(status, body) {
  return { status, jsonBody: body, headers: { 'Cache-Control': 'no-store' } };
}
function limited(ip, now) {
  const list = (hits.get(ip) || []).filter(t => now - t < 600000);
  if (list.length >= 3) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}
function client(env) {
  const cs = env.COMMENTS_CONN || '';
  if (!cs) return null;
  return TableClient.fromConnectionString(cs, 'comments');
}
// The row key starts with the time counted backwards, so the table gives the newest comment first.
function rowKey(now) {
  const back = (9999999999999 - now).toString().padStart(13, '0');
  return back + '-' + Math.random().toString(36).slice(2, 10);
}

async function list(addon, env) {
  const t = client(env);
  if (!t) return json(503, { error: 'store' });
  const out = [];
  try {
    const q = t.listEntities({ queryOptions: { filter: `PartitionKey eq '${addon}'` } });
    for await (const e of q) {
      out.push({ name: e.name || 'Anonymous', body: e.body || '', when: e.when || '' });
      if (out.length >= MAX_LIST) break;
    }
  } catch (e) {
    return json(503, { error: 'store' });
  }
  return json(200, { ok: true, addon, count: out.length, comments: out });
}

async function add(req, env, now) {
  let b;
  try { b = await req.json(); } catch (e) { return json(400, { error: 'body' }); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'body' });
  if (b.website) return json(200, { ok: true }); // bot trap: accept and keep nothing
  const addon = text(b.addon, 40);
  if (!ADDONS.includes(addon)) return json(400, { error: 'addon' });
  const name = text(b.name, MAX_NAME), body = text(b.body, MAX_BODY);
  if (name.length < 2 || body.length < 2) return json(400, { error: 'fields' });
  const ip = (req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
  if (limited(ip, now)) return json(429, { error: 'rate' });
  const t = client(env);
  if (!t) return json(503, { error: 'store' });
  const when = new Date(now).toISOString();
  try {
    await t.createEntity({ partitionKey: addon, rowKey: rowKey(now), name, body, when });
  } catch (e) {
    return json(503, { error: 'store' });
  }
  const hook = env.COMMENTS_WEBHOOK_URL || '';
  if (hook) {
    try {
      await fetch(hook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `New comment on **${addon}** by **${name}**:\n${body}`.slice(0, 1900) })
      });
    } catch (e) { /* the comment is saved; a failed notice changes nothing */ }
  }
  return json(201, { ok: true, comment: { name, body, when } });
}

app.http('comments', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  handler: async (req, ctx) => {
    const env = process.env, now = Date.now();
    if (req.method === 'GET') {
      const addon = text(new URL(req.url).searchParams.get('addon') || '', 40);
      if (!ADDONS.includes(addon)) return json(400, { error: 'addon' });
      return list(addon, env);
    }
    const origin = req.headers.get('origin') || '';
    if (!ALLOWED_ORIGINS.includes(origin)) return json(403, { error: 'origin' });
    return add(req, env, now);
  }
});

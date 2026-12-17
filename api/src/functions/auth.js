// Raid leader sign-in with Discord.
// GET  /api/auth/login    : starts the Discord sign-in (scope: identify).
// GET  /api/auth/callback : Discord returns here. The function reads the Discord user, then asks the
//                           Revenant bot if that user has the "Raid Maker" role in the Revenant server.
//                           No role: no session, and the page shows "access denied". It stops there.
// GET  /api/auth/me       : the signed-in leader, or 401. The role is checked again on each call.
// POST /api/auth/logout   : ends the session.
// App settings of the Static Web App (not in the repo): DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET,
// DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, RAID_MAKER_ROLE_ID, SESSION_SECRET.
// The session is a cookie signed with HMAC-SHA256. It is HttpOnly, Secure and lasts 12 hours.
const { app } = require('@azure/functions');
const crypto = require('crypto');

const SITE = 'https://revenantwow.com';
const REDIRECT = SITE + '/api/auth/callback';
const PAGE = SITE + '/raid-leader.html';
const API = 'https://discord.com/api/v10';
const SESSION_HOURS = 12;

const b64 = b => Buffer.from(b).toString('base64url');
function sign(value, secret) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}
function safeEqual(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function makeSession(data, secret) {
  const body = b64(JSON.stringify(data));
  return body + '.' + sign(body, secret);
}
function readSession(value, secret) {
  if (!value || !secret) return null;
  const i = value.lastIndexOf('.');
  if (i < 1) return null;
  const body = value.slice(0, i), sig = value.slice(i + 1);
  if (!safeEqual(sig, sign(body, secret))) return null;
  try {
    const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!d || typeof d.id !== 'string' || !(d.exp > Date.now())) return null;
    return d;
  } catch (e) { return null; }
}
function cookies(request) {
  const out = {};
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function setCookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function redirect(url, cookieList) {
  const headers = { Location: url, 'Cache-Control': 'no-store' };
  const res = { status: 302, headers };
  if (cookieList && cookieList.length) res.cookies = cookieList;
  return res;
}
function cookieObj(name, value, maxAge) {
  return { name, value, path: '/', httpOnly: true, secure: true, sameSite: 'Lax', maxAge };
}
function json(status, body) {
  return { status, jsonBody: body, headers: { 'Cache-Control': 'no-store' } };
}

// True only if the Discord user is in the Revenant server and has the Raid Maker role.
async function hasRaidMaker(userId, env) {
  const token = env.DISCORD_BOT_TOKEN || '', guild = env.DISCORD_GUILD_ID || '', role = env.RAID_MAKER_ROLE_ID || '';
  if (!token || !guild || !role || !/^\d{5,25}$/.test(userId)) return { ok: false, why: 'config' };
  const r = await fetch(`${API}/guilds/${guild}/members/${userId}`, { headers: { Authorization: 'Bot ' + token } });
  if (r.status === 404) return { ok: false, why: 'not-member' };
  if (!r.ok) return { ok: false, why: 'discord' };
  const m = await r.json();
  const roles = Array.isArray(m.roles) ? m.roles : [];
  if (!roles.includes(role)) return { ok: false, why: 'no-role' };
  const name = m.nick || (m.user && (m.user.global_name || m.user.username)) || 'Raid leader';
  return { ok: true, name: String(name).slice(0, 60) };
}

// Other functions use this to find the signed-in leader. It checks the role again each time.
async function requireLeader(request, env) {
  const s = readSession(cookies(request).rl_session, env.SESSION_SECRET || '');
  if (!s) return null;
  const check = await hasRaidMaker(s.id, env);
  if (!check.ok) return null;
  return { id: s.id, name: check.name };
}

async function login(request) {
  const env = process.env;
  if (!env.DISCORD_CLIENT_ID || !env.SESSION_SECRET) return redirect(PAGE + '?error=config');
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').toLowerCase();
  if (host.startsWith('www.')) return redirect(SITE + '/api/auth/login');
  const state = crypto.randomBytes(24).toString('base64url');
  const q = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT,
    scope: 'identify', state, prompt: 'none'
  });
  return redirect('https://discord.com/oauth2/authorize?' + q.toString(), [cookieObj('rl_state', state, 600)]);
}

async function callback(request, context) {
  const env = process.env;
  const clear = cookieObj('rl_state', '', 0);
  const url = new URL(request.url);
  const code = url.searchParams.get('code') || '', state = url.searchParams.get('state') || '';
  const want = cookies(request).rl_state || '';
  if (!code || !state || !want || !safeEqual(state, want)) return redirect(PAGE + '?error=state', [clear]);
  try {
    const t = await fetch(API + '/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID || '', client_secret: env.DISCORD_CLIENT_SECRET || '',
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT
      })
    });
    if (!t.ok) return redirect(PAGE + '?error=discord', [clear]);
    const tok = await t.json();
    const u = await fetch(API + '/users/@me', { headers: { Authorization: 'Bearer ' + tok.access_token } });
    if (!u.ok) return redirect(PAGE + '?error=discord', [clear]);
    const user = await u.json();
    const check = await hasRaidMaker(String(user.id || ''), env);
    if (!check.ok) {
      context.log('raid leader sign-in refused: ' + check.why);
      const why = (check.why === 'no-role' || check.why === 'not-member') ? 'denied' : 'error=' + check.why;
      return redirect(PAGE + '?' + (why === 'denied' ? 'denied=1' : why), [clear, cookieObj('rl_session', '', 0)]);
    }
    const session = makeSession({ id: String(user.id), exp: Date.now() + SESSION_HOURS * 3600000 }, env.SESSION_SECRET);
    return redirect(PAGE, [clear, cookieObj('rl_session', session, SESSION_HOURS * 3600)]);
  } catch (e) {
    context.log('raid leader sign-in error: ' + (e && e.message));
    return redirect(PAGE + '?error=discord', [clear]);
  }
}

async function me(request) {
  const leader = await requireLeader(request, process.env);
  if (!leader) return json(401, { ok: false });
  return json(200, { ok: true, name: leader.name });
}

async function logout() {
  return { status: 200, jsonBody: { ok: true }, headers: { 'Cache-Control': 'no-store' }, cookies: [cookieObj('rl_session', '', 0)] };
}

app.http('authLogin', { methods: ['GET'], authLevel: 'anonymous', route: 'auth/login', handler: login });
app.http('authCallback', { methods: ['GET'], authLevel: 'anonymous', route: 'auth/callback', handler: callback });
app.http('authMe', { methods: ['GET'], authLevel: 'anonymous', route: 'auth/me', handler: me });
app.http('authLogout', { methods: ['POST'], authLevel: 'anonymous', route: 'auth/logout', handler: logout });

module.exports = { requireLeader };

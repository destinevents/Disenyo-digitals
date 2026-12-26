// Login for the admin dashboard. The password and signing secret live only in environment variables;
// the browser gets a signed, HttpOnly cookie that page scripts cannot read.
const crypto = require('crypto');
const { sendJson } = require('../paymongo/_utils');

const COOKIE = 'aya_admin';
const SESSION_SECONDS = 8 * 60 * 60;
const MIN_PASSWORD = 12;
const MIN_SECRET = 32;

/** The settings, or null when they are missing or too weak: then nobody can log in. */
function getAdminConfig() {
  const password = process.env.ADMIN_PASSWORD || '';
  const secret = process.env.ADMIN_SESSION_SECRET || '';
  if (password.length < MIN_PASSWORD || secret.length < MIN_SECRET) {
    console.error(`[admin] Set ADMIN_PASSWORD (${MIN_PASSWORD}+ characters) and ADMIN_SESSION_SECRET (${MIN_SECRET}+).`);
    return null;
  }
  return { password, secret };
}

function hmac(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest();
}

// The password is part of the signature, so changing it logs everyone out.
function sign(config, expires) {
  return hmac(config.secret, `session:${expires}:${config.password}`).toString('base64url');
}

function passwordMatches(config, attempt) {
  return typeof attempt === 'string'
    && crypto.timingSafeEqual(hmac(config.secret, attempt), hmac(config.secret, config.password));
}

function setCookie(res, value, maxAge) {
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);
}

function startSession(res, config) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  setCookie(res, `${expires}.${sign(config, expires)}`, SESSION_SECONDS);
}

function endSession(res) {
  setCookie(res, '', 0);
}

function hasSession(req, config) {
  const cookie = String(req.headers.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(`${COOKIE}=`));
  const [expires, signature] = (cookie || '').slice(COOKIE.length + 1).split('.');
  if (!/^\d+$/.test(expires) || !signature || Number(expires) <= Date.now() / 1000) return false;
  const expected = Buffer.from(sign(config, expires));
  const provided = Buffer.from(signature);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/** Changes are only accepted from pages on this same host. */
function isSameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === (req.headers['x-forwarded-host'] || req.headers.host);
  } catch {
    return false;
  }
}

/** Checks the method, settings, origin and session. Answers the request itself and returns false on failure. */
function requireAdmin(req, res, method) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== method) {
    sendJson(res, 405, { error: 'Method not allowed' });
    return false;
  }
  const config = getAdminConfig();
  if (!config) {
    sendJson(res, 503, { error: 'Admin login is not set up.' });
    return false;
  }
  if (method !== 'GET' && !isSameOrigin(req)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return false;
  }
  if (!hasSession(req, config)) {
    sendJson(res, 401, { error: 'Please sign in.' });
    return false;
  }
  return true;
}

module.exports = { getAdminConfig, passwordMatches, startSession, endSession, isSameOrigin, requireAdmin };

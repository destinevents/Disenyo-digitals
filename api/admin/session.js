// POST { password } signs in; DELETE signs out.
const { sendJson, readJsonBody } = require('../paymongo/_utils');
const { getAdminConfig, passwordMatches, startSession, endSession, isSameOrigin } = require('./_auth');

// Slows down guessing. Kept in memory, so each server instance counts separately: a long random
// password is the real protection.
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map();

function recentFailures(ip) {
  const entry = failures.get(ip);
  if (entry && entry.until <= Date.now()) failures.delete(ip);
  return failures.get(ip)?.count || 0;
}

function recordFailure(ip) {
  if (failures.size > 5000) failures.clear();
  failures.set(ip, { count: recentFailures(ip) + 1, until: Date.now() + WINDOW_MS });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST' && req.method !== 'DELETE') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'Forbidden' });

  if (req.method === 'DELETE') {
    endSession(res);
    return sendJson(res, 200, { ok: true });
  }

  const config = getAdminConfig();
  if (!config) return sendJson(res, 503, { error: 'Admin login is not set up.' });

  const ip = req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
  if (recentFailures(ip) >= MAX_FAILURES) {
    return sendJson(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Invalid request.' });
  }
  if (!passwordMatches(config, body?.password)) {
    recordFailure(ip);
    return sendJson(res, 401, { error: 'Incorrect password — try again' });
  }

  failures.delete(ip);
  startSession(res, config);
  return sendJson(res, 200, { ok: true });
};

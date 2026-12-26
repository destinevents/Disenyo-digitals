// GET: the events and registrations the admin dashboard shows.
const { sendJson, getSupabaseRows } = require('../paymongo/_utils');
const { requireAdmin } = require('./_auth');

const EVENTS = 'select=slug,title,date,venue,status,cover_emoji,cover_gradient,ticket_types(price,capacity),registrations(payment_status)&order=date';
const REGISTRATIONS = 'select=id,full_name,email,mobile,archetype,amount_paid,payment_status,registered_at,events(title),ticket_types(name,price)&order=registered_at.desc';

module.exports = async function handler(req, res) {
  if (!requireAdmin(req, res, 'GET')) return;
  try {
    const [events, registrations] = await Promise.all([
      getSupabaseRows('events', EVENTS),
      getSupabaseRows('registrations', REGISTRATIONS),
    ]);
    return sendJson(res, 200, { events, registrations });
  } catch (error) {
    console.error('[admin] Loading data failed:', error.message);
    return sendJson(res, 502, { error: 'Could not load the data.' });
  }
};

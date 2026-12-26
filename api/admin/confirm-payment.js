// POST { id }: marks a pending registration as paid.
const { sendJson, readJsonBody, getSupabaseRows, updateRegistration } = require('../paymongo/_utils');
const { requireAdmin } = require('./_auth');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

module.exports = async function handler(req, res) {
  if (!requireAdmin(req, res, 'POST')) return;

  let id;
  try {
    id = (await readJsonBody(req))?.id;
  } catch {
    // Falls through to the check below.
  }
  if (typeof id !== 'string' || !UUID.test(id)) return sendJson(res, 400, { error: 'Invalid registration.' });

  try {
    const [registration] = await getSupabaseRows('registrations', `id=eq.${id}&select=payment_status,ticket_types(price)`);
    if (!registration) return sendJson(res, 404, { error: 'Registration not found.' });
    if (registration.payment_status !== 'pending') {
      return sendJson(res, 409, { error: 'This registration is no longer pending.' });
    }
    // Record the ticket price as paid so it counts toward Revenue.
    await updateRegistration(id, { payment_status: 'confirmed', amount_paid: registration.ticket_types?.price ?? 0 });
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    console.error('[admin] Confirming payment failed:', error.message);
    return sendJson(res, 502, { error: 'Could not confirm the payment.' });
  }
};

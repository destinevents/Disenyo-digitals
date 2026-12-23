import { createHmac } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { clientBusiness, clientPrompt, clientStore, loadClients, publicProfile, type Client } from '../server/clients.js';
import { clientDepsFromEnv, clientEnvName } from '../server/fromEnv.js';
import { createConversation, createInquiryHandler, type ClientEntry, type HandlerDeps } from '../server/handler.js';
import { createMessengerHandler } from '../server/messenger.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import { emptyFields, type Agent, type AgentResult, type Alert, type LeadFields } from '../server/types.js';
import { safeLinks } from '../src/api.js';

const SESSION = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const ORIGIN = 'https://disenyodigitals.com';
const clients = loadClients();
const sample = clients.get('sample-salon')!;

/** The sample salon as a real client: not a demo, with a phone. */
const real: Client = {
  ...sample,
  config: { ...sample.config, name: 'Ganda Salon', shortName: 'Ganda', demo: false, contact: { email: 'hello@ganda.example', phone: '0917 555 0100', viber: false } },
};

function ai(overrides: Partial<AgentResult> = {}, fields: Partial<LeadFields> = {}): AgentResult {
  return {
    reply: 'Rebond starts at ₱1,500.',
    quickReplies: [],
    fields: { ...emptyFields(), ...fields },
    score: 2,
    summary: 'Asked about rebond.',
    stage: 'qualifying',
    requestedHuman: false,
    requestedCall: false,
    wantsDemo: false,
    handoffReason: null,
    askingForContact: false,
    ...overrides,
  };
}

function agentOf(...replies: AgentResult[]): Agent {
  const queue = [...replies];
  return { respond: vi.fn(async () => (queue.length > 1 ? queue.shift()! : queue[0]!)) };
}

function deps(agent: Agent, extra: Partial<HandlerDeps> = {}): HandlerDeps & { alerts: Alert[] } {
  const alerts: Alert[] = [];
  return {
    store: new MemoryStore(),
    agent,
    notifier: { send: vi.fn(async (a: Alert) => void alerts.push(a)) },
    log: { error: vi.fn(), warn: vi.fn() },
    config: { allowedOrigins: [ORIGIN], ipHashSalt: 'salt' },
    ...extra,
    alerts,
  };
}

function clientChat(client: Client, agent: Agent, extra: Partial<HandlerDeps> = {}) {
  const d = deps(agent, { business: clientBusiness(client), ...extra });
  const conversation = createConversation(d);
  const say = async (message: string) => {
    const r = await conversation.reply({ sessionId: SESSION, message, source: 'website', rateKey: '1.1.1.1' });
    if (r.status !== 200 || !('body' in r)) throw new Error(`status ${r.status}`);
    return r.body;
  };
  return { ...d, say };
}

describe('Client folders', () => {
  it('every client folder is complete and correct, and the template is left out', () => {
    const mistakes: unknown[] = [];
    const loaded = [...loadClients(undefined, { error: (...m: unknown[]) => void mistakes.push(m.join(' ')) }).keys()];
    expect(mistakes).toEqual([]);
    expect(loaded).toEqual(expect.arrayContaining(['sample-cafe', 'sample-salon']));
    expect(loaded.some((id) => id.startsWith('_'))).toBe(false);
  });

  it('a broken client folder is skipped and logged, and the others still load', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'clients-'));
    try {
      cpSync('clients/sample-cafe', path.join(root, 'good'), { recursive: true });
      mkdirSync(path.join(root, 'broken'));
      writeFileSync(path.join(root, 'broken', 'business.json'), '{ "name": ');
      const log = { error: vi.fn() };
      expect([...loadClients(root, log).keys()]).toEqual(['good']);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('broken'), expect.anything());
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it.each([...clients.values()].map((c) => [c.id, c] as const))('%s: complete instructions, readable colour', (_id, client) => {
    const { rules, knowledge } = clientPrompt(client);
    expect(rules).toContain(client.config.name);
    expect(rules).toContain(client.config.nextStep.goal);
    expect(rules).not.toMatch(/\{\{|\}\}/);
    expect(knowledge.length).toBeGreaterThan(400);
    // Nothing about Disenyo's own services or prices reaches a client's bot.
    expect(rules).not.toMatch(/Disenyo|payroll|inventory/i);
    expect(contrast(client.config.color, '#f5efe6')).toBeGreaterThanOrEqual(4.5);
  });
});

describe('A client chat', () => {
  it('uses the client\'s name, and none of Disenyo\'s fixed answers', async () => {
    const { say, agent } = clientChat(real, agentOf(ai()));
    for (const t of ['do you have a brochure?', 'Watch demo', 'Get a quote', 'landing page', 'My business: Retail / Shop']) {
      const body = await say(t);
      expect(body.reply).toBe('Rebond starts at ₱1,500.');
      expect(JSON.stringify(body)).not.toMatch(/disenyo|calendly|heyzine/i);
      expect(body.businessPicker).toBeUndefined();
    }
    expect(agent.respond).toHaveBeenCalledTimes(5);
  });

  it('asks for a name and number once the service and the date are known, and never for a business name', async () => {
    const booking = { service_type: 'Rebond', timeline: 'Saturday 2 PM' };
    const { say, alerts, store } = clientChat(real, agentOf(ai({}, { service_type: 'Rebond' }), ai({}, booking)));
    expect((await say('HM rebond?')).followUp).toBeUndefined();
    const asked = await say('Saturday 2 PM sana');
    expect(asked.followUp!.reply).toMatch(/pangalan mo\?/);
    expect(asked.consentNotice).toMatch(/^Ganda Salon will use your name/);
    expect((await say('Ana Cruz')).reply).toMatch(/mobile number mo/);
    const done = await say('0917 123 4567');
    expect(done.reply).toMatch(/Naipasa ko na/);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.fields).toMatchObject({ name: 'Ana Cruz', phone: '0917 123 4567', ...booking });
    expect((store as MemoryStore).leads.get(SESSION)!.fields.business_name).toBeNull();
  });

  it('"Talk to a person" shows the client\'s own contacts', async () => {
    const { say } = clientChat(real, agentOf(ai()));
    const body = await say('Talk to a person');
    expect(body.links).toEqual([{ label: 'Call or text: 0917 555 0100', url: 'tel:+639175550100' }]);
    expect(body.stage).toBe('handoff');
  });

  it('"delete my data" points to the client\'s email when no alert can be sent', async () => {
    const { say } = clientChat(real, agentOf(ai()), { config: { allowedOrigins: [], ipHashSalt: 's', alertsReachTeam: false } });
    expect((await say('delete my data')).reply).toContain('hello@ganda.example');
  });

  it('a demo says it is a demo, and that nothing was sent', async () => {
    const { say } = clientChat(sample, agentOf(ai({ askingForContact: true })), { config: { allowedOrigins: [], ipHashSalt: 's', alertsReachTeam: false } });
    expect((await say('How much is a rebond?')).consentNotice).toMatch(/demo/i);
    await say('Ana');
    expect((await say('0917 123 4567')).reply).toMatch(/demo.*nothing was sent/i);
    expect((await say('Talk to a person')).reply).toMatch(/demo/i);
  });
});

describe('Keeping clients apart', () => {
  it('the same browser session is a different chat for each client', async () => {
    const shared = new MemoryStore();
    const salon = clientStore(shared, { id: 'salon', name: 'Salon' });
    const cafe = clientStore(shared, { id: 'cafe', name: 'Café' });
    const lead = { sessionId: SESSION, source: 'website' as const, stage: 'qualifying' as const, score: 2, fields: emptyFields(), messages: [], consentAt: null, alertedAt: null, ipHash: null };
    await salon.saveSession({ ...lead, summary: 'Wants a rebond.' });
    expect(await cafe.getSession(SESSION)).toBeNull();
    expect(await shared.getSession(SESSION)).toBeNull();
    expect(await salon.getSession(SESSION)).toMatchObject({ sessionId: SESSION, summary: 'Wants a rebond.' });
    // In HQ the client's name is on the lead, also when there is no summary yet.
    expect([...shared.leads.values()][0]!.summary).toBe('[Salon] Wants a rebond.');
    await cafe.saveSession({ ...lead, summary: null });
    expect([...shared.leads.values()][1]!.summary).toBe('[Café]');
    expect((await cafe.getSession(SESSION))!.summary).toBeNull();
  });

  it('alerts go only to the client\'s own address, never to Disenyo\'s', () => {
    const env = { RESEND_API_KEY: 're_x', INQUIRY_ALERT_EMAIL_TO: 'team@disenyo.example' };
    expect(clientDepsFromEnv(real, env).config.alertsReachTeam).toBe(false);
    const own = { ...env, [clientEnvName('sample-salon', 'ALERT_EMAIL_TO')]: 'owner@ganda.example' };
    const d = clientDepsFromEnv(real, own);
    expect(d.config.alertsReachTeam).toBe(true);
    expect(JSON.stringify(d.notifier)).toContain('owner@ganda.example');
    expect(JSON.stringify(d.notifier)).not.toContain('team@disenyo.example');
    // A demo never emails anyone.
    expect(clientDepsFromEnv(sample, own).config.alertsReachTeam).toBe(false);
  });

  it('names the settings after the client', () => {
    expect(clientEnvName('ganda-salon', 'SHEETS_ID')).toBe('INQUIRY_CLIENT_GANDA_SALON_SHEETS_ID');
  });
});

describe('The chat page for a client', () => {
  function site() {
    const own = agentOf(ai({ reply: 'Disenyo answer.' }));
    const salon = agentOf(ai());
    const entry: ClientEntry = {
      conversation: createConversation(deps(salon, { business: clientBusiness(real) })),
      profile: publicProfile(real),
    };
    const handle = createInquiryHandler(deps(own), (id) => (id === 'ganda-salon' ? entry : null));
    const post = (client?: unknown) =>
      handle(new Request(`${ORIGIN}/api/inquiry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', origin: ORIGIN, 'x-forwarded-for': '1.1.1.1' },
        body: JSON.stringify({ sessionId: SESSION, message: 'magkano?', source: 'website', client }),
      }));
    const get = (query: string) => handle(new Request(`${ORIGIN}/api/inquiry${query}`));
    return { own, salon, post, get };
  }

  it('sends the message to that client\'s bot, and to Disenyo\'s without a client', async () => {
    const { own, salon, post } = site();
    expect((await (await post('ganda-salon')).json()).reply).toBe('Rebond starts at ₱1,500.');
    expect(own.respond).not.toHaveBeenCalled();
    expect((await (await post()).json()).reply).toBe('Disenyo answer.');
    expect(salon.respond).toHaveBeenCalledTimes(1);
  });

  it.each(['nobody', '../secrets', 42, ''])('refuses the unknown client %j instead of answering as Disenyo', async (client) => {
    const { own, salon, post } = site();
    expect((await post(client)).status).toBe(404);
    expect(own.respond).not.toHaveBeenCalled();
    expect(salon.respond).not.toHaveBeenCalled();
  });

  it('gives the page the client\'s name, colour and buttons, and nothing private', async () => {
    const { get } = site();
    const res = await get('?client=ganda-salon');
    expect(res.status).toBe(200);
    const profile = await res.json();
    expect(profile).toMatchObject({ name: 'Ganda Salon', color: sample.config.color, demo: false });
    expect(profile.buttons).toContain('Talk to a person');
    expect(Object.keys(profile).sort()).toEqual(['buttons', 'color', 'demo', 'disclosure', 'email', 'linkHosts', 'name', 'opening', 'tagline']);
    expect((await get('?client=nobody')).status).toBe(404);
    expect((await get('')).status).toBe(405);
  });

  it('may be shown on a client\'s website, while Disenyo\'s own chat may not', () => {
    const { headers } = JSON.parse(readFileSync('../vercel.json', 'utf8')) as {
      headers: { source: string; has?: unknown; missing?: unknown; headers: { key: string; value: string }[] }[];
    };
    const byClient = [{ type: 'query', key: 'client' }];
    const frames = (r: (typeof headers)[number]) => r.headers.find((h) => h.key === 'Content-Security-Policy')!.value.split('frame-ancestors ')[1];
    expect(headers.map((r) => ({ has: r.has, missing: r.missing, frames: frames(r) }))).toEqual([
      { has: undefined, missing: byClient, frames: "'self' https://heyzine.com https://*.heyzine.com" },
      { has: byClient, missing: undefined, frames: "'self' https:" },
    ]);
  });

  it('allows a client\'s own links on the page, and still no others', () => {
    const links = [{ label: 'Book', url: 'https://ganda.example/book' }, { label: 'Bad', url: 'https://evil.example/' }];
    expect(safeLinks(links)).toEqual([]);
    expect(safeLinks(links, ['ganda.example']).map((l) => l.label)).toEqual(['Book']);
  });
});

describe('Messenger for a client\'s Page', () => {
  it('answers with that client\'s bot and Page token, and leaves Disenyo\'s Page as it was', async () => {
    const sent: { token: string | null; text?: string }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response('{}');
      const text = JSON.parse(String(init.body)).message?.text as string | undefined;
      if (text) sent.push({ token: new URL(String(url)).searchParams.get('access_token'), text });
      return new Response('{}');
    });
    const work: Promise<unknown>[] = [];
    const business = clientBusiness(real);
    const handle = createMessengerHandler({
      conversation: createConversation(deps(agentOf(ai({ reply: 'Disenyo answer.' })))),
      pages: new Map([['PAGE_SALON', { conversation: createConversation(deps(agentOf(ai()), { business })), business, pageAccessToken: 'SALON_TOKEN' }]]),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defer: (w) => void work.push(w),
      log: { error: vi.fn(), warn: vi.fn() },
      config: { pageAccessToken: 'DISENYO_TOKEN', appSecret: 's', verifyToken: 'v', salt: 'salt' },
    });
    for (const id of ['PAGE_SALON', 'PAGE_DISENYO']) {
      const raw = JSON.stringify({ object: 'page', entry: [{ id, messaging: [{ sender: { id: '1' }, message: { mid: id, text: 'magkano po?' } }] }] });
      const signature = `sha256=${createHmac('sha256', 's').update(raw).digest('hex')}`;
      await handle(new Request('https://x/api/messenger', { method: 'POST', body: raw, headers: { 'x-hub-signature-256': signature } }));
      await Promise.all(work.splice(0));
    }
    expect(sent).toEqual([
      { token: 'SALON_TOKEN', text: 'Hi hi! Ako ang AI assistant ng Ganda 😊' },
      { token: 'SALON_TOKEN', text: 'Rebond starts at ₱1,500.' },
      { token: 'DISENYO_TOKEN', text: 'Hi hi! Ako ang AI assistant ng Disenyo 😊' },
      { token: 'DISENYO_TOKEN', text: 'Disenyo answer.' },
    ]);
  });
});

/** WCAG contrast ratio of two hex colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AI_INTRO_EN,
  AI_INTRO_TL,
  aiIntroFor,
  BOT_ON_REPLY,
  createConversation,
  MESSENGER_HANDOFF_MS,
  MESSENGER_HANDOFF_REPLY,
  MESSENGER_KEEP_MESSAGES,
  MESSENGER_LIMIT_WINDOW_MS,
  SESSION_MESSAGE_LIMIT,
} from '../server/handler.js';
import {
  createMessengerHandler,
  isSignatureValid,
  LIMIT_REPLY,
  NAME_MAX,
  ONLY_TEXT_REPLY,
  sessionIdForSender,
  shortTitle,
  toMessengerMessages,
  UNAVAILABLE_REPLY,
} from '../server/messenger.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import { emptyFields, type Agent, type AgentResult, type Alert, type Notifier } from '../server/types.js';
import { parseInquiryRequest } from '../server/validate.js';

const SECRET = 'app-secret';
const PSID = '24000000000000001';

function aiResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    reply: 'Our websites start at ₱10,000.',
    quickReplies: ['Business website'],
    fields: emptyFields(),
    score: 2,
    summary: 'Asked about websites.',
    stage: 'qualifying',
    requestedHuman: false,
    requestedCall: false,
    wantsDemo: false,
    handoffReason: null,
    askingForContact: false,
    ...overrides,
  };
}

function setup(opts: { agent?: Agent; now?: () => Date; profile?: { status?: number; body?: unknown } } = {}) {
  const store = new MemoryStore();
  const alerts: Alert[] = [];
  const notifier: Notifier = { send: vi.fn(async (a: Alert) => void alerts.push(a)) };
  const agent: Agent = opts.agent ?? { respond: vi.fn(async () => aiResult()) };
  const conversation = createConversation({
    store,
    agent,
    notifier,
    now: opts.now,
    log: { error: vi.fn(), warn: vi.fn() },
    config: { allowedOrigins: [], ipHashSalt: 'salt' },
  });
  const sent: { recipient: string; body: Record<string, unknown> }[] = [];
  const urls: string[] = [];
  /** Profile (name) lookups, kept apart from the Send API calls. */
  const profiles: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') {
      profiles.push(String(url));
      return new Response(JSON.stringify(opts.profile?.body ?? {}), { status: opts.profile?.status ?? 200 });
    }
    urls.push(String(url));
    const body = JSON.parse(String(init?.body));
    sent.push({ recipient: body.recipient.id, body });
    return new Response('{}', { status: 200 });
  });
  const pending: Promise<unknown>[] = [];
  const handle = createMessengerHandler({
    conversation,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    defer: (work) => void pending.push(work),
    log: { error: vi.fn(), warn: vi.fn() },
    config: { pageAccessToken: 'PAGE_TOKEN', appSecret: SECRET, verifyToken: 'verify-me', salt: 'salt' },
  });
  const settle = () => Promise.all(pending.splice(0));
  /** Only the real messages, not the typing indicators. */
  const messages = () => sent.filter((s) => s.body.message).map((s) => s.body.message as Record<string, unknown>);
  return { store, alerts, agent, handle, sent, urls, profiles, messages, settle };
}

function webhook(events: unknown[], { secret = SECRET, sign = true } = {}) {
  const raw = JSON.stringify({ object: 'page', entry: [{ id: 'PAGE', time: 1, messaging: events }] });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (sign) headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  return new Request('https://disenyodigitals.com/api/messenger', { method: 'POST', headers, body: raw });
}

const text = (t: string, mid = `m-${Math.random()}`) => ({ sender: { id: PSID }, recipient: { id: 'PAGE' }, timestamp: 1, message: { mid, text: t } });

describe('Messenger webhook: verification and security', () => {
  it('answers Meta\'s verification with the challenge, only for the right verify token', async () => {
    const { handle } = setup();
    const ok = await handle(new Request('https://x/api/messenger?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345'));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('12345');
    const bad = await handle(new Request('https://x/api/messenger?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1'));
    expect(bad.status).toBe(403);
  });

  it('refuses messages without a valid Meta signature, and answers nothing', async () => {
    const { handle, sent, settle } = setup();
    expect((await handle(webhook([text('hi')], { sign: false }))).status).toBe(403);
    expect((await handle(webhook([text('hi')], { secret: 'someone-else' }))).status).toBe(403);
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('checks the signature against the raw body', () => {
    const raw = '{"a":"äöå"}';
    const sig = `sha256=${createHmac('sha256', 's').update(raw).digest('hex')}`;
    expect(isSignatureValid(raw, sig, 's')).toBe(true);
    expect(isSignatureValid(raw + ' ', sig, 's')).toBe(false);
    expect(isSignatureValid(raw, sig, '')).toBe(false);
  });
});

describe('Messenger webhook: replies', () => {
  it('acknowledges at once and replies in the background with the Page token', async () => {
    const { handle, messages, urls, settle } = setup();
    const res = await handle(webhook([text('Magkano website?')]));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('EVENT_RECEIVED');
    await settle();
    expect(messages()[0]).toEqual({ text: AI_INTRO_TL });
    expect(messages()[1]).toMatchObject({ text: 'Our websites start at ₱10,000.' });
    expect(urls[0]).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/me\/messages\?access_token=PAGE_TOKEN$/);
  });

  it('shows a typing indicator first, and replies with messaging_type RESPONSE', async () => {
    const { handle, sent, settle } = setup();
    await handle(webhook([text('hello')]));
    await settle();
    expect(sent[0]!.body).toEqual({ recipient: { id: PSID }, sender_action: 'typing_on' });
    expect(sent[1]!.body).toMatchObject({ recipient: { id: PSID }, messaging_type: 'RESPONSE' });
  });

  it('turns demo links into buttons and the chips into quick replies (20-character titles)', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('Specific business demo')]));
    await settle();
    const m = messages();
    // 6 links: two button templates of 3.
    const templates = m.filter((x) => x.attachment);
    expect(templates).toHaveLength(2);
    const buttons = templates.flatMap((t) => (t.attachment as { payload: { buttons: { title: string; url: string; type: string }[] } }).payload.buttons);
    expect(buttons.map((b) => b.title)).toContain('Staycation demo');
    expect(buttons.every((b) => b.title.length <= 20 && b.type === 'web_url')).toBe(true);
    const quick = m.at(-1)!.quick_replies as { title: string; payload: string }[];
    expect(quick.find((q) => q.payload === 'Browse service brochure')?.title).toBe('Service brochure');
  });

  it('sends the follow-up booking bubble after a demo', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('Watch demo')]));
    await settle();
    const bodies = JSON.stringify(messages());
    expect(bodies).toContain('drive.google.com');
    expect(bodies).toContain('calendly.com/disenyodigitalsdemo');
  });

  it('treats a tapped quick reply as the message (its payload)', async () => {
    const { handle, agent, messages, settle } = setup();
    await handle(webhook([{ sender: { id: PSID }, message: { mid: 'q1', text: 'Service brochure', quick_reply: { payload: 'Browse service brochure' } } }]));
    await settle();
    expect(agent.respond).not.toHaveBeenCalled();
    expect(JSON.stringify(messages())).toContain('heyzine.com');
  });

  it('ignores echoes of its own messages, read receipts, and repeated deliveries', async () => {
    const { handle, sent, settle } = setup();
    await handle(webhook([{ sender: { id: PSID }, message: { mid: 'e1', text: 'x', is_echo: true } }, { sender: { id: PSID }, read: { watermark: 1 } }]));
    await settle();
    expect(sent).toHaveLength(0);
    await handle(webhook([text('hello', 'same-mid')]));
    await handle(webhook([text('hello', 'same-mid')]));
    await settle();
    // Answered once: the AI intro of a new chat, then the reply.
    expect(sent.filter((s) => s.body.message)).toHaveLength(2);
  });

  it('ignores system notices with no text and no attachment (e.g. the AI-agent hand-over line)', async () => {
    const { handle, sent, settle } = setup();
    await handle(webhook([{ sender: { id: PSID }, message: { mid: 'sys1' } }, { sender: { id: PSID }, message: { mid: 'sys2', text: '  ' } }]));
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('answers a normal text right after a system notice', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([{ sender: { id: PSID }, message: { mid: 'sys3' } }, text('hello inquiry po sana')]));
    await settle();
    expect(messages()).toHaveLength(2);
    expect(messages()[0]).toEqual({ text: AI_INTRO_TL });
    expect(messages()[1]).not.toEqual({ text: ONLY_TEXT_REPLY });
  });

  it('asks for text when someone sends only a photo or sticker', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([{ sender: { id: PSID }, message: { mid: 'a1', attachments: [{ type: 'image' }] } }]));
    await settle();
    expect(messages()).toEqual([{ text: ONLY_TEXT_REPLY }]);
  });

  it('saves Messenger chats as leads with source "messenger", one session per person', async () => {
    const { handle, store, settle } = setup();
    // One reply finishes before the next message, as in a real chat.
    await handle(webhook([text('Magkano website?')]));
    await settle();
    await handle(webhook([text('May payroll ba kayo?')]));
    await settle();
    const lead = store.leads.get(sessionIdForSender(PSID, 'salt'))!;
    expect(lead.source).toBe('messenger');
    expect(lead.messages.filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('says a team member will follow up when the AI is unavailable', async () => {
    const { handle, messages, settle } = setup({ agent: { respond: vi.fn(async () => Promise.reject(new Error('down'))) } });
    await handle(webhook([text('Magkano website?')]));
    await settle();
    expect(messages()).toEqual([{ text: UNAVAILABLE_REPLY }]);
  });
});

describe('Messenger: the customer\'s Facebook name', () => {
  const lead = (store: MemoryStore) => store.leads.get(sessionIdForSender(PSID, 'salt'))!;

  it('looks up the name once when a chat starts and saves it on the lead', async () => {
    const { handle, store, profiles, settle } = setup({ profile: { body: { first_name: 'Maria', last_name: 'Santos', id: PSID } } });
    await handle(webhook([text('How much is a website?')]));
    await settle();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatch(new RegExp(`^https://graph\\.facebook\\.com/v\\d+\\.\\d+/${PSID}\\?fields=first_name%2Clast_name&access_token=PAGE_TOKEN$`));
    expect(lead(store).fields.name).toBe('Maria Santos');

    await handle(webhook([text('And a payroll system?')]));
    await settle();
    expect(profiles).toHaveLength(1);
    expect(lead(store).fields.name).toBe('Maria Santos');
  });

  it('shows the name in the team alert when the customer asks for a person', async () => {
    const { handle, alerts, settle } = setup({ profile: { body: { first_name: 'Maria', last_name: 'Santos' } } });
    await handle(webhook([text('Talk to a person')]));
    await settle();
    expect(alerts[0]!.fields.name).toBe('Maria Santos');
  });

  it('still answers when Facebook won\'t share the name', async () => {
    const { handle, messages, store, settle } = setup({ profile: { status: 400, body: { error: { message: 'no permission' } } } });
    await handle(webhook([text('How much is a website?')]));
    await settle();
    expect(messages().at(-1)).toMatchObject({ text: 'Our websites start at ₱10,000.' });
    expect(lead(store).fields.name).toBeNull();
  });

  it('keeps a name the customer types over the Facebook name', async () => {
    const agent: Agent = { respond: vi.fn(async () => aiResult({ fields: { ...emptyFields(), name: 'Ria' } })) };
    const { handle, store, settle } = setup({ agent, profile: { body: { first_name: 'Maria', last_name: 'Santos' } } });
    await handle(webhook([text("Hi, I'm Ria")]));
    await settle();
    expect(lead(store).fields.name).toBe('Ria');
  });

  it('uses only the first name when Facebook gives no last name, and trims long names', async () => {
    const { handle, store, settle } = setup({ profile: { body: { first_name: `  ${'A'.repeat(120)}  ` } } });
    await handle(webhook([text('hello')]));
    await settle();
    expect(lead(store).fields.name).toBe('A'.repeat(NAME_MAX));
  });
});

describe('Messenger: says it is an AI in a new chat', () => {
  it('starts the first reply with the English AI intro for an English message', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('How much is a website?')]));
    await settle();
    expect(messages()[0]).toEqual({ text: AI_INTRO_EN });
    expect(messages()[1]).toMatchObject({ text: 'Our websites start at ₱10,000.' });
  });

  it('uses the Taglish intro when the first message has Tagalog in it', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('Magkano po ang website?')]));
    await settle();
    expect(messages()[0]).toEqual({ text: AI_INTRO_TL });
  });

  it('only introduces itself once per chat', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('How much is a website?')]));
    await settle();
    const before = messages().length;
    await handle(webhook([text('And a payroll system?')]));
    await settle();
    expect(messages().slice(before).map((m) => m.text)).not.toContain(AI_INTRO_EN);
  });

  it('introduces itself before the hand-over when the first message asks for a person', async () => {
    const { handle, messages, settle } = setup();
    await handle(webhook([text('Talk to a person')]));
    await settle();
    expect(messages()[0]).toEqual({ text: AI_INTRO_EN });
    expect((messages()[1]!.attachment as { payload: { text: string } }).payload.text).toBe(MESSENGER_HANDOFF_REPLY);
  });

  it('adds no intro on the website, which has its own opening message', async () => {
    const conversation = createConversation({
      store: new MemoryStore(),
      agent: { respond: vi.fn(async () => aiResult()) },
      notifier: { send: vi.fn(async () => undefined) },
      log: { error: vi.fn(), warn: vi.fn() },
      config: { allowedOrigins: [], ipHashSalt: 'salt' },
    });
    const result = await conversation.reply({ sessionId: sessionIdForSender('web', 'salt'), message: 'hi', source: 'website', rateKey: '1.2.3.4' });
    expect(result.status === 200 && 'body' in result && result.body.intro).toBeFalsy();
  });

  it.each([
    ['Magkano website?', true],
    ['May payroll ba kayo?', true],
    ['ano po email niyo?', true],
    ['How much is an inventory system?', false],
    ['Can you give me a discount?', false],
    ['Talk to a person', false],
  ])('detects Tagalog in "%s": %s', (message, tagalog) => {
    expect(aiIntroFor(message)).toBe(tagalog ? AI_INTRO_TL : AI_INTRO_EN);
  });
});

describe('Messenger: talking to a person', () => {
  it('hands over to the team in Messenger, alerts them, and offers a call button', async () => {
    const { handle, messages, alerts, settle } = setup();
    await handle(webhook([text('Talk to a person')]));
    await settle();
    const m = messages();
    expect(m[0]).toEqual({ text: AI_INTRO_EN });
    const template = m[1]!.attachment as { payload: { text: string; buttons: { type: string; payload: string }[] } };
    expect(template.payload.text).toBe(MESSENGER_HANDOFF_REPLY);
    expect(template.payload.buttons).toEqual([{ type: 'phone_number', title: 'Call 0906 571 3298', payload: '+639065713298' }]);
    // No phone number needed: the team can reply in the Page inbox.
    expect(alerts).toEqual([expect.objectContaining({ kind: 'lead', source: 'messenger', stage: 'handoff' })]);
  });

  it('stays quiet for 24 hours after the hand-over, but still saves the messages', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, store, settle } = setup({ now: () => clock });
    await handle(webhook([text('Talk to a person')]));
    await settle();
    const before = messages().length;

    clock = new Date(clock.getTime() + 60_000);
    await handle(webhook([text('Hello? Is anyone there?')]));
    await settle();
    expect(messages()).toHaveLength(before);
    expect(store.leads.get(sessionIdForSender(PSID, 'salt'))!.messages.at(-1)!.content).toBe('Hello? Is anyone there?');

    clock = new Date(clock.getTime() + MESSENGER_HANDOFF_MS);
    await handle(webhook([text('Magkano website?')]));
    await settle();
    expect(messages().length).toBeGreaterThan(before);
  });

  it('"bot on" ends the hand-over at once, and the bot answers again', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, agent, store, settle } = setup({ now: () => clock });
    await handle(webhook([text('Talk to a person')]));
    await settle();

    clock = new Date(clock.getTime() + 60_000);
    await handle(webhook([text('Bot on!')]));
    await settle();
    expect(messages().at(-1)).toMatchObject({ text: BOT_ON_REPLY });
    expect(agent.respond).not.toHaveBeenCalled();
    expect(store.leads.get(sessionIdForSender(PSID, 'salt'))!.messages.at(-1)).toMatchObject({ content: BOT_ON_REPLY, resume: true });

    clock = new Date(clock.getTime() + 60_000);
    await handle(webhook([text('Magkano website?')]));
    await settle();
    expect(messages().at(-1)).toMatchObject({ text: 'Our websites start at ₱10,000.' });
  });

  it('a new "Talk to a person" after "bot on" hands over again', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, settle } = setup({ now: () => clock });
    for (const t of ['Talk to a person', 'bot on', 'Talk to a person']) {
      clock = new Date(clock.getTime() + 60_000);
      await handle(webhook([text(t)]));
      await settle();
    }
    const before = messages().length;
    await handle(webhook([text('Hello?')]));
    await settle();
    expect(messages()).toHaveLength(before);
  });

  it('"bot on" without a hand-over just says the bot is on, with no AI call', async () => {
    const { handle, messages, agent, settle } = setup();
    await handle(webhook([text('  BOT ON  ')]));
    await settle();
    expect(messages()).toEqual([{ text: AI_INTRO_EN }, expect.objectContaining({ text: BOT_ON_REPLY })]);
    expect(agent.respond).not.toHaveBeenCalled();
  });

  it('only the exact words "bot on" switch it on', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, settle } = setup({ now: () => clock });
    await handle(webhook([text('Talk to a person')]));
    await settle();
    const before = messages().length;
    clock = new Date(clock.getTime() + 60_000);
    await handle(webhook([text('is the bot on?')]));
    await settle();
    expect(messages()).toHaveLength(before);
  });

  it('hands over to the team when the chat reaches the message limit', async () => {
    const { handle, messages, settle } = setup();
    for (let i = 0; i < 21; i++) {
      await handle(webhook([text(`question ${i}`)]));
      await settle();
    }
    expect(messages().at(-1)).toEqual({ text: LIMIT_REPLY });
  });
});

describe('Messenger: limits for a chat that lasts forever', () => {
  it('counts only the last 24 hours toward the message limit, so the bot answers again the next day', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, settle } = setup({ now: () => clock });
    for (let i = 0; i < SESSION_MESSAGE_LIMIT; i++) {
      clock = new Date(clock.getTime() + 1000);
      await handle(webhook([text(`question ${i}`)]));
      await settle();
    }
    await handle(webhook([text('one more')]));
    await settle();
    expect(messages().at(-1)).toEqual({ text: LIMIT_REPLY });

    clock = new Date(clock.getTime() + MESSENGER_LIMIT_WINDOW_MS);
    await handle(webhook([text('Magkano website?')]));
    await settle();
    expect(messages().at(-1)).toMatchObject({ text: 'Our websites start at ₱10,000.' });
  });

  it('keeps only the most recent messages, so the chat can always be saved', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, store, settle } = setup({ now: () => clock });
    await handle(webhook([text('Talk to a person')]));
    for (let i = 0; i < MESSENGER_KEEP_MESSAGES + 10; i++) {
      clock = new Date(clock.getTime() + 1000);
      await handle(webhook([text(`waiting ${i}`)]));
    }
    await settle();
    const saved = store.leads.get(sessionIdForSender(PSID, 'salt'))!.messages;
    expect(saved).toHaveLength(MESSENGER_KEEP_MESSAGES);
    expect(saved.at(-1)!.content).toBe(`waiting ${MESSENGER_KEEP_MESSAGES + 9}`);
  });

  it('keeps the hand-over marker when trimming, so the bot stays quiet', async () => {
    let clock = new Date('2026-12-01T00:00:00Z');
    const { handle, messages, store, settle } = setup({ now: () => clock });
    await handle(webhook([text('Talk to a person')]));
    await settle();
    const before = messages().length;
    for (let i = 0; i < MESSENGER_KEEP_MESSAGES + 10; i++) {
      clock = new Date(clock.getTime() + 1000);
      await handle(webhook([text(`waiting ${i}`)]));
    }
    await settle();
    expect(messages()).toHaveLength(before);
    expect(store.leads.get(sessionIdForSender(PSID, 'salt'))!.messages.some((m) => m.handoff)).toBe(true);
  });
});

describe('Messenger helpers', () => {
  it('turns a sender id into a stable session id that passes the web checks', () => {
    const id = sessionIdForSender(PSID, 'salt');
    expect(sessionIdForSender(PSID, 'salt')).toBe(id);
    expect(sessionIdForSender('other', 'salt')).not.toBe(id);
    expect(parseInquiryRequest({ sessionId: id, message: 'hi' }).ok).toBe(true);
  });

  it('keeps button and quick-reply titles within 20 characters', () => {
    expect(shortTitle('Book a free 30-minute call')).toBe('Book a free call');
    expect(shortTitle('A very long label that will not fit')).toHaveLength(20);
  });

  it('turns the business-type dropdown into quick replies, including Others', () => {
    const out = toMessengerMessages({
      reply: 'Our inventory system starts at ₱30,000.',
      quickReplies: ['Watch demo'],
      stage: 'qualifying',
      businessPicker: { prompt: 'What type of business is this for?', options: ['Retail / Shop', 'Café / Restaurant'] },
    });
    expect(out.at(-1)).toMatchObject({ text: 'What type of business is this for?' });
    const quick = out.at(-1)!.quick_replies as { payload: string }[];
    expect(quick.map((q) => q.payload)).toEqual(['My business: Retail / Shop', 'My business: Café / Restaurant', 'My business: Others']);
  });
});

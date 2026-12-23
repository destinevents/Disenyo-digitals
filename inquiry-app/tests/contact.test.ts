import { describe, expect, it, vi } from 'vitest';
import { answer, NO_THANKS, SKIP, start, type ContactState } from '../server/contact.js';
import { CONSENT_NOTICE, createConversation, MESSENGER_HANDOFF_REPLY, type Channel } from '../server/handler.js';
import { speaksTagalog } from '../server/language.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import { emptyFields, type Agent, type AgentResult, type Alert, type LeadFields } from '../server/types.js';

const SESSION = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
const INVENTORY = { service_type: 'Inventory Management' };

function ai(overrides: Partial<AgentResult> = {}, fields: Partial<LeadFields> = INVENTORY): AgentResult {
  return {
    reply: 'Our inventory system starts at ₱30,000.',
    quickReplies: [],
    fields: { ...emptyFields(), ...fields },
    score: 2,
    summary: 'Asked about inventory.',
    stage: 'qualifying',
    requestedHuman: false,
    requestedCall: false,
    wantsDemo: false,
    handoffReason: null,
    askingForContact: false,
    ...overrides,
  };
}

function setup(opts: { replies?: (AgentResult | Error)[]; channel?: Channel; fbName?: string; alertsReachTeam?: boolean } = {}) {
  const store = new MemoryStore();
  const alerts: Alert[] = [];
  const queue = [...(opts.replies ?? [ai()])];
  const agent: Agent = {
    respond: vi.fn(async () => {
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      return next;
    }),
  };
  const conversation = createConversation({
    store,
    agent,
    notifier: { send: vi.fn(async (a: Alert) => void alerts.push(a)) },
    log: { error: vi.fn(), warn: vi.fn() },
    config: { allowedOrigins: [], ipHashSalt: 'salt', alertsReachTeam: opts.alertsReachTeam },
  });
  const channel = opts.channel ?? 'web';
  /** Sends one message and returns the reply body (or null while the bot is quiet). */
  async function say(message: string) {
    const r = await conversation.reply({
      sessionId: SESSION,
      message,
      source: channel === 'messenger' ? 'messenger' : 'website',
      rateKey: 'someone',
      channel,
      lookupName: opts.fbName ? async () => opts.fbName! : undefined,
    });
    if ('paused' in r) return null;
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    return r.body;
  }
  return { say, store, alerts, agent, lead: () => store.leads.get(SESSION)! };
}

/** A customer who asked about a service and picked their business: the bot has just asked for a name. */
async function askedForName(opts: Parameters<typeof setup>[0] = {}, first = 'How much is an inventory system?') {
  const s = setup(opts);
  await s.say(first);
  const body = (await s.say('My business: Café / Restaurant'))!;
  return { ...s, body };
}

describe('Contact details: when the bot asks', () => {
  it('answers the first service question without asking for anything', async () => {
    const { say } = setup();
    const body = (await say('How much is an inventory system?'))!;
    expect(body.reply).toBe('Our inventory system starts at ₱30,000.');
    expect(body.followUp).toBeUndefined();
    expect(body.consentNotice).toBeUndefined();
  });

  it('asks after they pick their business, with the demo, the booking button and the privacy line', async () => {
    const { body } = await askedForName();
    expect(body.links![0]!.label).toBe('Café system demo');
    expect(body.followUp!.reply).toMatch(/what's your name\?/i);
    expect(body.followUp!.links[0]!.url).toContain('calendly.com');
    expect(body.consentNotice).toBe(CONSENT_NOTICE);
    expect(body.quickReplies).toEqual([NO_THANKS]);
  });

  it('asks on their next question when they skip the business dropdown', async () => {
    const { say } = setup();
    await say('How much is an inventory system?');
    const body = (await say('Does it work for two branches'))!;
    expect(body.reply).toBe('Our inventory system starts at ₱30,000.');
    expect(body.followUp!.reply).toMatch(/what's your name\?/i);
    expect(body.businessPicker).toBeUndefined();
  });

  it('waits when the AI is already asking something, so answers do not get mixed up', async () => {
    const { say } = setup({ replies: [ai(), ai({ reply: 'Yes, it does. When would you like to start? 😊' })] });
    await say('How much is an inventory system?');
    expect((await say('Does it work for two branches'))!.followUp).toBeUndefined();
  });

  it('tells the AI when the contact question comes next, so it does not ask one itself', async () => {
    const { say, agent } = setup();
    await say('How much is an inventory system?');
    await say('Does it work for two branches');
    await say(NO_THANKS);
    await say('Does it have reports');
    const told = vi.mocked(agent.respond).mock.calls.map(([input]) => input.contactNext ?? false);
    expect(told).toEqual([false, true, false]); // first question, second question, after they said no
  });

  it.each(['No thanks', 'no', 'Hindi na po', 'maybe later'])('does not ask right after "%s"', async (no) => {
    const { say, agent } = setup();
    await say('How much is an inventory system?');
    expect((await say(no))!.followUp).toBeUndefined();
    expect(vi.mocked(agent.respond).mock.calls[1]![0].contactNext ?? false).toBe(false);
    // They come back with another question: now it is fine to ask.
    expect((await say('Does it have reports'))!.followUp!.reply).toMatch(/name\?|pangalan mo\?/i);
  });

  it('does not ask someone who is only browsing, asks for a person, or has a complaint', async () => {
    const browsing = setup({ replies: [ai({ stage: 'browsing' }, {})] });
    await browsing.say('hi');
    expect((await browsing.say('just looking'))!.followUp).toBeUndefined();

    for (const overrides of [{ requestedHuman: true }, { handoffReason: 'complaint' }]) {
      const s = setup({ replies: [ai(), ai(overrides)] });
      await s.say('How much is an inventory system?');
      expect((await s.say('This is taking too long'))!.followUp).toBeUndefined();
    }
  });

  it('does not ask when they already gave a phone or email', async () => {
    const { say } = setup({ replies: [ai({}, { ...INVENTORY, phone: '0917 123 4567' })] });
    await say('Inventory system please, 0917 123 4567');
    expect((await say('My business: Café / Restaurant'))!.followUp!.reply).not.toMatch(/name/i);
  });

  it('asks only once per chat', async () => {
    const { say } = await askedForName();
    await say(NO_THANKS);
    const body = (await say('Does it have reports'))!;
    expect(body.followUp).toBeUndefined();
  });
});

describe('Contact details: the answers', () => {
  it('collects name, business, phone and email, saves them, and emails the team once', async () => {
    const { say, lead, alerts, agent } = await askedForName();
    expect((await say('Ana Cruz'))!.reply).toMatch(/Ana.*business name/is);
    expect((await say('Bloom Café'))!.reply).toMatch(/mobile number/i);
    expect((await say('0917 123 4567'))!.reply).toMatch(/email/i);
    expect(alerts).toHaveLength(0);
    const done = (await say('ana@bloom.ph'))!;

    expect(done.reply).toMatch(/Thank you, Ana!/);
    expect(done.reply).toMatch(/passed your details to our team/);
    expect(lead().fields).toMatchObject({ name: 'Ana Cruz', business_name: 'Bloom Café', phone: '0917 123 4567', email: 'ana@bloom.ph' });
    expect(lead().consentAt).not.toBeNull();
    expect(lead().alertedAt).not.toBeNull();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'lead', fields: { name: 'Ana Cruz', email: 'ana@bloom.ph' } });
    // Only the first question used the AI.
    expect(agent.respond).toHaveBeenCalledTimes(1);
  });

  it('saves each answer straight away, in case they leave halfway', async () => {
    const { say, lead } = await askedForName();
    await say('Ana Cruz');
    await say(SKIP);
    await say('0917 123 4567');
    expect(lead().fields).toMatchObject({ name: 'Ana Cruz', business_name: null, phone: '0917 123 4567' });
  });

  it('reads everything typed in one message', async () => {
    const { say, lead, alerts } = await askedForName();
    const body = (await say('Name: Ana Cruz\nBusiness: Bloom Café\nPhone: 0917 123 4567\nEmail: ana@bloom.ph'))!;
    expect(body.reply).toMatch(/Thank you, Ana!/);
    expect(lead().fields).toMatchObject({ name: 'Ana Cruz', business_name: 'Bloom Café', phone: '0917 123 4567', email: 'ana@bloom.ph' });
    expect(alerts).toHaveLength(1);
  });

  it('skips the name in Messenger when Facebook already gave it', async () => {
    const { body } = await askedForName({ channel: 'messenger', fbName: 'Maria Santos' });
    expect(body.followUp!.reply).toMatch(/Maria/);
    expect(body.followUp!.reply).toMatch(/business name/i);
    expect(body.followUp!.reply).not.toMatch(/your name\?/i);
  });

  it('asks again once for a number or email that does not look right, then moves on', async () => {
    const { say, lead } = await askedForName();
    await say('Ana');
    await say(SKIP);
    const retry = (await say('0917'))!.reply;
    expect(retry).toMatch(/again/i);
    expect(retry.match(/\?/g)).toHaveLength(1); // one question, not the same one twice
    expect((await say('0917'))!.reply).toMatch(/email/i);
    expect((await say('ana@bloom'))!.reply).toMatch(/again/i);
    await say('ana@bloom.ph');
    expect(lead().fields).toMatchObject({ phone: null, email: 'ana@bloom.ph' });
  });

  it('never says the team was told when no alert can reach them', async () => {
    const { say } = await askedForName({ alertsReachTeam: false });
    const body = (await say('Ana, Bloom Café, 0917 123 4567, ana@bloom.ph'))!;
    expect(body.reply).not.toMatch(/passed your details/);
    expect(body.reply).toContain('info@destinevents.biz');
  });
});

describe('Contact details: leaving', () => {
  it('"No thanks" ends it kindly, with no email to the team', async () => {
    const { say, alerts } = await askedForName();
    const body = (await say(NO_THANKS))!;
    expect(body.reply).toMatch(/no problem/i);
    expect(alerts).toHaveLength(0);
  });

  it('skipping both the phone and the email sends no alert', async () => {
    const { say, alerts } = await askedForName();
    for (const t of ['Ana', SKIP, SKIP]) await say(t);
    expect((await say(SKIP))!.reply).toMatch(/no problem/i);
    expect(alerts).toHaveLength(0);
  });

  it('a question instead of an answer gets answered, not saved as a name', async () => {
    const { say, lead, agent } = await askedForName();
    const body = (await say('how long does it take?'))!;
    expect(agent.respond).toHaveBeenCalledTimes(2);
    expect(body.reply).toBe('Our inventory system starts at ₱30,000.');
    expect(lead().fields.name).toBeNull();
  });

  it('buttons still work in the middle', async () => {
    const { say } = await askedForName();
    expect((await say('Watch demo'))!.links![0]!.label).toBe('All Services demo');
  });

  it.each([
    ['a question for the AI', 'how long does it take?'],
    ['a button', 'Watch demo'],
    ['the questionnaire', 'Get a quote'],
  ])('still emails the team when they gave a number and then moved on to %s', async (_label, next) => {
    const { say, alerts, lead } = await askedForName();
    for (const t of ['Ana', SKIP, '0917 123 4567']) await say(t);
    expect(alerts).toHaveLength(0);
    await say(next);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.fields.phone).toBe('0917 123 4567');
    expect(lead().alertedAt).not.toBeNull();
  });

  it('still emails the team when the AI is down at that moment', async () => {
    const { say, alerts } = await askedForName({ replies: [ai(), new Error('down')] });
    for (const t of ['Ana', SKIP, '0917 123 4567']) await say(t);
    await expect(say('how long does it take?')).rejects.toThrow('503');
    expect(alerts).toHaveLength(1);
  });

  it('in Messenger, asking for a person later still alerts the team, because the bot goes quiet', async () => {
    const { say, alerts } = await askedForName({ channel: 'messenger', fbName: 'Maria Santos' });
    for (const t of [SKIP, '0917 123 4567', 'maria@bloom.ph']) await say(t);
    expect(alerts).toHaveLength(1);
    expect((await say('Talk to a person'))!.reply).toBe(MESSENGER_HANDOFF_REPLY);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ kind: 'lead', stage: 'handoff', fields: { email: 'maria@bloom.ph' } });
    expect(await say('hello?')).toBeNull();
  });
});

describe('Contact details: language', () => {
  it('asks in Taglish when they write in Tagalog, even though the last tap was a button', async () => {
    const { body, say } = await askedForName({}, 'Magkano po ang inventory system?');
    expect(body.followUp!.reply).toMatch(/pangalan mo/);
    expect((await say('Ana Cruz'))!.reply).toMatch(/pangalan ng business mo/);
    expect((await say(SKIP))!.reply).toMatch(/mobile number mo/);
    expect((await say('0917 123 4567'))!.reply).toMatch(/email address mo/);
    expect((await say('ana@bloom.ph'))!.reply).toMatch(/Naipasa ko na/);
  });

  it('asks in pure English when they write in English', async () => {
    const { body, say } = await askedForName();
    const replies = [body.followUp!.reply];
    for (const t of ['Ana', SKIP, '0917 123 4567', 'ana@bloom.ph']) replies.push((await say(t))!.reply);
    for (const r of replies) expect(r).not.toMatch(/\b(po|mo|ang|ng|lang|namin|sige)\b/i);
  });

  it.each([
    [['Magkano website?'], true],
    [['Magkano website?', 'Watch demo'], true],
    [['Magkano website?', 'My business: Retail / Shop'], true],
    [['Magkano website?', '0917 123 4567'], true],
    [['Magkano website?', 'How long does it take'], false],
    [['How much is a website?'], false],
    [[], false],
  ])('reads the language of %j as Tagalog: %s', (texts, tagalog) => {
    expect(speaksTagalog(texts)).toBe(tagalog);
  });
});

describe('Contact details: reading a name', () => {
  const NAME_STEP: ContactState = { field: 'name' };
  it.each([
    ["I'm Ana Cruz", 'Ana Cruz', undefined],
    ['my name is Ana', 'Ana', undefined],
    ['Ako po si Ana Cruz', 'Ana Cruz', undefined],
    ['Ana po', 'Ana', undefined],
    ['May Santos', 'May Santos', undefined],
    ['Ana Cruz, Bloom Café', 'Ana Cruz', 'Bloom Café'],
    ['Ana from Bloom Café', 'Ana', 'Bloom Café'],
  ])('"%s"', (text, name, business) => {
    const step = answer(NAME_STEP, text, emptyFields(), false);
    expect(step.given.name).toBe(name);
    expect(step.given.business_name).toBe(business);
  });

  it.each(['how much is it', 'May payroll ba kayo', 'I need it before our opening next month in Baguio'])('"%s" is not a name', (text) => {
    expect(answer(NAME_STEP, text, emptyFields(), false).kind).toBe('leave');
  });

  it('"yes" to the first question asks for the name again', () => {
    const step = answer(NAME_STEP, 'yes', emptyFields(), false);
    expect(step.kind).toBe('ask');
    expect(step.given.name).toBeUndefined();
  });

  it('says their name once when it already knows it', () => {
    for (const tagalog of [true, false]) {
      const { reply } = start({ ...emptyFields(), name: 'Ana Cruz' }, tagalog, ['name', 'phone']);
      expect(reply.match(/Ana/g)).toHaveLength(1);
    }
  });

  it('starts at the first missing detail', () => {
    expect(start({ ...emptyFields(), name: 'Ana' }, false).state.field).toBe('business_name');
    expect(start({ ...emptyFields(), name: 'Ana', business_name: 'Bloom' }, false).state.field).toBe('phone');
  });
});

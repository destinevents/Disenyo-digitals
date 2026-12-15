import { describe, expect, it, vi } from 'vitest';
import { createConversation } from '../server/handler.js';
import { formatAlert } from '../server/notifier.js';
import {
  answer,
  FORMS,
  NOT_SURE,
  PAYING_USD,
  splitNameAndBusiness,
  start,
  startTrigger,
  type FormState,
} from '../server/questionnaire.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import type { Agent, Alert, Notifier } from '../server/types.js';

const SESSION = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function setup(channel: 'web' | 'messenger' = 'web', failAlert = false) {
  const store = new MemoryStore();
  const alerts: Alert[] = [];
  const notifier: Notifier = {
    send: vi.fn(async (a: Alert) => {
      if (failAlert) throw new Error('down');
      alerts.push(a);
    }),
  };
  const agent: Agent = { respond: vi.fn(async () => { throw new Error('the AI must not be called during the questionnaire'); }) };
  const conversation = createConversation({
    store,
    agent,
    notifier,
    log: { error: vi.fn(), warn: vi.fn() },
    config: { allowedOrigins: [], ipHashSalt: 'test' },
  });
  const say = async (message: string) => {
    const r = await conversation.reply({ sessionId: SESSION, message, source: channel === 'web' ? 'website' : 'messenger', rateKey: '1.2.3.4', channel });
    if (!('body' in r)) throw new Error('no body');
    return r.body as { reply: string; quickReplies: string[]; consentNotice?: string; links?: { url: string }[] };
  };
  return { store, alerts, agent, say };
}

describe('questionnaire triggers', () => {
  it.each([
    ['Get a quote', 'pick'],
    ['Can I get a quotation?', 'pick'],
    ['I want to start a project', 'pick'],
    ['We need a security audit', 'audit'],
    ['Can you audit our app?', 'audit'],
    ['Can you fix my website?', 'change'],
    ['our system is down', 'change'],
  ])('"%s" → %s', (text, form) => {
    expect(startTrigger(text)).toBe(form);
  });

  it.each(['Magkano inventory system?', 'How much is a website?', 'Watch demo'])('leaves "%s" to the rest of the bot', (text) => {
    expect(startTrigger(text)).toBeNull();
  });
});

describe('questionnaire questions', () => {
  it('every question has a "Not sure" button and fits a Messenger button (20 characters)', () => {
    for (const form of Object.values(FORMS)) {
      for (const q of form.questions) {
        if (q.key === 'name' || q.key === 'contact') continue;
        expect(q.options, q.key).toContain(NOT_SURE);
        for (const o of [...(q.options ?? []), ...(q.usdOptions ?? [])]) expect(o.length, o).toBeLessThanOrEqual(20);
      }
      expect(form.questions.length).toBe(7);
    }
  });

  it('says up front that technical questions can be answered "Not sure"', () => {
    expect(start('pick', false).reply).toContain('Not sure');
    expect(start('new', false).reply).toContain('Not sure');
  });

  it('shows peso budgets by default and dollars for foreign clients or "Paying in USD"', () => {
    let state: FormState = { id: 'new', step: 4, answers: {} };
    const peso = answer({ ...state, step: 3 }, '1–2 months', false);
    expect(peso.kind === 'ask' && peso.quickReplies).toContain('₱10,000 – ₱30,000');
    const usd = answer(state, PAYING_USD, false);
    expect(usd.kind === 'ask' && usd.quickReplies).toContain('$1,000 – $5,000');
    state = { id: 'new', step: 3, answers: {}, usd: true };
    const foreign = answer(state, '3+ months', false);
    expect(foreign.kind === 'ask' && foreign.quickReplies).toContain('Under $1,000');
  });

  it('accepts typed answers but leaves when another button is tapped', () => {
    const state: FormState = { id: 'new', step: 2, answers: {} };
    expect(answer(state, 'we have a rough sketch', false).kind).toBe('ask');
    expect(answer(state, 'Talk to a person', true).kind).toBe('exit');
    expect(answer(state, 'cancel', false).kind).toBe('exit');
  });

  it('sends "Marketing website" to the marketing partner', () => {
    expect(answer({ id: 'new', step: 0, answers: {} }, 'Marketing website', false).kind).toBe('partner');
  });

  it('splits a name and a business', () => {
    expect(splitNameAndBusiness('Ana Cruz, Bloom Café')).toEqual({ name: 'Ana Cruz', business: 'Bloom Café' });
    expect(splitNameAndBusiness('Ana from Bloom Café')).toEqual({ name: 'Ana', business: 'Bloom Café' });
    expect(splitNameAndBusiness('Ana Cruz')).toEqual({ name: 'Ana Cruz', business: null });
    expect(splitNameAndBusiness(NOT_SURE)).toEqual({ name: null, business: null });
  });
});

describe('questionnaire in the chat', () => {
  it('asks all 7 questions, saves the answers on the lead and emails them to the team', async () => {
    const { say, store, alerts, agent } = setup();
    expect((await say('Get a quote')).quickReplies).toEqual(['New website or app', 'Check my app (audit)', 'Fix or update my app']);
    const q1 = await say('New website or app');
    expect(q1.reply).toContain('(1/7) What are you looking to build?');
    await say('Web app / SaaS');
    await say('A booking app for our 3 clinics so patients can book online.');
    await say(NOT_SURE);
    await say('1–2 months');
    const q6 = await say('₱75,000 – ₱150,000');
    expect(q6.reply).toContain('(6/7)');
    expect(q6.consentNotice).toBeTruthy();
    await say('Ana Cruz, Bloom Clinic');
    const done = await say('ana@bloom.ph, Viber please');
    expect(done.reply).toContain("Thank you, Ana! I've sent your answers to the Disenyo team");
    expect(done.links?.[0]?.url).toContain('calendly.com');
    expect(agent.respond).not.toHaveBeenCalled();

    const lead = (await store.getSession(SESSION))!;
    expect(lead.fields).toMatchObject({
      name: 'Ana Cruz',
      business_name: 'Bloom Clinic',
      email: 'ana@bloom.ph',
      preferred_channel: 'Viber',
      service_type: 'New project: Web app / SaaS',
      budget_range: '₱75,000 – ₱150,000',
      timeline: '1–2 months',
      requirements: 'A booking app for our 3 clinics so patients can book online.',
    });
    expect(lead.stage).toBe('ready_for_consultation');
    expect(lead.consentAt).not.toBeNull();

    expect(alerts).toHaveLength(1);
    const email = formatAlert(alerts[0]!);
    expect(email).toContain('Questionnaire answers: New project');
    expect(email).toContain('Current stage: Not sure');
    expect(email).toContain('Budget: ₱75,000 – ₱150,000');
    expect(email).toContain('Contact: ana@bloom.ph, Viber please');
  });

  it('asks again once when no email or number is given, then accepts Skip', async () => {
    const { say, alerts } = setup('messenger');
    await say('We need a security audit');
    for (const a of ['Security check', 'A school portal for 500 students', 'Personal info', 'Flexible', 'Need a quote', 'Ben']) await say(a);
    const again = await say('Viber');
    expect(again.reply).toContain("couldn't find an email or number");
    expect(again.quickReplies).toEqual(['Skip']);
    const done = await say('Skip');
    expect(done.reply).toContain("They'll get back to you here");
    expect(alerts[0]!.fields.service_type).toBe('Audit: Security check');
  });

  it('never says the answers were sent when the email alert fails', async () => {
    const { say } = setup('web', true);
    await say('Can you fix my website?');
    for (const a of ['Fix bugs', 'Checkout page is broken', NOT_SURE, '1–2 weeks', 'Under ₱5,000', 'Carlo']) await say(a);
    const done = await say('0917 123 4567');
    expect(done.reply).not.toContain('sent your answers');
    expect(done.reply).toContain('info@destinevents.biz');
  });

  it('"Marketing website" points to As You Are Baguio and ends the questionnaire', async () => {
    const { say } = setup();
    await say('Get a quote');
    await say('New website or app');
    const r = await say('Marketing website');
    expect(r.links?.[0]?.url).toBe('https://asyouarebaguio.com/');
  });

  it('"Talk to a person" in the middle leaves the questionnaire', async () => {
    const { say } = setup();
    await say('Get a quote');
    await say('New website or app');
    const r = await say('Talk to a person');
    expect(r.reply).toContain('reach our team directly');
  });
});

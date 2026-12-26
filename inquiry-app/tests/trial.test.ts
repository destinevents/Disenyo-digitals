// "Start free trial" on ai-assistant.html: the button opens the chat with a ready-made message, and
// the bot takes the sign-up from there.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CALENDLY_URL, matchQuickIntent, TRIAL_DAYS, TRIAL_REPLIES, trialPlan } from '../server/actions.js';
import { CONSENT_NOTICE, createConversation } from '../server/handler.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import { emptyFields, type Agent, type Alert } from '../server/types.js';
import { trialMessage } from '../src/api.js';

const SESSION = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';

function setup() {
  const store = new MemoryStore();
  const alerts: Alert[] = [];
  const agent: Agent = {
    respond: vi.fn(async () => ({
      reply: 'It is 3 days.', quickReplies: [], fields: emptyFields(), score: 2, summary: 'Asked about the trial.', stage: 'browsing' as const,
      requestedHuman: false, requestedCall: false, wantsDemo: false, handoffReason: null, askingForContact: false,
    })),
  };
  const conversation = createConversation({
    store, agent,
    notifier: { send: vi.fn(async (a: Alert) => void alerts.push(a)) },
    log: { error: vi.fn(), warn: vi.fn() },
    config: { allowedOrigins: [], ipHashSalt: 's' },
  });
  const say = async (message: string) => {
    const r = await conversation.reply({ sessionId: SESSION, message, source: 'website', rateKey: '1' });
    if (r.status !== 200 || !('body' in r)) throw new Error(`status ${r.status}`);
    return r.body;
  };
  return { say, alerts, agent, lead: () => store.leads.get(SESSION)! };
}

describe('Free trial sign-up', () => {
  it('takes the plan from the button, asks for their details, and emails the team once', async () => {
    const { say, alerts, agent, lead } = setup();
    const first = await say(trialMessage('growth')!);
    expect(first.reply).toContain(`${TRIAL_DAYS} days`);
    expect(first.reply).toContain(`${TRIAL_REPLIES} AI replies`);
    expect(first.reply).toContain('Growth');
    expect(first.followUp!.reply).toMatch(/what's your name\?/i);
    expect(first.consentNotice).toBe(CONSENT_NOTICE);
    for (const t of ['Ana Cruz', 'Bloom Café', '0917 123 4567']) await say(t);
    expect((await say('ana@bloom.ph')).reply).toMatch(/passed your details/);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.fields).toMatchObject({ service_type: 'AI Assistant free trial: Growth plan', business_name: 'Bloom Café', email: 'ana@bloom.ph' });
    expect(lead().fields.service_type).toBe('AI Assistant free trial: Growth plan');
    expect(agent.respond).not.toHaveBeenCalled();
  });

  it('someone who already gave their details is signed up without asking again', async () => {
    const { say, alerts } = setup();
    for (const t of [trialMessage('starter')!, 'Ana, Bloom, 0917 123 4567, ana@bloom.ph']) await say(t);
    const again = await say(trialMessage('growth')!);
    expect(again.followUp).toBeUndefined();
    expect(again.reply).toMatch(/our team/i);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]!.fields.service_type).toBe('AI Assistant free trial: Growth plan');
  });

  it('asks again when they said no earlier: now they want something from us', async () => {
    const { say } = setup();
    await say(trialMessage('starter')!);
    await say('No thanks');
    expect((await say(trialMessage('starter')!)).followUp!.reply).toMatch(/name\?/i);
  });

  it('works typed in Taglish, and answers in Taglish', async () => {
    const { say } = setup();
    const body = await say('gusto ko po ng free trial');
    expect(body.reply).toMatch(/walang card/i);
    expect(body.followUp!.reply).toMatch(/pangalan mo\?/);
  });

  it.each(['how long is the free trial?', 'Is there a free trial?', 'May free trial po ba?', 'what happens after the free trial'])(
    'a question about it is answered, not signed up: %s',
    (q) => expect(matchQuickIntent(q)).toBeNull(),
  );

  it('has no trial for Business, or for a plan that does not exist', () => {
    for (const plan of ['business', 'gold']) {
      expect(trialMessage(plan)).toBeNull();
      expect(trialPlan(`Start free trial: ${plan} plan`)).toBeNull();
    }
  });
});

describe('The plans page', () => {
  const page = readFileSync('../ai-assistant.html', 'utf8');
  const knowledge = readFileSync('knowledge/disenyo.md', 'utf8');
  const plans = [...page.matchAll(/data-plan="(\w+)" data-monthly="(\d+)" data-setup="(\d+)" data-replies="(\d+)"/g)].map((m) => ({
    id: m[1]!, monthly: Number(m[2]), setup: Number(m[3]), replies: Number(m[4]),
  }));
  const peso = (n: number) => `₱${n.toLocaleString('en-US')}`;

  it('has a working trial button for Starter and Growth, and a consultation for Business', () => {
    expect(plans.map((p) => p.id)).toEqual(['starter', 'growth', 'business']);
    const trials = [...page.matchAll(/data-inquire="trial-(\w+)"/g)].map((m) => m[1]!);
    expect(trials).toEqual(['starter', 'growth']);
    for (const id of trials) expect(trialMessage(id)).not.toBeNull();
    expect(page.slice(page.indexOf('data-plan="business"'))).toContain(CALENDLY_URL);
  });

  it('advertises only what the founder approved for launch', () => {
    expect(page).not.toMatch(/instagram|whatsapp|viber|broadcast|google sheet|yearly|a year\b/i);
    expect(page).toContain(`up to ${TRIAL_REPLIES} AI replies`);
  });

  it('the homepage names the lowest paid price and the trial length', () => {
    const home = readFileSync('../index.html', 'utf8');
    expect(home).toContain(`from ${peso(Math.min(...plans.filter((p) => p.monthly > 0).map((p) => p.monthly)))} a month`);
    expect(home).toContain(`free for ${TRIAL_DAYS} days`);
  });

  it('Starter is the free trial: free for the trial days only, with the trial replies and no setup fee', () => {
    expect(plans[0]).toEqual({ id: 'starter', monthly: 0, setup: 0, replies: TRIAL_REPLIES });
    expect(page).toContain(`Free <small>for ${TRIAL_DAYS} days</small>`);
    expect(knowledge).toContain(`| Starter | Free, for ${TRIAL_DAYS} days only | none |`);
  });

  it('the price a visitor reads is the one in the data', () => {
    for (const p of plans.filter((q) => q.monthly > 0)) {
      const card = page.slice(page.indexOf(`data-plan="${p.id}"`)).split('</article>')[0]!;
      expect(card).toContain(`${peso(p.monthly)} <small>a month</small>`);
      expect(card).toContain(peso(p.setup));
      expect(card).toContain(`${p.replies.toLocaleString('en-US')} AI replies a month`);
    }
  });

  it('no page still names another trial length', () => {
    const home = readFileSync('../index.html', 'utf8');
    const lengths = [...page.matchAll(/\b(\d+) days\b/g), ...home.matchAll(/free for (\d+) days\b/g)].map((m) => Number(m[1]));
    expect(lengths.length).toBeGreaterThanOrEqual(5);
    expect([...new Set(lengths)]).toEqual([TRIAL_DAYS]);
  });

  it('the bot quotes the same prices as the page', () => {
    for (const p of plans) {
      const line = knowledge.split('\n').find((l) => l.toLowerCase().startsWith(`| ${p.id} |`));
      expect(line, p.id).toBeDefined();
      for (const amount of [p.monthly, p.setup].filter((n) => n > 0).map(peso)) expect(line).toContain(amount);
      expect(line).toContain(p.replies.toLocaleString('en-US'));
    }
    expect(page).toContain(`${TRIAL_DAYS} days`);
    expect(knowledge).toContain(`${TRIAL_DAYS} days`);
  });
});

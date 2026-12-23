// Project questionnaire: the bot asks Jenn's intake questions one at a time (new project, audit,
// changes to an existing app), saves the answers on the lead and emails them to the team.
// Short on purpose: 7 questions in the chat, the technical details are for the call. Every
// question has a "Not sure" button, so nobody gets stuck on a technical question.
import type { LeadFields } from './types.js';

export type FormId = 'new' | 'audit' | 'change';

/** Saved on the assistant message that asked a question, so the next message is read as its answer. */
export interface FormState {
  id: FormId | 'pick';
  step: number;
  /** Budget choices in US dollars (foreign clients). Pesos otherwise. */
  usd?: boolean;
  /** True after the contact question was asked again because no email or number was found. */
  retried?: boolean;
  answers: Record<string, string>;
}

export const NOT_SURE = 'Not sure';
export const PAYING_USD = 'Paying in USD';
export const SKIP = 'Skip';
export const CHIP_GET_QUOTE = 'Get a quote';

interface Question {
  key: string;
  /** How the answer is labelled in the team's email. */
  label: string;
  ask: string;
  options?: string[];
  usdOptions?: string[];
}

const NAME: Question = {
  key: 'name',
  label: 'Name & company',
  ask: "Almost done! What's your name, and the name of your company or business?",
};
const CONTACT: Question = {
  key: 'contact',
  label: 'Contact',
  ask: "Last one: what's the best email or mobile number to reach you, and how do you prefer we contact you (email, call, Viber, WhatsApp or Messenger)?",
};

export const FORMS: Record<FormId, { title: string; serviceType: string; questions: Question[] }> = {
  new: {
    title: 'New project',
    serviceType: 'New project',
    questions: [
      {
        key: 'type',
        label: 'Project type',
        ask: 'What are you looking to build?',
        options: ['Marketing website', 'Web app / SaaS', 'Dashboard / tool', 'API / integration', 'AI-powered app', NOT_SURE],
      },
      {
        key: 'summary',
        label: 'Project summary',
        ask: 'In 2–3 sentences, what are you building and what problem should it solve?',
        options: [NOT_SURE],
      },
      {
        key: 'stage',
        label: 'Current stage',
        ask: 'Where is the project right now?',
        options: ['Just an idea', 'Designs ready', 'Specs written', 'Rebuilding a system', NOT_SURE],
      },
      {
        key: 'timeline',
        label: 'Timeline',
        ask: 'When do you need it?',
        options: ['Within 2 weeks', '1–2 months', '3+ months', 'Just getting prices', NOT_SURE],
      },
      {
        key: 'budget',
        label: 'Budget',
        ask: "What's your budget range?",
        options: ['₱10,000 – ₱30,000', '₱30,000 – ₱75,000', '₱75,000 – ₱150,000', '₱150,000+', NOT_SURE, PAYING_USD],
        usdOptions: ['Under $1,000', '$1,000 – $5,000', '$5,000 – $15,000', '$15,000+', NOT_SURE],
      },
      NAME,
      CONTACT,
    ],
  },
  audit: {
    title: 'Audit',
    serviceType: 'Audit',
    questions: [
      {
        key: 'goal',
        label: 'Goal of the audit',
        ask: 'What should the audit check?',
        options: ['Pre-launch check', 'Security check', 'Code quality', 'Speed / performance', 'Due diligence', NOT_SURE],
      },
      {
        key: 'summary',
        label: 'System overview',
        ask: 'In 2–3 sentences, what does the app do, and who uses it? (Please don\'t send any passwords or logins here.)',
        options: [NOT_SURE],
      },
      {
        key: 'data',
        label: 'Sensitive data',
        ask: 'Does it handle any sensitive data?',
        options: ['Personal info', 'Payments', 'Health records', 'None of these', NOT_SURE],
      },
      {
        key: 'timeline',
        label: 'Timeline',
        ask: 'When do you need the audit?',
        options: ['Within 1 week', '2–3 weeks', 'Flexible', NOT_SURE],
      },
      {
        key: 'budget',
        label: 'Budget',
        ask: "What's your budget range?",
        options: ['₱5,000 – ₱15,000', '₱15,000 – ₱40,000', '₱40,000+', 'Need a quote', NOT_SURE, PAYING_USD],
        usdOptions: ['Under $1,000', '$1,000 – $3,000', '$3,000 – $7,500', '$7,500+', 'Need a quote', NOT_SURE],
      },
      NAME,
      CONTACT,
    ],
  },
  change: {
    title: 'Fix or update an existing app',
    serviceType: 'Modification',
    questions: [
      {
        key: 'type',
        label: 'Type of change',
        ask: 'What do you need done?',
        options: ['Fix bugs', 'Add new features', 'Speed up / clean up', 'Upgrade versions', 'Deployment / server', NOT_SURE],
      },
      {
        key: 'summary',
        label: 'Problem & desired outcome',
        ask: "What's happening now, and what do you want it to do instead?",
        options: [NOT_SURE],
      },
      {
        key: 'builtBy',
        label: 'Built by',
        ask: 'Who built the app?',
        options: ['Our own team', 'Another developer', 'Built with AI tools', NOT_SURE],
      },
      {
        key: 'timeline',
        label: 'Timeline',
        ask: 'How urgent is it?',
        options: ["Urgent: it's down", '1–2 weeks', '2–4 weeks', 'Ongoing support', NOT_SURE],
      },
      {
        key: 'budget',
        label: 'Budget',
        ask: "What's your budget range?",
        options: ['Under ₱5,000', '₱5,000 – ₱15,000', '₱15,000 – ₱40,000', '₱40,000+', 'Monthly support', NOT_SURE, PAYING_USD],
        usdOptions: ['Under $500', '$500 – $2,000', '$2,000 – $5,000', '$5,000+', 'Need an estimate', NOT_SURE],
      },
      NAME,
      CONTACT,
    ],
  },
};

const PICK_OPTIONS: Record<string, FormId> = {
  'New website or app': 'new',
  'Check my app (audit)': 'audit',
  'Fix or update my app': 'change',
};

export const PICK_PROMPT =
  "Happy to help! I'll ask a few quick questions so our team can prepare for your project. If a question is too technical, just tap \"Not sure\". Which one fits what you need?";

/** Answers that go to the marketing partner instead (landing pages, SEO, marketing websites). */
const PARTNER_ANSWERS = /^marketing website$/i;

const STOP = /^\s*(cancel|stop|quit|exit|never ?mind|skip (the )?questions|ayoko na|tama na|wag na)\s*[.!]*\s*$/i;

// Messages that start the questionnaire. Kept narrow: price questions about one system still go to the AI.
const START_PICK = [
  CHIP_GET_QUOTE,
  /\b(get|request|need|want|send)( me)? (a |an )?(free )?(quote|quotation|estimate|proposal)\b/i,
  /\bquotation\b/i,
  /\b(start|new) (a )?project\b/i,
  /\bquestionnaire\b/i,
];
const START_AUDIT = [/\b(code|security|system|app|website|technical|tech) audit\b/i, /\baudit (my|our|the|an?) (app|system|website|site|code)\b/i];
const START_CHANGE = [
  /\b(fix|update|modify|upgrade|improve|change|maintain) (my|our|the|an existing|existing) (app|system|website|site|code|software)\b/i,
  /\b(my|our) (app|system|website) (is broken|has (a )?bugs?|is (down|not working))\b/i,
];

function matches(patterns: (RegExp | string)[], text: string): boolean {
  return patterns.some((p) => (typeof p === 'string' ? p.toLowerCase() === text.toLowerCase() : p.test(text)));
}

/** The questionnaire this message asks for, if any. */
export function startTrigger(message: string): FormId | 'pick' | null {
  const text = message.trim();
  if (matches(START_AUDIT, text)) return 'audit';
  if (matches(START_CHANGE, text)) return 'change';
  if (matches(START_PICK, text)) return 'pick';
  return null;
}

const USD_HINT = /\$|\busd\b|\bus dollars?\b|\bdollars?\b|\b(abroad|overseas|outside (the )?philippines)\b/i;

/** Foreign clients see the dollar ranges: they wrote in dollars or said they're outside the Philippines. */
export function prefersUsd(userTexts: string[]): boolean {
  return userTexts.some((t) => USD_HINT.test(t));
}

export type StepResult =
  /** Not an answer: leave the questionnaire and handle the message normally. */
  | { kind: 'exit' }
  /** Ask the next question (state goes on the reply). */
  | { kind: 'ask'; state: FormState; reply: string; quickReplies: string[]; consent: boolean }
  /** "Marketing website": send them to the marketing partner. */
  | { kind: 'partner' }
  /** All answered. */
  | { kind: 'done'; form: FormId; answers: Record<string, string> };

function pickOption(options: string[] | undefined, text: string): string | null {
  if (!options) return null;
  const t = text.trim().toLowerCase();
  return options.find((o) => o.toLowerCase() === t) ?? null;
}

function questionFor(state: FormState): Question | null {
  if (state.id === 'pick') return null;
  return FORMS[state.id].questions[state.step] ?? null;
}

/** The question for this state, ready to send. */
export function ask(state: FormState, intro = ''): Extract<StepResult, { kind: 'ask' }> {
  if (state.id === 'pick') {
    return { kind: 'ask', state, reply: PICK_PROMPT, quickReplies: Object.keys(PICK_OPTIONS), consent: false };
  }
  const q = questionFor(state)!;
  const total = FORMS[state.id].questions.length;
  const options = (state.usd && q.usdOptions) || q.options || [];
  const prefix = intro ? `${intro}\n\n` : '';
  return {
    kind: 'ask',
    state,
    reply: `${prefix}(${state.step + 1}/${total}) ${q.ask}`,
    quickReplies: q.key === 'contact' && state.retried ? [SKIP] : options,
    // The privacy line is shown with the name question, before any personal details are asked.
    consent: q.key === 'name',
  };
}

const FIRST_QUESTION_INTRO =
  "Great! I'll ask a few quick questions so our team can prepare. If a question is too technical, just tap \"Not sure\".";

/** Start a questionnaire. */
export function start(form: FormId | 'pick', usd: boolean): Extract<StepResult, { kind: 'ask' }> {
  const state: FormState = { id: form, step: 0, answers: {} };
  if (usd) state.usd = true;
  return form === 'pick' ? ask(state) : ask(state, FIRST_QUESTION_INTRO);
}

export const EMAIL = /[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[a-z]{2,}/i;
export const PHONE = /\+?\d[\d\s().-]{6,}\d/;

/** Reads one answer. `escape` says whether the message is a different request (a chip, "talk to a person"). */
export function answer(state: FormState, message: string, escape: boolean): StepResult {
  const text = message.trim();
  if (STOP.test(text)) return { kind: 'exit' };

  if (state.id === 'pick') {
    const picked = Object.entries(PICK_OPTIONS).find(([label]) => label.toLowerCase() === text.toLowerCase());
    if (!picked) return { kind: 'exit' };
    const next: FormState = { id: picked[1], step: 0, answers: {} };
    if (state.usd) next.usd = true;
    return ask(next, 'Great! If a question is too technical, just tap "Not sure".');
  }

  const q = questionFor(state);
  if (!q) return { kind: 'exit' };
  const options = (state.usd && q.usdOptions) || q.options;
  const option = pickOption(options, text) ?? pickOption(q.options, text) ?? pickOption(q.usdOptions, text);
  // Typed answers are fine, but a chip or "talk to a person" leaves the questionnaire.
  if (!option && escape) return { kind: 'exit' };

  if (option === PAYING_USD) return ask({ ...state, usd: true });
  if (q.key === 'type' && state.id === 'new' && option && PARTNER_ANSWERS.test(option)) return { kind: 'partner' };

  if (q.key === 'contact' && !state.retried && option !== SKIP && !EMAIL.test(text) && !PHONE.test(text) && text.toLowerCase() !== NOT_SURE.toLowerCase()) {
    return ask({ ...state, retried: true }, "I couldn't find an email or number in that. Could you type it again? Or tap Skip.");
  }

  const answers = { ...state.answers, [q.key]: (option ?? text).slice(0, 1000) };
  const nextStep = state.step + 1;
  if (nextStep >= FORMS[state.id].questions.length) return { kind: 'done', form: state.id, answers };
  const next: FormState = { id: state.id, step: nextStep, answers };
  if (state.usd) next.usd = true;
  return ask(next);
}

const CHANNELS: [RegExp, string][] = [
  [/\bviber\b/i, 'Viber'],
  [/\bwhats ?app\b/i, 'WhatsApp'],
  [/\bmessenger\b|\bfb\b|\bfacebook\b/i, 'Messenger'],
  [/\btelegram\b/i, 'Telegram'],
  [/\bzoom\b/i, 'Zoom'],
  [/\bslack\b/i, 'Slack'],
  [/\bdiscord\b/i, 'Discord'],
  [/\b(call|phone)\b/i, 'Call'],
  [/\b(text|sms)\b/i, 'Text'],
  [/\be-?mail\b/i, 'Email'],
];

function given(value: string | undefined): string | null {
  if (!value) return null;
  const v = value.trim();
  return v && v.toLowerCase() !== NOT_SURE.toLowerCase() && v.toLowerCase() !== SKIP.toLowerCase() ? v : null;
}

/** Splits "Ana Cruz, Bloom Café" (or "Ana from Bloom Café") into a name and a business. */
export function splitNameAndBusiness(raw: string): { name: string | null; business: string | null } {
  const text = given(raw);
  if (!text) return { name: null, business: null };
  const m = /^(.+?)\s*(?:,|\/|\||\s-\s|\s–\s|\bfrom\b|\bof\b|\bat\b|\bng\b|\bsa\b)\s*(.+)$/i.exec(text);
  if (!m) return { name: text.slice(0, 120), business: null };
  return { name: m[1]!.trim().slice(0, 120), business: m[2]!.trim().slice(0, 160) };
}

/** Lead fields from the finished answers. */
export function fieldsFromAnswers(form: FormId, answers: Record<string, string>): Partial<LeadFields> {
  const f = FORMS[form];
  const { name, business } = splitNameAndBusiness(answers.name ?? '');
  const contact = answers.contact ?? '';
  const kind = given(answers.type) ?? given(answers.goal);
  const fields: Partial<LeadFields> = {
    service_type: kind ? `${f.serviceType}: ${kind}` : f.serviceType,
    requirements: given(answers.summary),
    budget_range: given(answers.budget),
    timeline: given(answers.timeline),
    name,
    business_name: business,
    email: EMAIL.exec(contact)?.[0] ?? null,
    phone: PHONE.exec(contact)?.[0]?.trim() ?? null,
    preferred_channel: CHANNELS.find(([re]) => re.test(contact))?.[1] ?? null,
  };
  return fields;
}

/** The answers as "label: answer" lines, in question order, for the email and the lead summary. */
export function answerLines(form: FormId, answers: Record<string, string>): { question: string; answer: string }[] {
  return FORMS[form].questions
    .filter((q) => answers[q.key] !== undefined)
    .map((q) => ({ question: q.label, answer: answers[q.key]! }));
}

/** True when a questionnaire in this chat already got to its contact question. */
export function askedForContact(messages: { form?: FormState }[]): boolean {
  return messages.some((m) => m.form && questionFor(m.form)?.key === 'contact');
}

/** Most recent questionnaire state, if the last assistant message asked a question. */
export function activeForm(messages: { role: string; form?: FormState }[]): FormState | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant') return m.form ?? null;
  }
  return null;
}

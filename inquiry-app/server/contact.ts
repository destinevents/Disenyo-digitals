// Contact details: once someone is interested in a service, the bot asks for their name, business
// name (optional), phone and email, one at a time, so the team can email them. They can skip any
// of it, or just ask something else. Used on the website and in Messenger; server/handler.ts
// decides when to ask, saves each answer and alerts the team.
import { EMAIL, PHONE, splitNameAndBusiness } from './questionnaire.js';
import { emptyFields, type ChatMessage, type LeadFields } from './types.js';

export type ContactField = 'name' | 'business_name' | 'phone' | 'email';
const DEFAULT_ORDER: ContactField[] = ['name', 'business_name', 'phone', 'email'];

/** Saved on the message that asked, so the next message is read as its answer. */
export interface ContactState {
  field: ContactField;
  /** Ask in Taglish. Decided when the step starts, because the answers are only names and numbers. */
  tagalog?: boolean;
  /** True after asking again for something that didn't look right. */
  retried?: boolean;
  /** A phone or email was given here and the team hasn't been told yet. */
  pending?: boolean;
}

export const SKIP = 'Skip';
export const NO_THANKS = 'No thanks';

export type ContactStep = { given: Partial<LeadFields>; pending: boolean } & (
  | { kind: 'ask'; state: ContactState; reply: string; quickReplies: string[] }
  /** Finished, or they said no. */
  | { kind: 'done' }
  /** Not an answer: handle the message normally. */
  | { kind: 'leave' }
);

type Ask = { state: ContactState; reply: string; quickReplies: string[] };

const STOP = /^(no,? thanks?( you)?|no,? thank you|stop|cancel|later|maybe later|not now|next time|ayoko( na)?|ayaw( ko)?|(hu)?wag na( lang)?|hindi na( po)?|mamaya na( lang)?|saka na( lang)?)[\s.!]*$/i;
const NONE = /^(skip|no|nope|none|n\/?a|wala( po)?( pa)?|hindi( po)?|not sure|nothing)[\s.!]*$/i;
/** "No thanks", "no", "maybe later": not the moment to ask for anything. */
export function isRefusal(message: string): boolean {
  const text = message.trim();
  return STOP.test(text) || NONE.test(text);
}
const YES =/^(yes|yeah|yep|yup|sure|ok(ay)?|please|go|oo|opo|sige( po)?)([\s,]+(please|po|sure))?[\s.!]*$/i;
const QUESTION =
  /^(how|what|when|where|why|who|which|can|could|do|does|did|is|are|would|magkano|paano|pano|kailan|saan|ano|anong|alin|bakit|sino|meron|mayroon|pwede|puwede)\b|\b(ba|kayo|ninyo|niyo|nyo)\b/i;

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const firstName = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] ?? '';

function question(field: ContactField, fields: LeadFields, tagalog: boolean): string {
  const name = firstName(fields.name);
  switch (field) {
    case 'name':
      return tagalog ? 'Anong pangalan mo?' : "What's your name?";
    case 'business_name':
      return tagalog
        ? 'Anong pangalan ng business mo? Optional lang, i-tap mo ang Skip kung wala.'
        : "What's your business name? It's optional, so just tap Skip if you don't have one.";
    case 'phone':
      return tagalog ? `Anong mobile number mo${name ? `, ${name}` : ''}?` : `What's the best mobile number to reach you${name ? `, ${name}` : ''}?`;
    case 'email':
      return tagalog ? 'Last na! Anong email address mo?' : "Last one: what's your email address?";
  }
}

function ask(state: ContactState, fields: LeadFields, lead = ''): Ask {
  const text = question(state.field, fields, state.tagalog ?? false);
  // The first question offers a way out of all of it; the others skip just that one.
  return { state, reply: lead ? `${lead} ${text}` : text, quickReplies: [state.field === 'name' ? NO_THANKS : SKIP] };
}

/** The first question: whichever detail is still missing (Messenger often knows the name already). */
export function start(fields: LeadFields, tagalog: boolean, order: ContactField[] = DEFAULT_ORDER): Ask {
  const field = order.find((f) => !fields[f]) ?? order[order.length - 1]!;
  const state: ContactState = { field };
  if (tagalog) state.tagalog = true;
  const name = field === 'name' ? '' : firstName(fields.name);
  const lead = tagalog
    ? `Para ma-follow up ka ng team namin${name ? `, ${name}` : ''}, kunin ko lang ang details mo 😊`
    : `So our team can follow up with you${name ? `, ${name}` : ''}, let me grab a few details 😊`;
  // The lead-in already says their name, so the question itself doesn't repeat it.
  const first = ask(state, { ...fields, name: null }, lead);
  return { ...first, quickReplies: field === 'name' ? [NO_THANKS] : [SKIP, NO_THANKS] };
}

/** Drops "I'm", "ako si", "po", and labels like "Name:" around an answer. */
function clean(text: string): string {
  return text
    .replace(/[\r\n]+/g, ', ')
    .replace(/\b(full name|name|pangalan|business name|business|company|phone|mobile( number)?|number|e-?mail( address)?)\s*[:=]\s*/gi, '')
    .replace(/(\s*,\s*)+/g, ', ')
    .replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, '')
    .replace(/^(hi|hello)[\s,!]+/i, '')
    .replace(/^(i'?m|i am|my name is|this is|it'?s|ako( po)?( ay)? si|ako( po)?( ay)?|si|ang pangalan ko( po)?( ay)?( si)?|our business is|we are|we're)\s+/i, '')
    .replace(/[\s,]+(po|here)$/i, '')
    .trim();
}

/** Reads one answer. `leaves` says the message is a different request (a button, "get a quote"). */
export function answer(state: ContactState, message: string, fields: LeadFields, leaves: boolean, order: ContactField[] = DEFAULT_ORDER): ContactStep {
  const text = message.trim();
  const given: Partial<LeadFields> = {};
  // A phone or email counts wherever they type it, even inside a question.
  const email = EMAIL.exec(text)?.[0];
  const phone = PHONE.exec(email ? text.replace(email, ' ') : text)?.[0]?.trim();
  if (email) given.email = email;
  if (phone) given.phone = phone;
  const pending = Boolean(state.pending || email || phone);

  if (leaves) return { kind: 'leave', given, pending };
  if (STOP.test(text)) return { kind: 'done', given, pending };
  if (text.includes('?')) return { kind: 'leave', given, pending };

  let rest = text;
  for (const found of [email, phone]) if (found) rest = rest.replace(found, ' ');
  rest = clean(rest);

  const none = NONE.test(rest);
  if (state.field === 'name' && none && !email && !phone) return { kind: 'done', given, pending };

  /** Ask the same thing once more, or give up on this one and go on. */
  const again = (reply: string): ContactStep => {
    if (state.retried) return next();
    const retry: ContactState = { ...state, retried: true };
    if (pending) retry.pending = true;
    return { kind: 'ask', state: retry, reply, quickReplies: [state.field === 'name' ? NO_THANKS : SKIP], given, pending };
  };
  const next = (): ContactStep => {
    const known = { ...fields, ...given };
    const field = order.slice(order.indexOf(state.field) + 1).find((f) => !known[f]);
    if (!field) return { kind: 'done', given, pending };
    const following: ContactState = { field };
    if (state.tagalog) following.tagalog = true;
    if (pending) following.pending = true;
    const hello = state.field === 'name' && given.name ? `Nice to meet you, ${firstName(given.name)}!` : '';
    return { kind: 'ask', ...ask(following, known, hello), given, pending };
  };
  const tl = state.tagalog;

  if (state.field === 'name' || state.field === 'business_name') {
    if (none || !/\p{L}/u.test(rest)) return next();
    if (YES.test(rest)) return again(`${tl ? 'Sige!' : 'Great!'} ${question(state.field, fields, tl ?? false)}`);
    const tooLong = words(rest) > (state.field === 'name' ? 9 : 12);
    if (tooLong || (words(rest) >= 2 && QUESTION.test(rest)) || (words(rest) >= 3 && /^(i|we) (need|want|have)\b/i.test(rest))) {
      return { kind: 'leave', given, pending };
    }
    if (state.field === 'name') {
      const { name, business } = splitNameAndBusiness(rest);
      if (name) given.name = name;
      if (business) given.business_name = business;
    } else {
      given.business_name = rest.slice(0, 160);
    }
    return next();
  }

  if (email || phone || none) return next();
  // Not a number or an address: a whole sentence is something else, a short one is probably a typo.
  if (words(rest) > 4 && !/\d/.test(rest)) return { kind: 'leave', given, pending };
  return state.field === 'phone'
    ? again(tl ? 'Parang kulang yung number. Pwede mo bang i-type ulit, o i-tap ang Skip?' : "Hmm, that number doesn't look complete. Could you type it again, or tap Skip?")
    : again(tl ? 'Parang may kulang sa email. Pwede mo bang i-type ulit, o i-tap ang Skip?' : "Hmm, that email doesn't look right. Could you type it again, or tap Skip?");
}

/** The closing line. Only says the team was told when the alert really went out. */
export function closing(fields: LeadFields, told: boolean, tagalog: boolean, contactEmail: string): string {
  if (!fields.phone && !fields.email) {
    return tagalog ? 'Okay lang! Kung may tanong ka pa, i-type mo lang dito 😊' : "No problem! Just ask me anything else you'd like to know 😊";
  }
  const name = firstName(fields.name);
  const thanks = `Thank you${name ? `, ${name}` : ''}!`;
  if (told) {
    return tagalog
      ? `${thanks} Naipasa ko na ang details mo sa team namin, at sila ang magko-contact sa'yo. May gusto ka pa bang malaman? 😊`
      : `${thanks} I've passed your details to our team, and they'll get in touch with you. Anything else you'd like to know? 😊`;
  }
  return tagalog ? `${thanks} Para mas mabilis, i-email mo rin kami sa ${contactEmail}.` : `${thanks} For the fastest reply, please also email us at ${contactEmail}.`;
}

/** The contact question the last bot message asked, if any. */
export function activeContact(messages: ChatMessage[]): ContactState | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') return messages[i]!.contact ?? null;
  }
  return null;
}

/** Adds the answers to the lead. */
export function withGiven(given: Partial<LeadFields>): LeadFields {
  return { ...emptyFields(), ...given };
}

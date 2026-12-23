// Client businesses: one folder each in clients/, with business.json (settings) and knowledge.md
// (what the bot knows). Adding a client is adding a folder; see clients/README.md.
//
// This repo is public: a folder holds only what the business tells its customers anyway. Alert
// addresses, Page tokens and sheet ids are Vercel settings (server/fromEnv.ts).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CHIP_TALK_TO_PERSON, CONTACT_CHIP, matchPerson, type ChatLink } from './actions.js';
import type { Business } from './business.js';
import type { LeadStore } from './types.js';

const https = z.string().regex(/^https:\/\//, 'must start with https://');

const ConfigSchema = z.strictObject({
  /** Full name, on the chat page and in the privacy line. */
  name: z.string().min(2).max(60),
  /** What people call it: "I'm Ganda's AI assistant". */
  shortName: z.string().min(2).max(30),
  /** Finishes "a …": "salon and spa in Baguio City". */
  type: z.string().min(3).max(120),
  tagline: z.string().max(60),
  /** A made-up business to show around: nothing is ever sent to anyone. */
  demo: z.boolean().default(false),
  /** Header and buttons, as #rrggbb. Dark enough for light text. */
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  opening: z.string().min(10).max(400),
  /** Buttons under the opening message. The AI answers them from knowledge.md. */
  buttons: z.array(z.string().min(2).max(40)).min(1).max(4),
  nextStep: z.strictObject({
    /** The button for it: "Book an appointment". */
    button: z.string().min(2).max(40),
    /** What the bot leads to: "request an appointment". */
    goal: z.string().min(5).max(120),
    /** What to find out first, in order, one question each. */
    ask: z.array(z.string().min(3).max(120)).min(1).max(5),
    /** Who confirms it, and how: the bot never confirms anything itself. */
    confirmation: z.string().min(10).max(200),
  }),
  askFor: z.array(z.enum(['name', 'business_name', 'phone', 'email'])).min(1).default(['name', 'phone']),
  contact: z.strictObject({
    email: z.email(),
    phone: z.string().regex(/^0\d{3} \d{3} \d{4}$/, 'write it as 0917 123 4567').optional(),
    viber: z.boolean().default(false),
    messenger: z.string().regex(/^[\w.]+$/, 'the Page username only').optional(),
  }),
  links: z.strictObject({ booking: https.optional(), menu: https.optional() }).default({}),
  /** Anything special for this business: "Never give medical advice." */
  rules: z.array(z.string().min(5).max(300)).max(15).default([]),
});

export type ClientConfig = z.infer<typeof ConfigSchema>;

export interface Client {
  id: string;
  config: ClientConfig;
  knowledge: string;
}

export const CLIENT_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function appRoot(): string {
  // On Vercel the function runs from the repo root; in dev and tests, from inquiry-app/.
  const nested = path.join(process.cwd(), 'inquiry-app');
  return existsSync(path.join(nested, 'prompts')) ? nested : process.cwd();
}

/**
 * Every client folder. A folder with a mistake is skipped and logged, so it can't take down the
 * other bots; tests/clients.test.ts catches it before that. Folders starting with "_" are ignored.
 */
export function loadClients(dir = path.join(appRoot(), 'clients'), log: Pick<Console, 'error'> = console): Map<string, Client> {
  const clients = new Map<string, Client>();
  if (!existsSync(dir)) return clients;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    try {
      if (!CLIENT_ID.test(entry.name)) throw new Error('folder names use only a-z, 0-9 and "-"');
      const read = (file: string) => readFileSync(path.join(dir, entry.name, file), 'utf8');
      clients.set(entry.name, { id: entry.name, config: ConfigSchema.parse(JSON.parse(read('business.json'))), knowledge: read('knowledge.md') });
    } catch (error) {
      log.error(`[clients] skipped "${entry.name}"`, error instanceof Error ? error.message : error);
    }
  }
  return clients;
}

/** prompts/client.md filled in for one client, plus what it knows. */
export function clientPrompt({ config, knowledge }: Client): { rules: string; knowledge: string } {
  const values: Record<string, string> = {
    name: config.name,
    short_name: config.shortName,
    type: config.type,
    goal: config.nextStep.goal,
    ask: config.nextStep.ask.map((q, i) => `${i + 1}. ${q};`).join('\n'),
    confirmation: config.nextStep.confirmation,
    links: [
      config.links.menu && 'Set `wants_demo` to true when they want to see the full price list or menu: the app shows a button for it.',
      config.links.booking && 'Set `requested_call` to true when they are ready to book: the app shows the online booking button.',
    ].filter(Boolean).join('\n') || 'Set `wants_demo` and `requested_call` to false.',
    rules: config.rules.length ? config.rules.map((r) => `- ${r}`).join('\n') : '- None.',
  };
  const template = readFileSync(path.join(appRoot(), 'prompts', 'client.md'), 'utf8');
  return { rules: template.replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all), knowledge };
}

function international(phone: string): string {
  return `+63${phone.replace(/\D/g, '').slice(1)}`;
}

function contactLinks({ contact }: ClientConfig): ChatLink[] {
  const links: ChatLink[] = [];
  if (contact.phone) {
    links.push({ label: `Call or text: ${contact.phone}`, url: `tel:${international(contact.phone)}` });
    if (contact.viber) links.push({ label: `Viber: ${contact.phone}`, url: `viber://chat?number=${encodeURIComponent(international(contact.phone))}` });
  }
  if (contact.messenger) links.push({ label: `Messenger: ${contact.messenger}`, url: `https://m.me/${contact.messenger}` });
  return links;
}

/** Where a demo sends someone who wants this for their own business. */
const DEMO_LINK: ChatLink = { label: 'Get this for my business', url: 'https://disenyodigitals.com/inquire/' };

/** How the shared conversation behaves for this client. */
export function clientBusiness({ id, config }: Client): Business {
  const { shortName: short, contact, nextStep, links, demo } = config;
  const people = demo ? [DEMO_LINK] : contactLinks(config);
  const orCall = contact.phone ? ` You can also call or text us at ${contact.phone}.` : '';
  const buttons = new Set([...config.buttons, nextStep.button, CHIP_TALK_TO_PERSON].map((b) => b.toLowerCase()));
  const personReply = (tagalog: boolean) => {
    if (demo) {
      return tagalog
        ? `Demo lang ito, kaya walang totoong staff ng ${short} dito 😊 Sa totoong bot, dito lalabas ang number at Messenger ng business mo.`
        : `This is a demo, so there's no real ${short} team here 😊 In the real bot, customers see your phone and Messenger here.`;
    }
    if (people.length) return tagalog ? 'Oo naman! Dito mo makakausap ang team namin:' : 'Of course! You can reach our team here:';
    return tagalog ? `Oo naman! I-email mo lang kami sa ${contact.email}.` : `Of course! Just email us at ${contact.email}.`;
  };

  return {
    id,
    contactEmail: contact.email,
    contactFields: config.askFor,
    projectQuestionnaire: false,
    businessPicker: null,
    texts: {
      consent: demo
        ? 'This is a demo by Disenyo Digitals, so please don\'t type real contact details. Chats are kept for up to 12 months. Reply "delete my data" anytime.'
        : `${config.name} will use your name and contact details only to respond to this inquiry. We keep them for up to 12 months. Reply "delete my data" anytime.`,
      deletionTold: `Noted. We've told the ${short} team to delete your details from this chat. If you'd like a confirmation, email ${contact.email}.`,
      deletionEmailUs: `To have your details deleted, please email ${contact.email} and the team will take care of it.`,
      messengerHandoff: `Of course! Someone from ${short} will reply to you right here in Messenger.${orCall}`,
      botOn: `Hi, I'm back! 😊 Ask me anything about ${short}.`,
      unavailable: `Sorry, I couldn't answer just now. Someone from ${short} will reply to you here soon.`,
      limit: `Thanks for all your questions! Someone from ${short} will continue with you here in Messenger.`,
    },
    intro: (tagalog) => (tagalog ? `Hi hi! Ako ang AI assistant ng ${short} 😊` : `Hi there! I'm ${short}'s AI assistant 😊`),
    ...(demo && {
      demoClosing: (tagalog: boolean) =>
        tagalog
          ? 'Ayan! Demo lang ito, kaya walang naipadala. Sa totoong bot, matatanggap na ng business mo ang name, number at request ng customer 😊'
          : 'All set! This is a demo, so nothing was sent. In the real bot, your business now gets the customer\'s name, number and request 😊',
    }),

    matchIntent: (message) => (matchPerson(message) ? 'person' : null),
    quickAnswer: (_intent, _message, tagalog) => ({
      reply: personReply(tagalog),
      links: people,
      quickReplies: [nextStep.button],
      requestedHuman: true,
      requestedCall: false,
    }),
    handoffLinks: contactLinks(config).filter((l) => l.url.startsWith('tel:')),
    linksForFlags: (flags) => [
      ...(flags.wantsDemo && links.menu ? [{ label: 'See the full list', url: links.menu }] : []),
      ...(flags.requestedHuman ? people : []),
      ...(flags.requestedCall && links.booking ? [{ label: nextStep.button, url: links.booking }] : []),
    ],
    mergeQuickReplies: (suggested) => {
      const own = suggested.filter((s) => !CONTACT_CHIP.test(s) && !buttons.has(s.toLowerCase())).slice(0, 2);
      return [...own, nextStep.button, CHIP_TALK_TO_PERSON];
    },
    chipsAfterContact: [config.buttons[0]!, CHIP_TALK_TO_PERSON],
    isButton: (text) => buttons.has(text.toLowerCase()),

    // Booking details first (service and date), then the name and number. After a few messages about
    // a service, ask anyway.
    contactComesNext: (known, n) => Boolean(known.service_type && (known.timeline || n >= 4)),
    isInterested: (_before, after, n) => Boolean(after.service_type && (after.timeline || n >= 4)),
  };
}

/** What the chat page needs to look like this client. Everything here is public. */
export interface PublicProfile {
  name: string;
  tagline: string;
  color: string;
  opening: string;
  buttons: string[];
  disclosure: string;
  email: string;
  demo: boolean;
  /** Sites its link buttons may open, besides the page's own list. */
  linkHosts: string[];
}

export function publicProfile({ config }: Client): PublicProfile {
  return {
    name: config.name,
    tagline: config.tagline,
    color: config.color,
    opening: config.opening,
    buttons: [...config.buttons, CHIP_TALK_TO_PERSON],
    disclosure: config.demo
      ? `Demo by Disenyo Digitals. ${config.shortName} is a made-up business.`
      : `You're chatting with ${config.shortName}'s AI assistant. A team member reviews every inquiry.`,
    email: config.contact.email,
    demo: config.demo,
    linkHosts: [config.links.booking, config.links.menu].filter((u): u is string => Boolean(u)).map((u) => new URL(u).hostname),
  };
}

/**
 * The shared lead storage as one client sees it. The same browser gets a separate chat per client,
 * and in HQ the client's name is in front of each summary.
 */
export function clientStore(store: LeadStore, client: { id: string; name: string }): LeadStore {
  const tag = `[${client.name}]`;
  const own = (sessionId: string) => {
    const h = createHash('sha256').update(`client:${client.id}:${sessionId}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  return {
    async getSession(sessionId) {
      const session = await store.getSession(own(sessionId));
      if (!session) return null;
      const summary = session.summary?.startsWith(tag) ? session.summary.slice(tag.length).trim() : session.summary;
      return { ...session, sessionId, summary: summary || null };
    },
    saveSession: (update) => store.saveSession({ ...update, sessionId: own(update.sessionId), summary: `${tag} ${update.summary ?? ''}`.trim() }),
    hitIpLimit: (ipHash, limitPerHour) => store.hitIpLimit(ipHash, limitPerHour),
  };
}

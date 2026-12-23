// Facebook Messenger: the same assistant as the website chat, answering messages sent to the
// Disenyo Facebook Page. Meta calls GET /api/messenger once to verify the webhook, then
// POSTs each incoming message. Replies go out through the Send API with the Page access token.
//
// Meta wants an answer within 5 seconds, but an AI reply can take longer, so the webhook
// acknowledges straight away and finishes the reply in the background (Vercel's waitUntil).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ChatLink } from './actions.js';
import type { Business } from './business.js';
import { DISENYO } from './disenyo.js';
import type { Conversation, InquiryResponse } from './handler.js';

export { LIMIT_REPLY, UNAVAILABLE_REPLY } from './disenyo.js';

type FetchLike = typeof fetch;

/** Pinned Graph API version (override with INQUIRY_MESSENGER_GRAPH_VERSION). */
export const DEFAULT_GRAPH_VERSION = 'v23.0';

/** Limit for one Send API call. */
export const SEND_TIMEOUT_MS = 3000;

/** Limit for the one Facebook name lookup when a chat starts. */
export const NAME_LOOKUP_TIMEOUT_MS = 2000;

/** Longest name kept from Facebook. */
export const NAME_MAX = 80;

/** Most Messenger messages one reply can need (bubbles, button templates, the business question). */
export const MAX_MESSAGES_PER_REPLY = 5;

// Messenger limits: text 2,000 characters, button template text 640, 3 buttons per template,
// 20 characters per button or quick-reply title, 13 quick replies.
const TEXT_MAX = 2000;
const TEMPLATE_TEXT_MAX = 640;
const BUTTONS_PER_TEMPLATE = 3;
const TITLE_MAX = 20;
const QUICK_REPLIES_MAX = 13;

export const ONLY_TEXT_REPLY = "Sorry, I can only read text messages for now. Please type your question and I'll help.";
export interface MessengerConfig {
  pageAccessToken: string;
  appSecret: string;
  verifyToken: string;
  /** Used to turn a Messenger sender id into a stable chat session id. */
  salt: string;
  graphVersion?: string;
}

/** A client's Facebook Page: who answers there, and the token to reply with. */
export interface ClientPage {
  conversation: Conversation;
  business: Business;
  pageAccessToken: string;
}

export interface MessengerDeps {
  /** Disenyo's own Page: every Page that isn't in `pages`. */
  conversation: Conversation;
  /** Client Pages by Facebook Page id. */
  pages?: Map<string, ClientPage>;
  config: MessengerConfig;
  fetchImpl?: FetchLike;
  /** Keeps work running after the response is sent (Vercel waitUntil). Tests pass their own. */
  defer?: (work: Promise<unknown>) => void;
  log?: Pick<Console, 'error' | 'warn'>;
}

/** A Send API message body. */
export type MessengerMessage = Record<string, unknown>;

/** Turns a Messenger sender id (PSID) into a stable, valid UUID for the chat session. */
export function sessionIdForSender(psid: string, salt: string): string {
  const h = createHash('sha256').update(`messenger:${salt}:${psid}`).digest('hex');
  // Shape it as a version-4 UUID so it passes the same checks as web sessions.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Checks Meta's X-Hub-Signature-256 header: HMAC-SHA256 of the raw body with the App Secret. */
export function isSignatureValid(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header?.startsWith('sha256=') || !appSecret) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest();
  const given = Buffer.from(header.slice('sha256='.length), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Short titles for buttons and quick replies (Messenger allows 20 characters).
const SHORT_TITLES: Record<string, string> = {
  'Browse service brochure': 'Service brochure',
  'Specific business demo': 'Business demos',
  'Open the service brochure': 'Service brochure',
  'Book a free 30-minute call': 'Book a free call',
  'Inventory system demo': 'Inventory demo',
  'Staycation / Cleaning system demo': 'Staycation demo',
  'Others: book a call with our team': 'Others: book a call',
  'Call or text: 0906 571 3298': 'Call 0906 571 3298',
};

export function shortTitle(label: string): string {
  const title = SHORT_TITLES[label] ?? label;
  return title.length <= TITLE_MAX ? title : `${title.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Messenger buttons for chat links: web pages open in the browser, tel: links dial. */
function toButtons(links: ChatLink[]): Record<string, string>[] {
  const buttons: Record<string, string>[] = [];
  for (const link of links) {
    if (link.url.startsWith('https://')) {
      // Skip a link back to this same Messenger page.
      if (/^https:\/\/m\.me\//.test(link.url)) continue;
      buttons.push({ type: 'web_url', url: link.url, title: shortTitle(link.label) });
    } else if (link.url.startsWith('tel:')) {
      buttons.push({ type: 'phone_number', title: shortTitle(link.label), payload: link.url.slice(4) });
    }
    // Other schemes (viber://) can't be Messenger buttons.
  }
  return buttons;
}

/** One chat bubble (text plus its links) as Messenger messages: text, or text with buttons. */
function bubble(text: string, links: ChatLink[], moreText: string): MessengerMessage[] {
  const buttons = toButtons(links);
  if (!buttons.length) return [{ text: clip(text, TEXT_MAX) }];

  const out: MessengerMessage[] = [];
  let first = true;
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_TEMPLATE) {
    let label = first ? text : moreText;
    if (first && text.length > TEMPLATE_TEXT_MAX) {
      out.push({ text: clip(text, TEXT_MAX) });
      label = moreText;
    }
    out.push({
      attachment: {
        type: 'template',
        payload: { template_type: 'button', text: clip(label, TEMPLATE_TEXT_MAX), buttons: buttons.slice(i, i + BUTTONS_PER_TEMPLATE) },
      },
    });
    first = false;
  }
  return out;
}

function quickReplies(options: { title: string; payload: string }[]): Record<string, string>[] {
  return options.slice(0, QUICK_REPLIES_MAX).map((o) => ({ content_type: 'text', title: shortTitle(o.title), payload: o.payload }));
}

/** Turns a chat reply into the Messenger messages to send, in order. Quick replies go on the last one. */
export function toMessengerMessages(body: InquiryResponse): MessengerMessage[] {
  const messages: MessengerMessage[] = [];
  if (body.intro) messages.push({ text: body.intro });
  if (body.reply) messages.push(...bubble(body.reply, body.links ?? [], 'More options:'));
  if (body.followUp) messages.push(...bubble(body.followUp.reply, body.followUp.links, 'More options:'));
  if (body.consentNotice) messages.push({ text: body.consentNotice });

  let chips = body.quickReplies.map((q) => ({ title: q, payload: q }));
  if (body.businessPicker) {
    // The website's "type of business" dropdown becomes quick replies on its own question.
    messages.push({ text: body.businessPicker.prompt });
    chips = [...body.businessPicker.options, 'Others'].map((o) => ({ title: o, payload: `My business: ${o}` }));
  }
  const last = messages[messages.length - 1];
  if (last && chips.length) last.quick_replies = quickReplies(chips);
  return messages;
}

interface MessagingEvent {
  sender?: { id?: string };
  message?: { mid?: string; text?: string; is_echo?: boolean; quick_reply?: { payload?: string }; attachments?: unknown[] };
  postback?: { title?: string; payload?: string };
}

/** The webhook for the Disenyo Facebook Page: GET to verify, POST for incoming messages. */
export function createMessengerHandler(deps: MessengerDeps): (request: Request) => Promise<Response> {
  const { config } = deps;
  const ownPage: ClientPage = { conversation: deps.conversation, business: DISENYO, pageAccessToken: config.pageAccessToken };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? console;
  const defer = deps.defer ?? ((work: Promise<unknown>) => void work);
  const version = config.graphVersion || DEFAULT_GRAPH_VERSION;
  // Meta may deliver the same message twice; remember recent message ids (per instance).
  const seen = new Set<string>();

  async function send(page: ClientPage, recipient: string, payload: Record<string, unknown>): Promise<void> {
    const url = `https://graph.facebook.com/${version}/me/messages?access_token=${encodeURIComponent(page.pageAccessToken)}`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipient }, ...payload }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      // Never log the URL: it contains the Page access token.
      const detail = await response.text().catch(() => '');
      throw new Error(`Messenger Send API failed: ${response.status} ${detail.slice(0, 200)}`);
    }
  }

  /**
   * The person's Facebook name (User Profile API, with the Page token), or null when Facebook
   * won't share it, for example before Meta approves the app for the public.
   */
  async function lookupName(page: ClientPage, psid: string): Promise<string | null> {
    const url = `https://graph.facebook.com/${version}/${encodeURIComponent(psid)}?fields=first_name%2Clast_name&access_token=${encodeURIComponent(page.pageAccessToken)}`;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(NAME_LOOKUP_TIMEOUT_MS) });
      if (!response.ok) {
        // Never log the URL: it contains the Page access token.
        log.warn('[messenger] Facebook name lookup refused', response.status);
        return null;
      }
      const body = (await response.json()) as { first_name?: unknown; last_name?: unknown };
      const parts = [body.first_name, body.last_name].filter((p): p is string => typeof p === 'string' && p.trim() !== '');
      const name = parts.map((p) => p.trim()).join(' ').slice(0, NAME_MAX).trim();
      return name || null;
    } catch (error) {
      log.warn('[messenger] Facebook name lookup failed', error instanceof Error ? error.name : 'error');
      return null;
    }
  }

  async function sendMessages(page: ClientPage, recipient: string, messages: MessengerMessage[]): Promise<void> {
    for (const message of messages) await send(page, recipient, { messaging_type: 'RESPONSE', message });
  }

  async function handleEvent(page: ClientPage, psid: string, text: string | null): Promise<void> {
    try {
      if (text === null) {
        await sendMessages(page, psid, [{ text: ONLY_TEXT_REPLY }]);
        return;
      }
      // Show "typing…" while the reply is prepared, in parallel so it adds no time.
      const typing = send(page, psid, { sender_action: 'typing_on' }).catch(() => undefined);
      const result = await page.conversation.reply({
        sessionId: sessionIdForSender(psid, config.salt),
        message: text.trim().slice(0, 2000),
        source: 'messenger',
        rateKey: `messenger:${psid}`,
        channel: 'messenger',
        lookupName: () => lookupName(page, psid),
      });
      await typing;
      if ('paused' in result) {
        await send(page, psid, { sender_action: 'typing_off' }).catch(() => undefined);
        return;
      }
      if (result.status === 200) {
        await sendMessages(page, psid, toMessengerMessages(result.body));
      } else {
        await sendMessages(page, psid, [{ text: result.status === 429 ? page.business.texts.limit : page.business.texts.unavailable }]);
      }
    } catch (error) {
      log.error('[messenger] could not reply', error);
    }
  }

  return async function handle(request: Request): Promise<Response> {
    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      if (params.get('hub.mode') === 'subscribe' && config.verifyToken && params.get('hub.verify_token') === config.verifyToken) {
        return new Response(params.get('hub.challenge') ?? '', { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

    const raw = await request.text();
    if (!isSignatureValid(raw, request.headers.get('x-hub-signature-256'), config.appSecret)) {
      log.warn('[messenger] rejected a request with a missing or wrong signature');
      return new Response('Forbidden', { status: 403 });
    }

    let body: { object?: string; entry?: { id?: string; messaging?: MessagingEvent[] }[] };
    try {
      body = JSON.parse(raw);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (body.object !== 'page') return new Response('Not found', { status: 404 });

    for (const entry of body.entry ?? []) {
      const page = (entry.id && deps.pages?.get(entry.id)) || ownPage;
      for (const event of entry.messaging ?? []) {
        const psid = event.sender?.id;
        if (!psid) continue;
        if (event.message?.is_echo) continue; // our own replies, echoed back

        const mid = event.message?.mid;
        if (mid) {
          if (seen.has(mid)) continue;
          seen.add(mid);
          if (seen.size > 500) seen.delete(seen.values().next().value!);
        }

        // What kind of event this is, never its content (helps when Meta changes its payloads).
        log.warn?.('[messenger] event', Object.keys(event).filter((k) => k !== 'sender' && k !== 'recipient').join(','),
          event.message ? `message:${Object.keys(event.message).join(',')}` : '');

        let text: string | null;
        if (event.message) {
          const typed = event.message.quick_reply?.payload ?? event.message.text;
          if (typed?.trim()) {
            text = typed;
          } else if (event.message.attachments?.length) {
            text = null; // a photo, sticker, voice note or file: ask them to type
          } else {
            continue; // a system notice with no text (e.g. "no longer chatting with an AI agent")
          }
        } else if (event.postback) {
          text = event.postback.payload || event.postback.title || null;
          if (!text) continue;
        } else {
          continue; // delivery and read receipts, hand-over notices
        }
        defer(handleEvent(page, psid, text));
      }
    }
    return new Response('EVENT_RECEIVED', { status: 200 });
  };
}

// POST /api/inquiry (06_API_SPEC.md). Built from injected parts so it can be tested
// without OpenAI, Supabase or Telegram.
import { createHash } from 'node:crypto';
import { BOOK_CALL_LINK, CHIP_BOOK_CALL, CHIP_TALK_TO_PERSON, CHIP_WATCH_DEMO, quickAnswer, type ChatLink } from './actions.js';
import { AgentUnavailableError } from './agent.js';
import { decideStage, hasContact, isDeletionRequest, mergeFields, needsAlert } from './readiness.js';
import type { Agent, AlertKind, ChatMessage, LeadFields, LeadSession, LeadSink, LeadStore, LeadUpdate, Notifier, Source, Stage } from './types.js';
import { emptyFields } from './types.js';
import { isOriginAllowed, parseInquiryRequest } from './validate.js';
import type { Business } from './business.js';
import type { PublicProfile } from './clients.js';
import * as contact from './contact.js';
import { DISENYO } from './disenyo.js';
import { isTagalog, speaksTagalog } from './language.js';
import * as questionnaire from './questionnaire.js';

// Disenyo's fixed texts, which used to live here.
export {
  AI_INTRO_EN,
  AI_INTRO_TL,
  aiIntroFor,
  BOT_ON_REPLY,
  CONSENT_NOTICE,
  DELETION_REPLY,
  DELETION_REPLY_EMAIL_US,
  MESSENGER_HANDOFF_REPLY,
} from './disenyo.js';

export const SESSION_MESSAGE_LIMIT = 20;
export const IP_HOURLY_LIMIT = 30;

/**
 * A Messenger chat never ends (one session per person), so its message limit counts only this
 * window, and only the most recent messages are kept (HQ refuses more than 60 per chat).
 */
export const MESSENGER_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MESSENGER_KEEP_MESSAGES = 40;

/** The most recent messages, keeping the latest hand-over or "bot on" marker so the bot's state survives. */
export function trimMessages(messages: ChatMessage[], max = MESSENGER_KEEP_MESSAGES): ChatMessage[] {
  if (messages.length <= max) return messages;
  const kept = messages.slice(-max);
  let marker: ChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0 && !marker; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && (m.handoff || m.resume)) marker = m;
  }
  return marker && !kept.includes(marker) ? [marker, ...kept.slice(1)] : kept;
}

export interface HandlerConfig {
  allowedOrigins: string[];
  ipHashSalt: string;
  /**
   * False when no alert channel is set up (alerts only go to the server log). The chat then
   * never says it notified the team. Defaults to true.
   */
  alertsReachTeam?: boolean;
}

export interface HandlerDeps {
  /** Who this chat answers for. Disenyo by default; clients come from server/clients.ts. */
  business?: Business;
  store: LeadStore;
  agent: Agent;
  notifier: Notifier;
  /** Optional copy of every saved lead, e.g. a Google Sheet. Its failures never block a reply. */
  leadSink?: LeadSink;
  config: HandlerConfig;
  now?: () => Date;
  log?: Pick<Console, 'error' | 'warn'>;
}

export interface InquiryResponse {
  reply: string;
  quickReplies: string[];
  stage: Stage;
  /** Buttons shown under the reply (demo videos, the Calendly booking page). Open in a new tab. */
  links?: ChatLink[];
  /** A second bubble after the reply (the booking invitation after demo videos). */
  followUp?: { reply: string; links: ChatLink[] };
  /** Present on the one reply that must show the privacy consent line. */
  consentNotice?: string;
  /** A "type of business" dropdown under the reply. The page adds "Others" (type it in). */
  businessPicker?: { prompt: string; options: string[] };
  /** Messenger only: a first bubble in a new chat saying this is Disenyo's AI assistant. */
  intro?: string;
}

function json(status: number, body: unknown, origin: string | null): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(JSON.stringify(body), { status, headers });
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

export function hashIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex');
}

function newSession(sessionId: string): LeadSession {
  return {
    sessionId,
    stage: 'browsing',
    score: null,
    summary: null,
    fields: emptyFields(),
    messages: [],
    consentAt: null,
    alertedAt: null,
  };
}


/** Messenger: after someone asks for a person, the bot stays quiet this long so staff can reply. */
export const MESSENGER_HANDOFF_MS = 24 * 60 * 60 * 1000;

/** Messenger: typing exactly "bot on" ends the hand-over, so the bot answers again in that chat. */
const BOT_ON = /^\s*bot\s+on\s*[.!]*\s*$/i;

/** True when a reply ends with a question, so a second question would mix up the answers. */
function endsWithQuestion(reply: string): boolean {
  return /\?[^.!?]*$/.test(reply);
}

/** Which chat the message came from. Messenger can reach the person in the same chat. */
export type Channel = 'web' | 'messenger';

export interface ConversationInput {
  sessionId: string;
  message: string;
  source: Source;
  /** Rate-limit key, before hashing: the visitor's IP on the web, the sender id on Messenger. */
  rateKey: string;
  channel?: Channel;
  /** Messenger: the person's Facebook name, looked up once when a new chat starts. */
  lookupName?: () => Promise<string | null>;
}

export type ConversationResult =
  | { status: 200; body: InquiryResponse }
  /** Messenger: a team member has taken over this chat, so the bot doesn't reply. */
  | { status: 200; paused: true }
  | { status: 429 | 503; body: { error: string; message: string } };

export interface Conversation {
  reply(input: ConversationInput): Promise<ConversationResult>;
}

/**
 * The chat itself: rate limits, fixed replies, the AI, saving the lead and alerts. Shared by the
 * website (createInquiryHandler) and Messenger (server/messenger.ts).
 */
export function createConversation(deps: HandlerDeps): Conversation {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const { store, agent, notifier, config } = deps;
  const business = deps.business ?? DISENYO;
  const { texts, contactEmail } = business;
  const startTrigger = (message: string) => (business.projectQuestionnaire ? questionnaire.startTrigger(message) : null);

  async function save(update: LeadUpdate): Promise<boolean> {
    if (update.source === 'messenger') update = { ...update, messages: trimMessages(update.messages) };
    try {
      await store.saveSession(update);
    } catch (error) {
      log.error('[inquiry] failed to save lead', update.sessionId, error);
      return false;
    }
    if (deps.leadSink) {
      try {
        await deps.leadSink.sync(update);
      } catch (error) {
        log.error('[inquiry] Google Sheets sync failed', update.sessionId, error);
      }
    }
    return true;
  }

  /** Returns true only if the alert was delivered. */
  async function alertOnce(kind: AlertKind, update: LeadUpdate, handoffReason: string | null): Promise<boolean> {
    try {
      await notifier.send({
        kind,
        stage: update.stage,
        score: update.score,
        summary: update.summary,
        fields: update.fields,
        handoffReason,
        source: update.source,
      });
    } catch (error) {
      // alerted_at stays empty, so the next message from this session retries the alert.
      log.error('[inquiry] alert failed', update.sessionId, error);
      return false;
    }
    if (kind === 'lead') await save({ ...update, alertedAt: now().toISOString() });
    return true;
  }

  async function reply(input: ConversationInput): Promise<ConversationResult> {
    let session: LeadSession;
    try {
      session = (await store.getSession(input.sessionId)) ?? newSession(input.sessionId);
    } catch (error) {
      log.error('[inquiry] failed to load session', input.sessionId, error);
      return { status: 503, body: { error: 'unavailable', message: `Please message us at ${contactEmail}` } };
    }
    // Messenger: a new chat starts with the person's Facebook name on the lead. A name they type
    // later still wins (mergeFields), and a refused lookup just leaves the name empty.
    if (input.lookupName && session.messages.length === 0 && !session.fields.name) {
      const name = await input.lookupName().catch(() => null);
      if (name) session = { ...session, fields: { ...session.fields, name } };
    }
    const result = await respond(input, session);
    // Messenger: the first reply in a new chat says this is Disenyo's AI assistant.
    if (input.channel === 'messenger' && session.messages.length === 0 && result.status === 200 && 'body' in result) {
      result.body.intro = business.intro(isTagalog(input.message));
    }
    return result;
  }

  async function respond(input: ConversationInput, session: LeadSession): Promise<ConversationResult> {
    const { sessionId, message, source } = input;
    const channel = input.channel ?? 'web';
    const fallback = { error: 'unavailable', message: `Please message us at ${contactEmail}` };
    const ipHash = hashIp(input.rateKey, config.ipHashSalt);

    const at = now().toISOString();
    const userMessage: ChatMessage = { role: 'user', content: message, at };
    const base = {
      sessionId,
      source,
      ipHash,
      consentAt: session.consentAt,
      alertedAt: session.alertedAt,
    };
    let keep = { stage: session.stage, score: session.score, summary: session.summary, fields: session.fields };

    // Messenger: "bot on" switches the bot back on in this chat, even during a hand-over.
    if (channel === 'messenger' && BOT_ON.test(message)) {
      const assistant: ChatMessage = { role: 'assistant', content: texts.botOn, at, resume: true };
      await save({ ...base, ...keep, messages: [...session.messages, userMessage, assistant] });
      return { status: 200, body: { reply: texts.botOn, quickReplies: [], stage: session.stage } };
    }

    // Messenger: while a team member is handling the chat, just record the message.
    if (channel === 'messenger' && handedOffRecently(session.messages, now())) {
      await save({ ...base, ...keep, messages: [...session.messages, userMessage] });
      return { status: 200, paused: true };
    }

    // Messenger chats never end, so only the last 24 hours count there.
    const counted = channel === 'messenger' ? (m: ChatMessage) => now().getTime() - Date.parse(m.at) < MESSENGER_LIMIT_WINDOW_MS : () => true;
    const userMessages = session.messages.filter((m) => m.role === 'user' && counted(m)).length;
    if (userMessages >= SESSION_MESSAGE_LIMIT) {
      return { status: 429, body: { error: 'session_limit', message: `Please message us at ${contactEmail}` } };
    }

    let ipAllowed: boolean;
    try {
      ipAllowed = await store.hitIpLimit(ipHash, IP_HOURLY_LIMIT);
    } catch (error) {
      log.error('[inquiry] rate-limit check failed', error);
      return { status: 503, body: fallback };
    }
    if (!ipAllowed) {
      return { status: 429, body: { error: 'ip_limit', message: `Please message us at ${contactEmail}` } };
    }

    // "Delete my data" is handled in code so it never depends on the model.
    if (isDeletionRequest(message)) {
      const update: LeadUpdate = { ...base, ...keep, stage: 'handoff', messages: [...session.messages, userMessage] };
      // Only say the team was told if the alert really went out.
      const delivered = config.alertsReachTeam !== false && (await alertOnce('deletion_request', update, 'data deletion request'));
      const text = delivered ? texts.deletionTold : texts.deletionEmailUs;
      await save({ ...update, messages: [...update.messages, { role: 'assistant', content: text, at }] });
      return { status: 200, body: { reply: text, quickReplies: [], stage: 'handoff' } };
    }

    // Brochure, demo, booking, "talk to a person" and business-type answers get fixed replies with
    // the right links, straight away and without an AI call.
    const intent = business.matchIntent(message);

    // Contact details: the last bot message asked for one (server/contact.ts). When this message is
    // something else instead, keep what they gave and handle the message normally below.
    // contactPending: they gave a phone or email, and the team still has to be told.
    let contactPending = false;
    const contactState = contact.activeContact(session.messages);
    if (contactState) {
      const step = contact.answer(contactState, message, session.fields, intent !== null || startTrigger(message) !== null, business.contactFields);
      if (step.kind !== 'leave') return contactStep(step, contactState, { input, session, base, userMessage, at, channel });
      contactPending = step.pending;
      session = { ...session, fields: mergeFields(session.fields, contact.withGiven(step.given)) };
      keep = { ...keep, fields: session.fields };
      if (contactPending) base.consentAt = base.consentAt ?? at;
    }
    // Asked at most once per chat, never right after a "no", and never when there is already a way
    // to reach them.
    const mayAskContact =
      !session.messages.some((m) => m.contact) && !questionnaire.askedForContact(session.messages) && !contact.isRefusal(message);
    const userTexts = [...session.messages.filter((m) => m.role === 'user').map((m) => m.content), message];
    const tagalog = speaksTagalog(userTexts, business.isButton);
    const askContact = (fields: LeadFields) => contact.start(fields, tagalog, business.contactFields);
    const consentAlreadyShown = session.messages.some((m) => m.consentNotice);

    // The project questionnaire: the last bot message asked a question, or this message asks for a quote.
    const form = questionnaire.activeForm(session.messages);
    const formStart = form ? null : startTrigger(message);
    if (formStart && contactPending && (await tellTeamAboutContact({ ...base, ...keep, messages: session.messages }))) {
      base.alertedAt = base.alertedAt ?? at;
    }
    if (form || formStart) {
      const usd = questionnaire.prefersUsd(userTexts);
      const escape = intent === 'person' || intent === 'book_call' || intent === 'demo' || intent === 'browse_demos' || intent === 'brochure' || intent === 'trial';
      const step = form ? questionnaire.answer(form, message, escape) : questionnaire.start(formStart!, usd);
      if (step.kind !== 'exit') return questionnaireStep(step, { input, session, base, userMessage, at, channel });
    }

    // Messenger: the team can answer in this same chat, so hand over instead of listing contacts.
    if (intent === 'person' && channel === 'messenger') {
      const { stage, score } = decideStage(session.stage, session.fields, {
        stage: 'qualifying',
        score: session.score ?? 2,
        requestedHuman: true,
        requestedCall: false,
        handoffReason: null,
      });
      const assistant: ChatMessage = { role: 'assistant', content: texts.messengerHandoff, at, handoff: true };
      const update: LeadUpdate = { ...base, ...keep, stage, score, messages: [...session.messages, userMessage, assistant] };
      await save(update);
      // Every hand-over is alerted, even after an earlier alert for this lead: the bot now goes
      // quiet, so nobody would answer. (Messages during the quiet time never get here.)
      await alertOnce('lead', update, 'asked for a person on Messenger: reply in the Page inbox');
      return {
        status: 200,
        body: { reply: texts.messengerHandoff, quickReplies: [], stage, links: business.handoffLinks },
      };
    }

    if (intent) {
      const answer = business.quickAnswer(intent, message, tagalog);
      const fields = {
        ...session.fields,
        ...(answer.industry && { industry: answer.industry }),
        ...(answer.serviceType && { service_type: answer.serviceType }),
      };
      const { stage, score } = decideStage(session.stage, fields, {
        stage: 'qualifying',
        score: session.score ?? 2,
        requestedHuman: answer.requestedHuman,
        requestedCall: answer.requestedCall,
        handoffReason: null,
      });
      // They just picked their business, so they are interested: ask for their details in place of
      // the booking invitation, and keep its booking button.
      // A free trial needs a way to reach them, so that one asks again even after an earlier no.
      const trial = intent === 'trial';
      const known = hasContact(fields);
      const asked = !known && (trial || (intent === 'business' && mayAskContact)) ? askContact(fields) : null;
      const reply = (known && answer.knownContactReply) || answer.reply;
      const followUp = asked ? { reply: asked.reply, links: answer.followUp?.links ?? [] } : answer.followUp;
      const showConsent = asked !== null && !consentAlreadyShown;

      const replies: ChatMessage[] = [{ role: 'assistant', content: reply, at, links: answer.links }];
      if (followUp) replies.push({ role: 'assistant', content: followUp.reply, at, links: followUp.links });
      const last = replies[replies.length - 1]!;
      if (asked) last.contact = asked.state;
      if (showConsent) last.consentNotice = true;
      const update: LeadUpdate = {
        ...base,
        stage,
        score,
        summary: session.summary,
        fields,
        messages: [...session.messages, userMessage, ...replies],
      };
      await save(update);
      // A sign-up is always worth an email, even when this lead was alerted before.
      if (trial && known) await alertOnce('lead', update, null);
      else if (contactPending) await tellTeamAboutContact(update);
      const response: InquiryResponse = { reply, quickReplies: asked?.quickReplies ?? answer.quickReplies, stage, links: answer.links };
      if (followUp) response.followUp = followUp;
      if (showConsent) response.consentNotice = texts.consent;
      return { status: 200, body: response };
    }

    // When the contact question follows this reply, tell the AI not to end with a question of its own.
    const contactNext = mayAskContact && business.contactComesNext(session.fields, userTexts.length) && !hasContact(session.fields);

    let result;
    try {
      result = await agent.respond({ history: session.messages, message, ...(contactNext && { contactNext }) });
    } catch (error) {
      const reason = error instanceof AgentUnavailableError ? error.message : error;
      log.error('[inquiry] assistant unavailable', sessionId, reason);
      // The message is still saved (06_API_SPEC.md), so the team can follow up.
      const unanswered: LeadUpdate = { ...base, ...keep, messages: [...session.messages, userMessage] };
      await save(unanswered);
      if (contactPending) await tellTeamAboutContact(unanswered);
      return { status: 503, body: fallback };
    }

    const fields = mergeFields(session.fields, result.fields);
    const { stage, score } = decideStage(session.stage, fields, result);

    // Ask for contact details once they are interested: the AI says so, or the business's own rule
    // does. Not while the AI is asking something itself, and not when they want a person or have a
    // complaint.
    const interested = result.askingForContact || business.isInterested(session.fields, fields, userTexts.length);
    const handingOff = result.requestedHuman || result.handoffReason !== null;
    const asked =
      interested && mayAskContact && !handingOff && !hasContact(fields) && !endsWithQuestion(result.reply) ? askContact(fields) : null;

    const showConsent = !consentAlreadyShown && (result.askingForContact || asked !== null || hasContact(fields));
    // Consent is recorded when contact details are given after the notice was shown.
    const consentAt = base.consentAt ?? (consentAlreadyShown && hasContact(fields) ? at : null);

    const links = business.linksForFlags(result);
    const assistantMessage: ChatMessage = { role: 'assistant', content: result.reply, at };
    if (links.length) assistantMessage.links = links;
    if (showConsent) assistantMessage.consentNotice = true;
    const replies = [assistantMessage];
    if (asked) replies.push({ role: 'assistant', content: asked.reply, at, contact: asked.state });

    const update: LeadUpdate = {
      ...base,
      stage,
      score,
      summary: result.summary || session.summary,
      fields,
      messages: [...session.messages, userMessage, ...replies],
      consentAt,
    };

    await save(update);

    // Alert only when the team can act on it: the prospect left a phone or email, or (Messenger)
    // the team can reply in the same chat. Once per lead, but asking for a person (or a complaint)
    // still gets through after the alert for their contact details.
    const reachable = hasContact(fields) || channel === 'messenger';
    const newHandoff = stage === 'handoff' && session.stage !== 'handoff';
    if (needsAlert(stage) && (!session.alertedAt || newHandoff) && reachable) {
      await alertOnce('lead', update, result.handoffReason ?? (result.requestedHuman ? 'asked for a person' : null));
    } else if (contactPending) {
      await tellTeamAboutContact(update);
    }

    const response: InquiryResponse = { reply: result.reply, quickReplies: business.mergeQuickReplies(result.quickReplies), stage };
    if (links.length) response.links = links;
    if (asked) {
      response.followUp = { reply: asked.reply, links: [] };
      response.quickReplies = asked.quickReplies;
      if (showConsent) response.consentNotice = texts.consent;
      return { status: 200, body: response };
    }
    // Once they've asked about a service, the page offers a "type of business" dropdown instead of
    // the AI asking for their industry (the dropdown then shows the matching demo and booking).
    if (business.businessPicker && fields.service_type && !fields.industry && !result.requestedHuman) response.businessPicker = business.businessPicker;
    if (showConsent) response.consentNotice = texts.consent;
    return { status: 200, body: response };
  }

  interface StepContext {
    input: ConversationInput;
    session: LeadSession;
    base: { sessionId: string; source: Source; ipHash: string; consentAt: string | null; alertedAt: string | null };
    userMessage: ChatMessage;
    at: string;
    channel: Channel;
  }

  /** Emails the team a lead's new phone or email. Returns true only if it was delivered. */
  async function tellTeamAboutContact(update: LeadUpdate): Promise<boolean> {
    if (config.alertsReachTeam === false) return false;
    return alertOnce(update.alertedAt ? 'contact_update' : 'lead', update, null);
  }

  /** One answer to a contact question: save it, then ask the next one, or thank them and tell the team. */
  async function contactStep(
    step: Exclude<contact.ContactStep, { kind: 'leave' }>,
    state: contact.ContactState,
    ctx: StepContext,
  ): Promise<ConversationResult> {
    const { session, base, userMessage, at } = ctx;
    const fields = mergeFields(session.fields, contact.withGiven(step.given));
    const { stage, score } = decideStage(session.stage, fields, {
      stage: 'qualifying',
      score: session.score ?? 2,
      requestedHuman: false,
      requestedCall: false,
      handoffReason: null,
    });
    const history = [...session.messages, userMessage];
    const update: LeadUpdate = {
      ...base,
      stage,
      score,
      summary: session.summary,
      fields,
      consentAt: base.consentAt ?? (step.pending ? at : null),
      messages: history,
    };

    if (step.kind === 'ask') {
      await save({ ...update, messages: [...history, { role: 'assistant', content: step.reply, at, contact: step.state }] });
      return { status: 200, body: { reply: step.reply, quickReplies: step.quickReplies, stage } };
    }

    const told = step.pending && (await tellTeamAboutContact(update));
    if (told) update.alertedAt = base.alertedAt ?? at;
    const tagalog = state.tagalog ?? false;
    const reply = business.demoClosing && hasContact(fields) ? business.demoClosing(tagalog) : contact.closing(fields, told, tagalog, contactEmail);
    await save({ ...update, messages: [...history, { role: 'assistant', content: reply, at }] });
    return { status: 200, body: { reply, quickReplies: business.chipsAfterContact, stage } };
  }

  async function questionnaireStep(
    step: Exclude<questionnaire.StepResult, { kind: 'exit' }>,
    ctx: StepContext,
  ): Promise<ConversationResult> {
    const { session, base, userMessage, at, channel } = ctx;
    const history = [...session.messages, userMessage];

    if (step.kind === 'partner') {
      const answer = quickAnswer('marketing');
      const assistant: ChatMessage = { role: 'assistant', content: answer.reply, at, links: answer.links };
      await save({ ...base, stage: session.stage, score: session.score, summary: session.summary, fields: session.fields, messages: [...history, assistant] });
      return { status: 200, body: { reply: answer.reply, quickReplies: answer.quickReplies, stage: session.stage, links: answer.links } };
    }

    if (step.kind === 'ask') {
      const consentAlreadyShown = session.messages.some((m) => m.consentNotice);
      const showConsent = step.consent && !consentAlreadyShown;
      const assistant: ChatMessage = { role: 'assistant', content: step.reply, at, form: step.state };
      if (showConsent) assistant.consentNotice = true;
      const stage: Stage = session.stage === 'browsing' ? 'qualifying' : session.stage;
      await save({ ...base, stage, score: session.score ?? 2, summary: session.summary, fields: session.fields, messages: [...history, assistant] });
      const body: InquiryResponse = { reply: step.reply, quickReplies: step.quickReplies, stage };
      if (showConsent) body.consentNotice = texts.consent;
      return { status: 200, body };
    }

    // Finished: save the answers on the lead and email them to the team.
    const formFields = questionnaire.fieldsFromAnswers(step.form, step.answers);
    const fields = mergeFields(session.fields, { ...emptyFields(), ...formFields });
    const lines = questionnaire.answerLines(step.form, step.answers);
    const title = questionnaire.FORMS[step.form].title;
    const summary = `Questionnaire (${title}): ${lines.map((l) => `${l.question}: ${l.answer}`).join(' | ')}`.slice(0, 2000);
    const { stage, score } = decideStage(session.stage, fields, {
      stage: 'qualifying',
      score: 4,
      requestedHuman: false,
      requestedCall: true,
      handoffReason: null,
    });
    const consentAt = base.consentAt ?? (hasContact(fields) ? at : null);
    const update: LeadUpdate = { ...base, stage, score, summary, fields, consentAt, messages: history };
    await save(update);

    let delivered = false;
    if (config.alertsReachTeam !== false) {
      try {
        await notifier.send({
          kind: 'lead',
          stage,
          score,
          summary,
          fields,
          handoffReason: null,
          source: update.source,
          questionnaire: { title, answers: lines },
        });
        delivered = true;
      } catch (error) {
        log.error('[inquiry] questionnaire alert failed', base.sessionId, error);
      }
    }

    const firstName = fields.name?.split(/\s+/)[0];
    const thanks = firstName ? `Thank you, ${firstName}!` : 'Thank you!';
    const reply = delivered
      ? channel === 'messenger'
        ? `${thanks} I've sent your answers to the Disenyo team. They'll get back to you here or through the contact you gave. Want to talk sooner? Book a free 30-minute call:`
        : `${thanks} I've sent your answers to the Disenyo team, and they'll get back to you soon. Want to talk sooner? Book a free 30-minute call:`
      : `${thanks} Please book a free 30-minute call so our team can go over your project with you, or email us at ${contactEmail}:`;
    const links = [BOOK_CALL_LINK];
    const assistant: ChatMessage = { role: 'assistant', content: reply, at, links };
    const finalUpdate: LeadUpdate = { ...update, messages: [...history, assistant] };
    if (delivered) finalUpdate.alertedAt = base.alertedAt ?? at;
    await save(finalUpdate);
    return { status: 200, body: { reply, quickReplies: [CHIP_BOOK_CALL, CHIP_WATCH_DEMO, CHIP_TALK_TO_PERSON], stage, links } };
  }

  return { reply };
}

/**
 * True when the bot handed this Messenger chat to the team within MESSENGER_HANDOFF_MS and no
 * "bot on" came after it.
 */
export function handedOffRecently(messages: ChatMessage[], now: Date): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && m.resume) return false;
    if (m.role === 'assistant' && m.handoff) return now.getTime() - Date.parse(m.at) < MESSENGER_HANDOFF_MS;
  }
  return false;
}

/** One client's bot, as the website endpoint uses it. */
export interface ClientEntry {
  conversation: Conversation;
  profile: PublicProfile;
}

/**
 * The website's /api/inquiry. POST: origin and input checks, then the shared conversation, for
 * Disenyo or for the client named in the message. GET ?client=<id>: how that client's page looks.
 */
export function createInquiryHandler(
  deps: HandlerDeps,
  findClient: (id: string) => ClientEntry | null = () => null,
): (request: Request) => Promise<Response> {
  const { config } = deps;
  const conversation = createConversation(deps);

  return async function handle(request: Request): Promise<Response> {
    const origin = request.headers.get('origin');
    const originOk = isOriginAllowed(origin, config.allowedOrigins);
    const corsOrigin = originOk ? origin : null;

    if (request.method === 'OPTIONS') {
      if (!originOk) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin!,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
        },
      });
    }
    if (request.method === 'GET' && new URL(request.url).searchParams.has('client')) {
      const found = findClient(new URL(request.url).searchParams.get('client')!);
      return found ? json(200, found.profile, corsOrigin) : json(404, { error: 'unknown_client' }, corsOrigin);
    }
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, corsOrigin);
    if (!originOk) return json(403, { error: 'origin_not_allowed' }, null);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: 'invalid_body', message: 'Please type a shorter message.' }, corsOrigin);
    }
    const parsed = parseInquiryRequest(body);
    if (!parsed.ok) return json(400, { error: parsed.error, message: 'Please type a shorter message.' }, corsOrigin);
    const { sessionId, message, source, client } = parsed.value;
    // An unknown client is refused: answering as Disenyo there would mix up the two businesses.
    const chat = client === undefined ? conversation : findClient(client)?.conversation;
    if (!chat) return json(404, { error: 'unknown_client', message: 'This chat is not available.' }, corsOrigin);

    const result = await chat.reply({ sessionId, message, source, rateKey: clientIp(request), channel: 'web' });
    if ('paused' in result) return json(200, { reply: '', quickReplies: [], stage: 'handoff' }, corsOrigin);
    return json(result.status, result.body, corsOrigin);
  };
}

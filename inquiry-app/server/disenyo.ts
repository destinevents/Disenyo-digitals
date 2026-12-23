// Disenyo's own bot: its fixed texts, and its buttons, demos and booking from server/actions.ts.
import {
  BUSINESS_PREFIX,
  BUSINESS_TYPES,
  CHIP_BOOK_CALL,
  CHIP_TALK_TO_PERSON,
  CHIP_WATCH_DEMO,
  linksForFlags,
  matchQuickIntent,
  mergeQuickReplies,
  PHONE_LINK,
  quickAnswer,
} from './actions.js';
import type { Business } from './business.js';
import { isTagalog } from './language.js';

export const CONTACT_EMAIL = 'info@destinevents.biz';

/** Shown once, before contact details are asked for (05_SECURITY.md, RA 10173). */
export const CONSENT_NOTICE =
  'Disenyo Digitals will use your name and contact details only to respond to this inquiry. We keep them for up to 12 months. Reply "delete my data" anytime.';

/** Shown only when the deletion alert really reached the team (email or Telegram). */
export const DELETION_REPLY =
  "Noted. We've emailed the Disenyo team to delete your details from this chat. If you'd like a confirmation, email info@destinevents.biz.";

/** Shown when no alert could be delivered: the chat must not claim it told anyone. */
export const DELETION_REPLY_EMAIL_US =
  'To have your details deleted, please email info@destinevents.biz and the team will take care of it.';

export const BUSINESS_PICKER_PROMPT = 'What type of business is this for?';

export const MESSENGER_HANDOFF_REPLY =
  "Of course! A Disenyo team member will reply to you right here in Messenger. You can also call or text us at 0906 571 3298.";

export const BOT_ON_REPLY = "Hi, I'm back! 😊 Ask me anything about Disenyo's services.";

export const UNAVAILABLE_REPLY = "Sorry, I couldn't answer just now. A Disenyo team member will reply to you here soon.";
export const LIMIT_REPLY = 'Thanks for all your questions! A Disenyo team member will continue with you here in Messenger.';

/**
 * Messenger has no opening message like the website, so the first reply in a new chat starts with
 * this line: people should know they are talking to an AI.
 */
export const AI_INTRO_EN = "Hi there! I'm Disenyo's AI assistant 😊";
export const AI_INTRO_TL = 'Hi hi! Ako ang AI assistant ng Disenyo 😊';

export function aiIntroFor(message: string): string {
  return isTagalog(message) ? AI_INTRO_TL : AI_INTRO_EN;
}

export const DISENYO: Business = {
  id: 'disenyo',
  contactEmail: CONTACT_EMAIL,
  contactFields: ['name', 'business_name', 'phone', 'email'],
  projectQuestionnaire: true,
  businessPicker: { prompt: BUSINESS_PICKER_PROMPT, options: [...BUSINESS_TYPES] },
  texts: {
    consent: CONSENT_NOTICE,
    deletionTold: DELETION_REPLY,
    deletionEmailUs: DELETION_REPLY_EMAIL_US,
    messengerHandoff: MESSENGER_HANDOFF_REPLY,
    botOn: BOT_ON_REPLY,
    unavailable: UNAVAILABLE_REPLY,
    limit: LIMIT_REPLY,
  },
  intro: (tagalog) => (tagalog ? AI_INTRO_TL : AI_INTRO_EN),
  matchIntent: matchQuickIntent,
  quickAnswer: (intent, message) => quickAnswer(intent, message),
  handoffLinks: [PHONE_LINK],
  linksForFlags,
  mergeQuickReplies,
  chipsAfterContact: [CHIP_WATCH_DEMO, CHIP_BOOK_CALL, CHIP_TALK_TO_PERSON],
  isButton: (text) => text.startsWith(BUSINESS_PREFIX) || matchQuickIntent(text) !== null,
  // The first message about a service gets the "type of business" dropdown, so ask from the second.
  contactComesNext: (known) => Boolean(known.service_type),
  isInterested: (before, after) => Boolean(after.service_type && (before.service_type || after.industry)),
};

// What the chat needs to know about the business it answers for. The conversation itself
// (server/handler.ts) is the same for everyone: Disenyo is one Business (server/disenyo.ts), and
// each client is another, built from its folder in clients/ (server/clients.ts).
import type { ChatLink, QuickAnswer, QuickIntent } from './actions.js';
import type { ContactField } from './contact.js';
import type { LeadFields } from './types.js';

export interface Business {
  id: string;
  /** Shown whenever the chat can't help or nobody could be alerted. */
  contactEmail: string;
  /** Asked for in this order, once someone is interested (server/contact.ts). */
  contactFields: ContactField[];
  /** Disenyo's "Get a quote" questionnaire (server/questionnaire.ts). */
  projectQuestionnaire: boolean;
  /** Disenyo's "type of business" dropdown. */
  businessPicker: { prompt: string; options: string[] } | null;
  texts: {
    /** Shown once, before contact details are asked for (RA 10173). */
    consent: string;
    /** Only when the deletion alert really went out. */
    deletionTold: string;
    deletionEmailUs: string;
    /** Messenger: a person takes over in the same chat. */
    messengerHandoff: string;
    botOn: string;
    unavailable: string;
    limit: string;
  };
  /** Messenger: the first line of a new chat, which says this is an AI. */
  intro(tagalog: boolean): string;
  /** Demos only: the thank-you after contact details, instead of "email us". */
  demoClosing?(tagalog: boolean): string;

  /** Messages answered with a fixed reply and links, without the AI. */
  matchIntent(message: string): QuickIntent | null;
  quickAnswer(intent: QuickIntent, message: string, tagalog: boolean): QuickAnswer;
  /** Buttons under the Messenger hand-over. */
  handoffLinks: ChatLink[];
  linksForFlags(flags: { wantsDemo: boolean; requestedHuman: boolean; requestedCall: boolean }): ChatLink[];
  /** The buttons after an AI reply: the AI's suggestions plus the business's own. */
  mergeQuickReplies(suggested: string[]): string[];
  chipsAfterContact: string[];
  /** True for a tapped button, which says nothing about the person's language. */
  isButton(text: string): boolean;

  /** Before the AI answers: the contact question will follow this reply. */
  contactComesNext(known: LeadFields, messageNumber: number): boolean;
  /** After the AI answered: interested enough to be asked for contact details. */
  isInterested(before: LeadFields, after: LeadFields, messageNumber: number): boolean;
}

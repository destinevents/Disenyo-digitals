// Wires real dependencies from environment variables (06_API_SPEC.md).
// The names start with INQUIRY_ because this runs in the disenyodigitals.com Vercel project next to
// the PayMongo registration functions, whose SUPABASE_URL points at a different database.
// RESEND_API_KEY keeps its standard name: the Vercel Resend integration sets it.
// Missing settings fall back to dev versions, with a warning.
import { DEFAULT_MODEL, OpenAIAgent } from './agent.js';
import { createConversation, createInquiryHandler, type HandlerDeps } from './handler.js';
import { createMessengerHandler } from './messenger.js';
import { ConsoleNotifier, MultiNotifier, parseEmailList, ResendEmailNotifier, TelegramNotifier } from './notifier.js';
import { MemoryStore } from './stores/memoryStore.js';
import { SupabaseStore } from './stores/supabaseStore.js';
import { GoogleSheetsLeadSink, parsePrivateKey } from './sheets.js';
import type { LeadSink, LeadStore, Notifier } from './types.js';
import { parseAllowedOrigins } from './validate.js';

/** Sender for alert emails. disenyodigitals.com is verified in the team's Resend account. */
export const DEFAULT_ALERT_FROM = 'Disenyo AI Inquiries <alerts@disenyodigitals.com>';

/** The database, AI, alerts and limits, shared by the website chat and Messenger. */
export function depsFromEnv(env: NodeJS.ProcessEnv = process.env): HandlerDeps {
  const isProduction = env.VERCEL_ENV === 'production';

  let store: LeadStore;
  if (env.INQUIRY_SUPABASE_URL && env.INQUIRY_SUPABASE_ANON_KEY) {
    store = new SupabaseStore(env.INQUIRY_SUPABASE_URL, env.INQUIRY_SUPABASE_ANON_KEY);
  } else {
    console.warn('[inquiry] INQUIRY_SUPABASE_URL/INQUIRY_SUPABASE_ANON_KEY not set: using the in-memory store. Leads are NOT persisted.');
    store = new MemoryStore();
  }

  // Alerts go to every channel that is configured: email, Telegram, or both.
  const channels: Notifier[] = [];
  const emailTo = parseEmailList(env.INQUIRY_ALERT_EMAIL_TO);
  if (env.RESEND_API_KEY && emailTo.length) {
    channels.push(new ResendEmailNotifier(env.RESEND_API_KEY, env.INQUIRY_ALERT_EMAIL_FROM || DEFAULT_ALERT_FROM, emailTo));
  }
  if (env.INQUIRY_TELEGRAM_BOT_TOKEN && env.INQUIRY_TELEGRAM_CHAT_ID) {
    channels.push(new TelegramNotifier(env.INQUIRY_TELEGRAM_BOT_TOKEN, env.INQUIRY_TELEGRAM_CHAT_ID));
  }
  let notifier: Notifier;
  if (channels.length === 0) {
    console.warn('[inquiry] No alert channel set (RESEND_API_KEY + INQUIRY_ALERT_EMAIL_TO, or INQUIRY_TELEGRAM_*): alerts go to the server log.');
    notifier = new ConsoleNotifier();
  } else {
    notifier = channels.length === 1 ? channels[0]! : new MultiNotifier(channels);
  }

  // Optional: copy every lead into a Google Sheet shared with a service account.
  let leadSink: LeadSink | undefined;
  if (env.INQUIRY_SHEETS_ID && env.INQUIRY_GOOGLE_SA_EMAIL && env.INQUIRY_GOOGLE_SA_KEY) {
    leadSink = new GoogleSheetsLeadSink({
      spreadsheetId: env.INQUIRY_SHEETS_ID,
      tab: env.INQUIRY_SHEETS_TAB,
      serviceAccountEmail: env.INQUIRY_GOOGLE_SA_EMAIL,
      privateKey: parsePrivateKey(env.INQUIRY_GOOGLE_SA_KEY),
    });
  }

  if (!env.OPENAI_API_KEY) {
    console.warn('[inquiry] OPENAI_API_KEY not set: every chat will get the "please message us" fallback.');
  }

  if (isProduction && !env.INQUIRY_IP_HASH_SALT) {
    console.warn('[inquiry] INQUIRY_IP_HASH_SALT not set: IP hashes are unsalted.');
  }

  return {
    store,
    notifier,
    leadSink,
    agent: new OpenAIAgent(undefined, undefined, env.INQUIRY_OPENAI_MODEL || DEFAULT_MODEL),
    config: {
      allowedOrigins: parseAllowedOrigins(env.INQUIRY_ALLOWED_ORIGINS),
      ipHashSalt: env.INQUIRY_IP_HASH_SALT ?? '',
      alertsReachTeam: channels.length > 0,
    },
  };
}

/** POST /api/inquiry, the website chat. */
export function handlerFromEnv(env: NodeJS.ProcessEnv = process.env): (request: Request) => Promise<Response> {
  return createInquiryHandler(depsFromEnv(env));
}

/**
 * /api/messenger, the Facebook Page webhook. `defer` keeps the reply running after Meta gets its
 * quick answer (Vercel waitUntil).
 */
export function messengerHandlerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  defer?: (work: Promise<unknown>) => void,
): (request: Request) => Promise<Response> {
  const missing = ['INQUIRY_MESSENGER_PAGE_TOKEN', 'INQUIRY_MESSENGER_APP_SECRET', 'INQUIRY_MESSENGER_VERIFY_TOKEN'].filter((k) => !env[k]);
  if (missing.length) console.warn(`[messenger] ${missing.join(', ')} not set: Messenger messages are refused.`);
  return createMessengerHandler({
    conversation: createConversation(depsFromEnv(env)),
    defer,
    config: {
      pageAccessToken: env.INQUIRY_MESSENGER_PAGE_TOKEN ?? '',
      appSecret: env.INQUIRY_MESSENGER_APP_SECRET ?? '',
      verifyToken: env.INQUIRY_MESSENGER_VERIFY_TOKEN ?? '',
      salt: env.INQUIRY_IP_HASH_SALT ?? '',
      graphVersion: env.INQUIRY_MESSENGER_GRAPH_VERSION,
    },
  });
}

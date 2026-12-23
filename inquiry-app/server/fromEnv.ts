// Wires real dependencies from environment variables (06_API_SPEC.md).
// The names start with INQUIRY_ because this runs in the disenyodigitals.com Vercel project next to
// the PayMongo registration functions, whose SUPABASE_URL points at a different database.
// RESEND_API_KEY keeps its standard name: the Vercel Resend integration sets it.
// Missing settings fall back to dev versions, with a warning.
import { DEFAULT_MODEL, OpenAIAgent } from './agent.js';
import { clientBusiness, clientPrompt, clientStore, loadClients, publicProfile, type Client } from './clients.js';
import { createConversation, createInquiryHandler, type ClientEntry, type HandlerDeps } from './handler.js';
import { createMessengerHandler, type ClientPage } from './messenger.js';
import { ConsoleNotifier, MultiNotifier, parseEmailList, ResendEmailNotifier, TelegramNotifier } from './notifier.js';
import { MemoryStore } from './stores/memoryStore.js';
import { SupabaseStore } from './stores/supabaseStore.js';
import { GoogleSheetsLeadSink, parsePrivateKey } from './sheets.js';
import type { LeadSink, LeadStore, Notifier } from './types.js';
import { parseAllowedOrigins } from './validate.js';

/** Sender for alert emails. disenyodigitals.com is verified in the team's Resend account. */
export const DEFAULT_ALERT_FROM = 'Disenyo AI Inquiries <alerts@disenyodigitals.com>';

// One in-memory store per process in development, so every bot there shares it like the real one.
let devStore: MemoryStore | undefined;

function storeFromEnv(env: NodeJS.ProcessEnv): LeadStore {
  if (env.INQUIRY_SUPABASE_URL && env.INQUIRY_SUPABASE_ANON_KEY) {
    return new SupabaseStore(env.INQUIRY_SUPABASE_URL, env.INQUIRY_SUPABASE_ANON_KEY);
  }
  console.warn('[inquiry] INQUIRY_SUPABASE_URL/INQUIRY_SUPABASE_ANON_KEY not set: using the in-memory store. Leads are NOT persisted.');
  return (devStore ??= new MemoryStore());
}

/** Google Sheets sync for one sheet, when it and the shared service account are set. */
function sheetFromEnv(env: NodeJS.ProcessEnv, spreadsheetId: string | undefined, tab: string | undefined): LeadSink | undefined {
  if (!spreadsheetId || !env.INQUIRY_GOOGLE_SA_EMAIL || !env.INQUIRY_GOOGLE_SA_KEY) return undefined;
  return new GoogleSheetsLeadSink({
    spreadsheetId,
    tab,
    serviceAccountEmail: env.INQUIRY_GOOGLE_SA_EMAIL,
    privateKey: parsePrivateKey(env.INQUIRY_GOOGLE_SA_KEY),
  });
}

function limitsFromEnv(env: NodeJS.ProcessEnv) {
  return { allowedOrigins: parseAllowedOrigins(env.INQUIRY_ALLOWED_ORIGINS), ipHashSalt: env.INQUIRY_IP_HASH_SALT ?? '' };
}

/** The database, AI, alerts and limits, shared by the website chat and Messenger. */
export function depsFromEnv(env: NodeJS.ProcessEnv = process.env): HandlerDeps {
  const isProduction = env.VERCEL_ENV === 'production';
  const store = storeFromEnv(env);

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

  if (!env.OPENAI_API_KEY) {
    console.warn('[inquiry] OPENAI_API_KEY not set: every chat will get the "please message us" fallback.');
  }

  if (isProduction && !env.INQUIRY_IP_HASH_SALT) {
    console.warn('[inquiry] INQUIRY_IP_HASH_SALT not set: IP hashes are unsalted.');
  }

  return {
    store,
    notifier,
    // Optional: copy every lead into a Google Sheet shared with a service account.
    leadSink: sheetFromEnv(env, env.INQUIRY_SHEETS_ID, env.INQUIRY_SHEETS_TAB),
    agent: new OpenAIAgent(undefined, undefined, env.INQUIRY_OPENAI_MODEL || DEFAULT_MODEL),
    config: { ...limitsFromEnv(env), alertsReachTeam: channels.length > 0 },
  };
}

type ClientSetting = 'ALERT_EMAIL_TO' | 'SHEETS_ID' | 'SHEETS_TAB' | 'MESSENGER_PAGE_ID' | 'MESSENGER_PAGE_TOKEN';

/** "ganda-salon" + SHEETS_ID → INQUIRY_CLIENT_GANDA_SALON_SHEETS_ID */
export function clientEnvName(id: string, setting: ClientSetting): string {
  return `INQUIRY_CLIENT_${id.toUpperCase().replace(/-/g, '_')}_${setting}`;
}

/**
 * The same for one client: its own alert address and sheet, and never Disenyo's when they aren't
 * set. Demos alert nobody and copy nothing.
 */
export function clientDepsFromEnv(client: Client, env: NodeJS.ProcessEnv = process.env): HandlerDeps {
  const { name, demo } = client.config;
  const setting = (key: ClientSetting) => (demo ? undefined : env[clientEnvName(client.id, key)]);
  const emailTo = parseEmailList(setting('ALERT_EMAIL_TO'));
  const canEmail = Boolean(env.RESEND_API_KEY && emailTo.length);
  // Quotes keep a name with a comma or "&" valid as an email sender name.
  const from = `"${name.replace(/["\\]/g, '')} AI" <alerts@disenyodigitals.com>`;
  const footer = `Sent by the AI assistant of ${name}, run by Disenyo Digitals.\nTo delete a customer's data, forward the request to info@destinevents.biz.`;
  return {
    business: clientBusiness(client),
    store: clientStore(storeFromEnv(env), { id: client.id, name }),
    notifier: canEmail ? new ResendEmailNotifier(env.RESEND_API_KEY!, from, emailTo, undefined, footer) : new ConsoleNotifier(),
    leadSink: sheetFromEnv(env, setting('SHEETS_ID'), setting('SHEETS_TAB')),
    agent: new OpenAIAgent(undefined, clientPrompt(client), env.INQUIRY_OPENAI_MODEL || DEFAULT_MODEL, `client-${client.id}`),
    config: { ...limitsFromEnv(env), alertsReachTeam: canEmail },
  };
}

/** Finds a client's bot by id. Each is set up on first use, so unused clients cost nothing. */
function clientFinder(env: NodeJS.ProcessEnv): (id: string) => ClientEntry | null {
  const clients = loadClients();
  const ready = new Map<string, ClientEntry>();
  return (id) => {
    const client = clients.get(id);
    if (!client) return null;
    let entry = ready.get(id);
    if (!entry) {
      entry = { conversation: createConversation(clientDepsFromEnv(client, env)), profile: publicProfile(client) };
      ready.set(id, entry);
    }
    return entry;
  };
}

/** /api/inquiry, the website chat: Disenyo's, and each client's. */
export function handlerFromEnv(env: NodeJS.ProcessEnv = process.env): (request: Request) => Promise<Response> {
  return createInquiryHandler(depsFromEnv(env), clientFinder(env));
}

/** The Facebook Pages of clients that have one set up. */
function clientPages(env: NodeJS.ProcessEnv): Map<string, ClientPage> {
  const pages = new Map<string, ClientPage>();
  for (const client of loadClients().values()) {
    const pageId = env[clientEnvName(client.id, 'MESSENGER_PAGE_ID')];
    const pageAccessToken = env[clientEnvName(client.id, 'MESSENGER_PAGE_TOKEN')];
    if (!pageId || !pageAccessToken) continue;
    const deps = clientDepsFromEnv(client, env);
    pages.set(pageId, { conversation: createConversation(deps), business: deps.business!, pageAccessToken });
  }
  return pages;
}

/**
 * /api/messenger, the webhook for Disenyo's Facebook Page and each client's. `defer` keeps the
 * reply running after Meta gets its quick answer (Vercel waitUntil).
 */
export function messengerHandlerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  defer?: (work: Promise<unknown>) => void,
): (request: Request) => Promise<Response> {
  const missing = ['INQUIRY_MESSENGER_PAGE_TOKEN', 'INQUIRY_MESSENGER_APP_SECRET', 'INQUIRY_MESSENGER_VERIFY_TOKEN'].filter((k) => !env[k]);
  if (missing.length) console.warn(`[messenger] ${missing.join(', ')} not set: Messenger messages are refused.`);
  return createMessengerHandler({
    conversation: createConversation(depsFromEnv(env)),
    pages: clientPages(env),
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

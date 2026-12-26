# Disenyo Inquiry Assistant

An AI chat that answers questions about Disenyo Digitals and records qualified leads in HQ. It is part of the disenyodigitals.com site and deploys with it.

## How it works

A visitor clicks **Inquire with AI** on disenyodigitals.com (`inquire-widget.js`), or opens the chat from the Heyzine profile. The chat page at `/inquire/` sends each message to `POST /api/inquiry`, a Vercel function in the same project, which:

1. checks the origin, the input and the rate limits;
2. loads the session's earlier messages;
3. asks OpenAI (`gpt-6-luna`) for a reply plus the extracted lead fields, in one structured response;
4. decides the stage and score itself, using the "ready for consultation" rule;
5. saves the lead to `inquiry_leads` in HQ Supabase;
6. asks an interested customer for their contact details, one at a time (`server/contact.ts`);
7. alerts the team (email and/or Telegram) when a customer gives a phone or email, becomes ready, or asks for a person.

The browser never sees a key. The planning docs (PRD, security review, budget) are kept privately, outside this public repo.

## Where things are

```
inquire-widget.js            (site root) the "Inquire with AI" button and panel
inquire/                     (site root) the built chat page, served at /inquire/. Generated: don't edit
api/inquiry.ts               (site root) Vercel function entry point
inquiry-app/
  index.html, src/           chat page source (plain TypeScript + CSS)
  server/handler.ts          request flow: validate, limits, agent, save, alert
  server/agent.ts            OpenAI call (model, structured output, 25 s deadline)
  server/readiness.ts        ready rule, stage and score decisions, "delete my data"
  server/validate.ts         input and origin checks
  server/notifier.ts         email (Resend) and Telegram alerts (console in dev)
  server/stores/             memoryStore (dev/tests), supabaseStore (prod)
  knowledge/disenyo.md       what Disenyo's AI knows
  prompts/system.md          Disenyo's behaviour rules
  clients/                   one folder per client business: its settings and what its AI knows
  prompts/client.md          behaviour rules shared by all client bots
  server/business.ts         what the shared chat needs to know about a business
  server/disenyo.ts          Disenyo's fixed texts; server/clients.ts does the same from a client folder
  database/                  021_inquiry_leads.sql + checks, for Gab to run in HQ
  tests/                     Vitest tests + conversation-scripts.md (run by hand)
```

`/inquiry-app/...` is redirected away in `vercel.json`, so the source isn't served as files.

## Run locally

```bash
cd inquiry-app
npm install
cp .env.example .env.local   # fill in OPENAI_API_KEY at minimum
npm run dev                  # http://localhost:5173/inquire/ , serves the page and /api/inquiry
npm test                     # unit tests (no keys needed)
```

Without Supabase settings, leads are kept in memory and lost on restart. Without Telegram settings, alerts print in the terminal.

## Change the chat page

Edit `inquiry-app/src/` or `inquiry-app/index.html`, then rebuild and commit the result in `inquire/`:

```bash
cd inquiry-app
npm run build    # type check + build into ../inquire
```

The site has no build step on Vercel, so the built `inquire/` folder is what goes live.

## Edit what the AI knows

1. Change `knowledge/disenyo.md`. Fill in every `[TEAM TO FILL]` before launch. Until then, the assistant treats those items as unknown and offers a consultation.
2. Run the scripts in `tests/conversation-scripts.md`.
3. Commit and push. No rebuild needed: the function reads the file on each cold start.

To change behaviour (tone, question order, handoff rules), edit `prompts/system.md`.

## Environment variables (Vercel project for disenyodigitals.com)

The names start with `INQUIRY_` so they can't be confused with the PayMongo registration settings (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`), which point at a different database. `RESEND_API_KEY` keeps its standard name because the Vercel Resend integration sets it.

Alerts go to every channel that is set up: email, Telegram, or both. With neither, they only appear in the Vercel function logs.

| Name | Purpose |
| --- | --- |
| `OPENAI_API_KEY` | OpenAI key (platform.openai.com), ideally in its own `disenyo-inquiry` project so its costs are separate |
| `INQUIRY_OPENAI_MODEL` | Optional. Default `gpt-6-luna` |
| `INQUIRY_SUPABASE_URL` | HQ Supabase project URL |
| `INQUIRY_SUPABASE_ANON_KEY` | HQ's public anon key. After migration 021 it can call the three inquiry functions. |
| `RESEND_API_KEY` | Email alerts. Set automatically by linking the team's Resend account (Vercel → Integrations → Resend). |
| `INQUIRY_ALERT_EMAIL_TO` | Who gets alert emails, comma-separated, e.g. `info@destinevents.biz` |
| `INQUIRY_ALERT_EMAIL_FROM` | Optional. Default `Disenyo AI Inquiries <alerts@disenyodigitals.com>` (disenyodigitals.com is verified in Resend) |
| `INQUIRY_TELEGRAM_BOT_TOKEN` | Optional Telegram alerts: from @BotFather |
| `INQUIRY_TELEGRAM_CHAT_ID` | Optional: the team group's chat id |
| `INQUIRY_ALLOWED_ORIGINS` | `https://disenyodigitals.com,https://www.disenyodigitals.com`. Empty means localhost only. |
| `INQUIRY_IP_HASH_SALT` | Any long random string. IPs are stored only as salted hashes. |
| `INQUIRY_MESSENGER_PAGE_TOKEN` | Messenger: the Facebook Page access token (Meta app → Messenger → API settings) |
| `INQUIRY_MESSENGER_APP_SECRET` | Messenger: the Meta app's App Secret (App settings → Basic). Used to check every webhook call really comes from Meta. |
| `INQUIRY_MESSENGER_VERIFY_TOKEN` | Messenger: any word you choose; type the same in the Meta webhook settings |
| `INQUIRY_MESSENGER_GRAPH_VERSION` | Optional. Default `v23.0` |
| `INQUIRY_SHEETS_ID` | Optional Google Sheets lead sync: the id in the sheet's URL (`docs.google.com/spreadsheets/d/<id>/edit`) |
| `INQUIRY_SHEETS_TAB` | Optional. The tab to write to. Default `Leads` |
| `INQUIRY_GOOGLE_SA_EMAIL` | The service account's email (`…@….iam.gserviceaccount.com`) |
| `INQUIRY_GOOGLE_SA_KEY` | The service account's `private_key` from its JSON key file (newlines may be written as `\n`) |

## Bots for client businesses

The same chat can answer for other businesses, on their website, by link, or on their Facebook Page. Adding one is adding a folder: see [clients/README.md](clients/README.md). Without `?client=`, everything is Disenyo's own bot, as before.

## Plans and free trial (ai-assistant.html)

The plans page's "Start free trial" buttons open this chat with the plan already chosen (`data-inquire="trial-growth"`). The bot asks for their details and emails the team a lead whose service is "AI Assistant free trial: Growth plan". Business starts with a consultation on Calendly instead. Setting up the bot, ending the trial after 72 hours or 100 replies, and billing are all done by the team: nothing counts or stops them yet.

To change a price, change it in both `ai-assistant.html` (the `data-` numbers and the text) and `knowledge/disenyo.md`, so the page and the bot agree. The homepage names the lowest paid one ("from ₱1,500"). Starter is the free 3-day trial, so its price and setup are 0 on the page and "Free" in the text. `npm test` checks that all three match. The trial length is `TRIAL_DAYS` in `server/actions.ts`.

## Google Sheets lead sync

Every saved lead is also written to a Google Sheet, one row per lead, updated in place: Lead ID, Updated (Manila time), Channel, Stage, Score, Name, Business, Phone, Email, Prefers, Location, Service, Needs, Budget, Timeline, Business type and Summary. Chats with nothing to show yet (no summary, no details) are skipped. Values are written as plain text (`RAW`), so nothing a prospect types runs as a formula. If the sheet is slow or down, the chat still answers and the error goes to the Vercel logs; the lead is written again the next time it changes.

Set up (once):

1. In Google Cloud Console, create a project (or use one), enable the **Google Sheets API**, and create a **service account**. Under the account's **Keys**, add a JSON key and download it.
2. Create the Google Sheet with a tab named `Leads` (or set `INQUIRY_SHEETS_TAB`). Leave it empty: the header row is added with the first lead.
3. **Share** the sheet with the service account's email as **Editor**.
4. Add `INQUIRY_SHEETS_ID`, `INQUIRY_GOOGLE_SA_EMAIL` and `INQUIRY_GOOGLE_SA_KEY` (the JSON file's `client_email` and `private_key`) to the Vercel project, then redeploy.

Don't delete or reorder column A (Lead ID): it's how a lead finds its row. Sorting whole rows is fine. The sheet holds contact details, so share it only with people who handle leads, and when someone asks to delete their data, delete their row here too.

## Facebook Messenger

The same assistant answers messages sent to the Disenyo Facebook Page, through `api/messenger.ts` (`server/messenger.ts`).

- **Webhook:** callback URL `https://disenyodigitals.com/api/messenger`, verify token = `INQUIRY_MESSENGER_VERIFY_TOKEN`, subscribe to `messages` and `messaging_postbacks`. Every call is checked against the App Secret (`X-Hub-Signature-256`); anything else is refused.
- Meta wants an answer within 5 seconds, so the webhook answers at once and sends the reply in the background (Vercel `waitUntil`), with a typing indicator meanwhile.
- **Says it's an AI:** the first reply in a new chat starts with "Hi there! I'm Disenyo's AI assistant 😊" ("Hi hi! Ako ang AI assistant ng Disenyo 😊" when the first message has Tagalog in it), because Messenger has no opening message like the website.
- **The customer's name:** when a new chat starts, the bot asks Facebook for the person's first and last name (User Profile API, Page token) and saves it on the lead, so alerts and the leads sheet show it. A name they type later wins. If Facebook won't share it (for example before App Review approves profile access), the name stays empty and the chat goes on as usual. It is deleted with the lead on "delete my data".
- Same replies as the website: links become buttons (3 per message, titles shortened to Messenger's 20 characters), quick-reply chips become Messenger quick replies, and the "type of business" dropdown becomes quick replies.
- **"Talk to a person"** in Messenger: the bot says a team member will reply there, emails the team an alert (reply in the Page inbox / Meta Business Suite), and stays quiet in that chat for 24 hours so it doesn't talk over staff. Messages during that time are still saved. Typing exactly **bot on** in the chat switches the bot back on at once (handy for testing); a later "Talk to a person" hands over again.
- Chats are saved in `inquiry_leads` with source `messenger`, one session per Messenger user. Photos and stickers get "please type your question".
- Until the Meta app passes App Review for `pages_messaging`, only people with a role on the app (admins, developers, testers) get replies.

## Deploy

1. Gab runs `database/migrations/021_inquiry_leads.sql`, then `database/tests/021_checks.sql`, in the HQ Supabase SQL Editor.
2. Link the team's Resend account to the Vercel project (this sets `RESEND_API_KEY`) and set `INQUIRY_ALERT_EMAIL_TO`. Telegram is optional.
3. Create the OpenAI key, add credit and set a monthly budget.
4. Add the environment variables above to the disenyodigitals.com Vercel project.
5. Push to `main`. Vercel deploys the site, `/inquire/` and `/api/inquiry` together.
6. Run the conversation scripts against `https://disenyodigitals.com/inquire/`.
7. Optional: add the Heyzine link (`https://disenyodigitals.com/inquire/?source=heyzine`) and the iframe interaction.

`vercel.json` sets the function to 256 MB and 60 s (OpenAI gets at most 25 s of that, so a slow answer still ends in a saved message), bundles `prompts/` and `knowledge/`, and lets only this site and Heyzine frame the chat page.

## Demos, booking and leads

- **Brochure, demos and booking are handled in code** (`server/actions.ts`), not by the AI, so the links are always right: "Browse service brochure" opens the Heyzine flip-book; "demo", "sample work", "portfolio" and "Watch demo" show the All Services demo; "Specific business demo" lists the Inventory, Café, Payroll, Clinic and Staycation demos plus "Others" (Calendly).
- **Type of business:** the AI no longer asks for industry or location. Once someone asks about a service, the page shows a "What type of business is this for?" dropdown (with "Others" to type it in). The choice is saved as the lead's industry and answered with the closest demo and the booking link.
- **"Talk to a person"** (chip and header button) shows Call/text and Viber (0906 571 3298), WhatsApp (+61 422 770 601) and Messenger (disenyodigitals). **"Book a call"** opens Calendly (https://calendly.com/disenyodigitalsdemo).
- **Contact details** (`server/contact.ts`, website and Messenger): once someone is interested in a service, the chat asks for their name, business name (optional), mobile number and email, one at a time, in Taglish or English to match them. It asks after they pick their type of business, or on their next service question, at most once per chat, and not when they want a person, have a complaint or already gave a phone or email. "Skip" skips one, "No thanks" ends it, and asking something else just gets answered. Typing everything in one message works too, and in Messenger the Facebook name is used. Each answer is saved straight away; the team gets one email when it ends, with the customer's address as Reply-To, so replying to the alert emails the customer. The chat only says the team was told when that email really went out.
- The clinic, café/inventory and payroll videos are hosted on the site (`demos/`); All Services and Staycation are on Google Drive and must stay shared as "Anyone with the link can view".
- To add a demo, add it to `DEMOS` in `server/actions.ts` and to `quickAnswer`, then run `npm test` and `npm run build`.
- Every conversation is still saved in `inquiry_leads` in the HQ Supabase project. Only HQ admins can read them.
- Alert emails (and Telegram, if set up) go out when a customer gives their contact details, finishes the "Get a quote" questionnaire, is ready with a phone or email given, or types "delete my data". Asking for a person in Messenger always sends one, even after an earlier alert, because the bot goes quiet there. If someone gives a number and then closes the chat before the next question, no email goes out, but the number is on the lead (HQ and the Google Sheet). Bookings come by email from Calendly instead.
- Alert emails come from `alerts@disenyodigitals.com`. When the prospect gave an email, it is the Reply-To, so the team can answer with Reply.
- To export leads, open the table view in Supabase and download a CSV.

## Costs and limits

- Model: `gpt-6-luna` (US$0.10 / $0.50 per million input / output tokens, about ₱0.30 per conversation), with reasoning off and at most 800 output tokens. OpenAI caches the repeated rules and knowledge base automatically. Responses are sent with `store: false`, so OpenAI doesn't keep the chats.
- Limits: 20 messages per session, 30 per IP per hour, 2,000 characters per message. A Messenger chat never ends (one per person), so there the 20 counts only the last 24 hours, and only the latest 40 messages are kept (HQ refuses more than 60 per chat).
- Set a monthly budget in the OpenAI dashboard.

## Privacy

- The consent line ("Disenyo Digitals will use your name and contact details only to respond to this inquiry...") is shown once, when contact details are first asked for or given. `consent_at` is recorded when contact details are given after the line was shown.
- Retention: 12 months (a placeholder for Jenn to confirm).
- Deletion: when a prospect types "delete my data", the team gets an alert email (and Telegram, if set up), and an admin deletes the row in Supabase. The chat only says the team was told if that alert was actually delivered; otherwise it asks the prospect to email info@destinevents.biz.

# Client bots

Each folder here is one client's bot. It uses the same chat as Disenyo's (language, contact questions, limits, hand-over, alerts), with its own name, colour, prices and rules. `sample-salon` and `sample-cafe` are made-up businesses to show clients:

- https://disenyodigitals.com/inquire/?client=sample-salon
- https://disenyodigitals.com/inquire/?client=sample-cafe

**This repo is public.** Put only what the business tells its customers in these files. Alert addresses, Page tokens and sheet ids go in Vercel.

## Add a client

1. Copy `_template` to a new folder named after the client: small letters, numbers and `-` only, for example `ganda-salon`. The name becomes part of its link and settings, so don't change it later.
2. Fill in `business.json` and `knowledge.md` from the client's questionnaire.
3. Run `npm test` in `inquiry-app/`. It names the file and field of any mistake. A folder with a mistake is left out on the live site; the other bots keep working.
4. Try it: `npm run dev`, then http://localhost:5173/inquire/?client=ganda-salon. Use the client's most common questions, in Taglish and in English.
5. Add its settings in Vercel (below), push to `main`, and test the live link.

## business.json

| Setting | What it is |
| --- | --- |
| `name`, `shortName` | Full name, and what people call it |
| `type` | Finishes "a …": "dental clinic in Baguio City" |
| `tagline`, `color` | Under the name in the header, and the header colour. Pick a dark one: the text on it is light |
| `opening`, `buttons` | First message, and up to 4 buttons under it. The bot answers them from `knowledge.md` |
| `nextStep` | What the bot leads to: `button`, `goal`, what to `ask` first (in order), and who does the `confirmation`. The bot never confirms anything itself |
| `askFor` | Contact details to ask for, in order: `name`, `business_name`, `phone`, `email` |
| `contact` | `email` (required), `phone` as `0917 123 4567`, `viber: true` if that number has Viber, `messenger` (the Page username) |
| `links` | Optional `booking` and `menu` pages, shown as buttons |
| `rules` | Anything special: "Never quote a price for bridal packages; the team does that" |
| `demo` | `true` only for made-up businesses: says it is a demo, and never alerts anyone |

`nextStep` by type of business:

| Business | `goal` | `ask` |
| --- | --- | --- |
| Salon, spa, clinic | request an appointment | service; day and time |
| Restaurant, café, bakery | place an order or reserve a table | table or order; items or number of people; day and time |
| Resort, staycation | request a booking | dates; number of guests; room |
| Online shop, retail | place an order | item, size and colour; how many; delivery area |
| Real estate, contractor, repair | request a quote or a visit | what they need; location; timeline |
| School, training center | inquire or enroll | course; schedule |

Clinics: the bot never gives medical advice (that rule is built in). Add their own limits under `rules`.

## Settings in Vercel

`GANDA_SALON` is the folder name in capitals, with `_` for `-`. All are optional.

| Name | What it does |
| --- | --- |
| `INQUIRY_CLIENT_GANDA_SALON_ALERT_EMAIL_TO` | Who gets this client's lead emails, comma-separated. Without it, nobody is emailed, and the bot asks the customer to email the business instead |
| `INQUIRY_CLIENT_GANDA_SALON_SHEETS_ID` | The client's own Google Sheet, shared with the same service account as Disenyo's (see the main README). Tab name in `…_SHEETS_TAB`, default `Leads` |
| `INQUIRY_CLIENT_GANDA_SALON_MESSENGER_PAGE_ID` and `…_MESSENGER_PAGE_TOKEN` | Its Facebook Page. Needs Meta's approval for other businesses' Pages, and the Page subscribed to the app's webhook |

## Put it on the client's website

The client, or whoever looks after their website, pastes this before `</body>`:

```html
<script src="https://disenyodigitals.com/inquire-widget.js" data-client="ganda-salon"
  data-name="Ganda Salon" data-color="#7a3b52" data-button="Chat with us" defer></script>
```

Without a website, share the link itself: `https://disenyodigitals.com/inquire/?client=ganda-salon`.

## Good to know

- Each client's chats and leads are separate, and nothing goes to Disenyo's alerts or sheet. They are all stored in the same HQ table (`inquiry_leads`), with the client's name in front of the summary. Say so in the agreement with the client: Disenyo keeps their customers' data for them (RA 10173).
- The limits per person are the same as Disenyo's: 20 messages per chat, 30 an hour. There is no monthly limit per client yet.
- To stop a client's bot, delete its folder and push. Their page then says the chat isn't available.

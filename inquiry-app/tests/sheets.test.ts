import { generateKeyPairSync, createVerify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { depsFromEnv } from '../server/fromEnv.js';
import { createConversation } from '../server/handler.js';
import { GoogleSheetsLeadSink, leadRow, SHEET_HEADERS, SHEETS_TIMEOUT_MS } from '../server/sheets.js';
import { MemoryStore } from '../server/stores/memoryStore.js';
import { emptyFields, type AgentResult, type LeadSink, type LeadUpdate } from '../server/types.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SA_EMAIL = 'bot@disenyo.iam.gserviceaccount.com';
const SHEET = 'sheet-123';

function lead(overrides: Partial<LeadUpdate> = {}): LeadUpdate {
  return {
    sessionId: 'a1b2c3d4-0000-4000-8000-000000000001',
    source: 'messenger',
    stage: 'qualifying',
    score: 3,
    summary: 'Café owner in Baguio wants an inventory system.',
    fields: { ...emptyFields(), name: 'Maria', phone: '0917 123 4567', service_type: 'Inventory Management', budget_range: '₱30–50k' },
    messages: [],
    consentAt: null,
    alertedAt: null,
    ipHash: null,
    ...overrides,
  };
}

/** A fake Google: the token endpoint plus a sheet whose column A holds `ids`. */
function fakeGoogle(ids: string[] = []) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const raw = init?.body ? String(init.body) : '';
    calls.push({ url: u, method, body: raw && u.includes('sheets.googleapis.com') ? JSON.parse(raw) : raw });
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.token', expires_in: 3600 }), { status: 200 });
    }
    if (method === 'GET') {
      return new Response(JSON.stringify({ values: ids.map((id) => [id]) }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  const sink = new GoogleSheetsLeadSink(
    { serviceAccountEmail: SA_EMAIL, privateKey: PEM, spreadsheetId: SHEET, tab: 'Leads' },
    fetchImpl as unknown as typeof fetch,
    () => new Date('2026-12-19T02:30:00Z'),
  );
  const sheetCalls = () => calls.filter((c) => c.url.includes('sheets.googleapis.com'));
  return { sink, calls, sheetCalls };
}

describe('Google Sheets lead sync: the row', () => {
  it('puts the lead in the header column order, with the time in Manila', () => {
    const row = leadRow(lead(), new Date('2026-12-19T02:30:00Z'));
    expect(row).toHaveLength(SHEET_HEADERS.length);
    const cell = (h: (typeof SHEET_HEADERS)[number]) => row[SHEET_HEADERS.indexOf(h)];
    expect(cell('Lead ID')).toBe('a1b2c3d4-0000-4000-8000-000000000001');
    expect(cell('Updated')).toBe('2026-12-19 10:30');
    expect(cell('Channel')).toBe('messenger');
    expect(cell('Name')).toBe('Maria');
    expect(cell('Phone')).toBe('0917 123 4567');
    expect(cell('Service')).toBe('Inventory Management');
    expect(cell('Email')).toBe('');
  });
});

describe('Google Sheets lead sync: writing', () => {
  it('signs in as the service account with a signed token', async () => {
    const { sink, calls } = fakeGoogle();
    await sink.sync(lead());
    const token = calls.find((c) => c.url === 'https://oauth2.googleapis.com/token')!;
    const assertion = new URLSearchParams(String(token.body)).get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString());
    expect(payload).toMatchObject({ iss: SA_EMAIL, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token' });
    const ok = createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature!, 'base64url'));
    expect(ok).toBe(true);
  });

  it('writes the header row and the lead into an empty sheet', async () => {
    const { sink, sheetCalls } = fakeGoogle([]);
    await sink.sync(lead());
    const append = sheetCalls().find((c) => c.method === 'POST')!;
    expect(append.url).toContain(`/spreadsheets/${SHEET}/values/`);
    expect(append.url).toContain(':append');
    expect(append.url).toContain('valueInputOption=RAW');
    expect((append.body as { values: string[][] }).values).toEqual([[...SHEET_HEADERS], leadRow(lead(), new Date('2026-12-19T02:30:00Z'))]);
  });

  it('adds a new lead under the existing rows', async () => {
    const { sink, sheetCalls } = fakeGoogle(['Lead ID', 'other-lead']);
    await sink.sync(lead());
    const append = sheetCalls().find((c) => c.method === 'POST')!;
    expect((append.body as { values: string[][] }).values).toHaveLength(1);
  });

  it('updates the same row when the lead is already in the sheet', async () => {
    const { sink, sheetCalls } = fakeGoogle(['Lead ID', 'other-lead', 'a1b2c3d4-0000-4000-8000-000000000001']);
    await sink.sync(lead({ score: 5 }));
    const put = sheetCalls().find((c) => c.method === 'PUT')!;
    expect(decodeURIComponent(put.url)).toContain("'Leads'!A3:");
    expect(put.url).toContain('valueInputOption=RAW');
    expect(sheetCalls().some((c) => c.method === 'POST')).toBe(false);
  });

  it('writes text as typed, never as a formula', async () => {
    const { sink, sheetCalls } = fakeGoogle([]);
    await sink.sync(lead({ fields: { ...emptyFields(), name: '=IMPORTXML("http://evil")' } }));
    const append = sheetCalls().find((c) => c.method === 'POST')!;
    expect(append.url).toContain('valueInputOption=RAW');
  });

  it('skips writing when nothing about the lead changed', async () => {
    const { sink, sheetCalls } = fakeGoogle([]);
    await sink.sync(lead());
    const writes = () => sheetCalls().filter((c) => c.method !== 'GET').length;
    const first = writes();
    await sink.sync(lead({ alertedAt: '2026-12-19T02:31:00Z', messages: [{ role: 'user', content: 'hi', at: 'x' }] }));
    expect(writes()).toBe(first);
  });

  it('skips a chat with nothing to show yet', async () => {
    const { sink, calls } = fakeGoogle([]);
    await sink.sync(lead({ summary: null, fields: emptyFields(), score: null }));
    expect(calls).toHaveLength(0);
  });

  it('reuses the sign-in token for the next leads', async () => {
    const { sink, calls } = fakeGoogle([]);
    await sink.sync(lead());
    await sink.sync(lead({ sessionId: 'a1b2c3d4-0000-4000-8000-000000000002' }));
    expect(calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token')).toHaveLength(1);
  });

  it('throws when Google refuses, so the bot can log it', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('oauth2') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 }) : new Response('nope', { status: 403 }),
    );
    const sink = new GoogleSheetsLeadSink({ serviceAccountEmail: SA_EMAIL, privateKey: PEM, spreadsheetId: SHEET, tab: 'Leads' }, fetchImpl as unknown as typeof fetch);
    await expect(sink.sync(lead())).rejects.toThrow(/403/);
    // The same lead isn't retried in the same request (time budget); a change tries again.
    const before = fetchImpl.mock.calls.length;
    await sink.sync(lead({ alertedAt: '2026-12-19T02:31:00Z' }));
    expect(fetchImpl.mock.calls.length).toBe(before);
    await expect(sink.sync(lead({ score: 5 }))).rejects.toThrow(/403/);
  });
});

describe('Google Sheets lead sync: in the chat', () => {
  function aiResult(): AgentResult {
    return {
      reply: 'Our inventory system starts at ₱30,000.',
      quickReplies: [],
      fields: { ...emptyFields(), service_type: 'Inventory Management' },
      score: 2,
      summary: 'Asked about inventory.',
      stage: 'qualifying',
      requestedHuman: false,
      requestedCall: false,
      wantsDemo: false,
      handoffReason: null,
      askingForContact: false,
    };
  }

  function conversation(leadSink: LeadSink) {
    const log = { error: vi.fn(), warn: vi.fn() };
    const c = createConversation({
      store: new MemoryStore(),
      agent: { respond: vi.fn(async () => aiResult()) },
      notifier: { send: vi.fn(async () => undefined) },
      leadSink,
      log,
      config: { allowedOrigins: [], ipHashSalt: 'salt' },
    });
    return { c, log };
  }

  const input = { sessionId: 'a1b2c3d4-0000-4000-8000-000000000009', message: 'How much is an inventory system?', source: 'website' as const, rateKey: '1.2.3.4' };

  it('sends each saved lead to the sheet', async () => {
    const sync = vi.fn(async () => undefined);
    const { c } = conversation({ sync });
    await c.reply(input);
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ sessionId: input.sessionId, summary: 'Asked about inventory.' }));
  });

  it('still answers when the sheet fails, and logs the error', async () => {
    const { c, log } = conversation({ sync: vi.fn(async () => Promise.reject(new Error('sheet down'))) });
    const result = await c.reply(input);
    expect(result.status).toBe(200);
    expect(log.error).toHaveBeenCalledWith('[inquiry] Google Sheets sync failed', input.sessionId, expect.any(Error));
  });
});

describe('Google Sheets lead sync: settings', () => {
  it('is on only when the sheet and the service account are set', () => {
    expect(depsFromEnv({}).leadSink).toBeUndefined();
    const deps = depsFromEnv({
      INQUIRY_SHEETS_ID: SHEET,
      INQUIRY_GOOGLE_SA_EMAIL: SA_EMAIL,
      INQUIRY_GOOGLE_SA_KEY: PEM.replace(/\n/g, '\\n'),
    });
    expect(deps.leadSink).toBeInstanceOf(GoogleSheetsLeadSink);
  });

  it('fits a whole sync in a few seconds', () => {
    expect(SHEETS_TIMEOUT_MS).toBeLessThanOrEqual(4000);
  });
});

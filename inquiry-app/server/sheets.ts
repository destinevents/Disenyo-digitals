// Google Sheets lead sync: every saved lead becomes one row in a Google Sheet, updated in place,
// so the team (or a client) can see leads without opening Supabase.
//
// Signs in as a Google service account (no extra packages: a JWT signed with node:crypto), finds
// the lead's row by its Lead ID in column A, then updates that row or adds a new one. Values are
// written with valueInputOption=RAW, so text a prospect typed is never run as a formula.
import { createSign } from 'node:crypto';
import type { LeadSink, LeadUpdate } from './types.js';

type FetchLike = typeof fetch;

/** The whole sync (sign-in, find the row, write it) must finish within this. */
export const SHEETS_TIMEOUT_MS = 4000;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const API = 'https://sheets.googleapis.com/v4/spreadsheets';

export const SHEET_HEADERS = [
  'Lead ID',
  'Updated',
  'Channel',
  'Stage',
  'Score',
  'Name',
  'Business',
  'Phone',
  'Email',
  'Prefers',
  'Location',
  'Service',
  'Needs',
  'Budget',
  'Timeline',
  'Business type',
  'Summary',
] as const;

export interface SheetsConfig {
  serviceAccountEmail: string;
  /** The service account's private key (PEM). */
  privateKey: string;
  /** The id in the sheet's URL: docs.google.com/spreadsheets/d/<id>/edit */
  spreadsheetId: string;
  /** The tab name. Default "Leads". */
  tab?: string;
}

/** Last column letter for the header width (17 columns: Q). */
const LAST_COLUMN = String.fromCharCode('A'.charCodeAt(0) + SHEET_HEADERS.length - 1);

const manila = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function manilaTime(date: Date): string {
  const p = Object.fromEntries(manila.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** One sheet row for a lead, in SHEET_HEADERS order. Empty cells for unknown values. */
export function leadRow(lead: LeadUpdate, now: Date): string[] {
  const f = lead.fields;
  const s = (v: string | number | null | undefined) => (v === null || v === undefined ? '' : String(v));
  return [
    lead.sessionId,
    manilaTime(now),
    lead.source,
    lead.stage,
    s(lead.score),
    s(f.name),
    s(f.business_name),
    s(f.phone),
    s(f.email),
    s(f.preferred_channel),
    s(f.location),
    s(f.service_type),
    s(f.requirements),
    s(f.budget_range),
    s(f.timeline),
    s(f.industry),
    s(lead.summary),
  ];
}

function hasSomethingToShow(lead: LeadUpdate): boolean {
  if (lead.summary?.trim()) return true;
  return Object.values(lead.fields).some((v) => v !== null && v !== '');
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

export class GoogleSheetsLeadSink implements LeadSink {
  private token: { value: string; expiresAt: number } | null = null;
  /** What was last written per lead, so an unchanged lead isn't written again (per instance). */
  private readonly written = new Map<string, string>();
  private readonly tab: string;

  constructor(
    private readonly config: SheetsConfig,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.tab = config.tab || 'Leads';
  }

  async sync(lead: LeadUpdate): Promise<void> {
    if (!hasSomethingToShow(lead)) return;
    const row = leadRow(lead, this.now());
    // Everything but the "Updated" time: a new time alone is no reason to write.
    const signature = JSON.stringify([row[0], ...row.slice(2)]);
    if (this.written.get(lead.sessionId) === signature) return;
    // Marked before writing: the same lead is tried once per change, so a slow or failing sheet
    // costs one SHEETS_TIMEOUT_MS per request at most. The next change to the lead tries again.
    this.written.set(lead.sessionId, signature);
    if (this.written.size > 500) this.written.delete(this.written.keys().next().value!);

    const signal = AbortSignal.timeout(SHEETS_TIMEOUT_MS);
    const token = await this.accessToken(signal);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const range = (r: string) => encodeURIComponent(`'${this.tab.replace(/'/g, "''")}'!${r}`);
    const sheet = `${API}/${encodeURIComponent(this.config.spreadsheetId)}/values`;

    // Find the lead's row by its id in column A. Rows the team sorted keep their id with them.
    const found = await this.call(`${sheet}/${range('A:A')}`, { headers, signal });
    const ids = ((found.values as string[][] | undefined) ?? []).map((r) => r[0]);
    const index = ids.indexOf(lead.sessionId);

    if (index >= 0) {
      const n = index + 1;
      await this.call(`${sheet}/${range(`A${n}:${LAST_COLUMN}${n}`)}?valueInputOption=RAW`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ values: [row] }),
        signal,
      });
    } else {
      const values = ids.length === 0 ? [[...SHEET_HEADERS], row] : [row];
      await this.call(`${sheet}/${range('A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ values }),
        signal,
      });
    }
  }

  private async call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(url, init);
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Google Sheets request failed: ${response.status} ${detail.slice(0, 200)}`);
    }
    return (await response.json().catch(() => ({}))) as Record<string, unknown>;
  }

  /** A service-account access token, reused until a minute before it expires. */
  private async accessToken(signal: AbortSignal): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.token && this.token.expiresAt - 60_000 > nowMs) return this.token.value;

    const iat = Math.floor(nowMs / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({ iss: this.config.serviceAccountEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }));
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(this.config.privateKey).toString('base64url');

    const response = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }).toString(),
      signal,
    });
    if (!response.ok) {
      // Never log the assertion: it is a signed credential.
      throw new Error(`Google sign-in failed: ${response.status}`);
    }
    const body = (await response.json()) as { access_token: string; expires_in?: number };
    this.token = { value: body.access_token, expiresAt: nowMs + (body.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }
}

/** The private key as pasted into Vercel, where newlines are often stored as "\n". */
export function parsePrivateKey(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

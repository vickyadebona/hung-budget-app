import crypto from 'node:crypto';
import { env } from './auth';
import { db, getMeta, inDemo, type Sql } from './db';
import { decrypt, encrypt, keyFromHex } from './secrets';
import { deleteTransactions, upsertTransactions } from './txn-store';
import { cleanAprs } from './cards';

/** Talks to Plaid's REST API directly (plain JSON over HTTPS), so there is no SDK to keep up to date. */

export type PlaidEnv = 'sandbox' | 'production';

export class PlaidError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status: number) {
    super(code && code !== 'UNKNOWN' && !['NOT_CONFIGURED', 'SLOT_CAP', 'LINK_BUSY', 'NOT_FOUND', 'NOT_SANDBOX', 'SYNC_RETRY'].includes(code) ? `${message} (${code})` : message);
    this.code = code;
    this.status = status;
  }
}

export function plaidEnv(): PlaidEnv {
  return env('PLAID_ENV') === 'production' ? 'production' : 'sandbox';
}

export function plaidConfigured(): boolean {
  return Boolean(env('PLAID_CLIENT_ID') && env('PLAID_SECRET'));
}

export function itemCap(): number {
  const n = Number.parseInt(env('PLAID_ITEM_CAP') || '10', 10);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

async function plaid<T = any>(path: string, body: Record<string, unknown>): Promise<T> {
  if (inDemo()) throw new PlaidError('This is the demo, with made-up data. Sign in to link a bank.', 'DEMO', 400);
  if (!plaidConfigured()) throw new PlaidError('Plaid keys are not set. Add PLAID_CLIENT_ID and PLAID_SECRET to .env.', 'NOT_CONFIGURED', 500);
  const res = await fetch(`https://${plaidEnv()}.plaid.com${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env('PLAID_CLIENT_ID'), secret: env('PLAID_SECRET'), ...body }),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    // Never log the request body: it holds the secret and access tokens. Codes and ids only.
    console.error('[plaid]', JSON.stringify({
      endpoint: path, env: plaidEnv(), status: res.status, error_type: data.error_type, error_code: data.error_code,
      error_message: data.error_message, display_message: data.display_message, request_id: data.request_id,
    }));
    throw new PlaidError(data.error_message || `Plaid request failed (${res.status})`, data.error_code || 'UNKNOWN', res.status);
  }
  return data as T;
}

function tokenKey(): Buffer {
  const hex = env('TOKEN_KEY');
  if (hex) return keyFromHex(hex);
  if (plaidEnv() === 'sandbox') return crypto.createHash('sha256').update('sandbox-only-key').digest(); // fake banks only
  throw new Error('TOKEN_KEY is not set. It is required before linking real banks (run: openssl rand -hex 32).');
}

/* ---------- slots: the Trial plan allows a fixed number of real logins, ever (PLAID_ITEM_CAP) ---------- */

const SLOTS_KEY = 'production_slots_used';

export async function slotsUsed(sql: Sql): Promise<number> {
  return Number.parseInt((await getMeta(sql, SLOTS_KEY)) ?? '0', 10) || 0;
}

/** Adds one used slot in a single statement, so two links finishing together both count. */
async function addSlot(sql: Sql): Promise<void> {
  await sql.query(
    `INSERT INTO meta (key, value) VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE SET value = ((COALESCE(NULLIF(meta.value, ''), '0'))::int + 1)::text`,
    [SLOTS_KEY],
  );
}

/*
 * Only one new real-bank link may be open at a time. Without this, you could both open the bank picker
 * with one slot left, both finish, and use a slot beyond the cap (Plaid counts it the moment the bank links).
 * The hold is "<time>|<email>"; it lapses after LINK_HOLD_MINUTES, and the same person may take it again.
 */
const HOLD_KEY = 'new_link_hold';
const LINK_HOLD_MINUTES = 30;

async function takeLinkHold(sql: Sql, email: string): Promise<boolean> {
  const now = new Date();
  const stale = new Date(now.getTime() - LINK_HOLD_MINUTES * 60000).toISOString();
  const who = email.toLowerCase();
  const r = await sql.query(
    `INSERT INTO meta (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
     WHERE split_part(meta.value, '|', 1) < $3 OR split_part(meta.value, '|', 2) = $4
     RETURNING key`,
    [HOLD_KEY, `${now.toISOString()}|${who}`, stale, who],
  );
  return r.rows.length > 0;
}

/** Lets the other person link a bank again: after a link finishes, or the picker was closed. */
export async function releaseLinkHold(email: string): Promise<void> {
  const sql = await db();
  await sql.query(`DELETE FROM meta WHERE key = $1 AND split_part(value, '|', 2) = $2`, [HOLD_KEY, email.toLowerCase()]);
}

/* ---------- linking ---------- */

/** Stable, non-identifying id for Plaid (they ask us not to send emails here). */
const clientUserId = (email: string) => crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 32);

/**
 * A link token opens Plaid's bank picker. With itemId it reopens an existing login instead (uses no slot):
 * to repair it, or with consent='liabilities' to ask permission for card due dates.
 */
export async function createLinkToken(email: string, itemId?: string, consent?: 'liabilities'): Promise<string> {
  const sql = await db();
  const base: Record<string, unknown> = {
    user: { client_user_id: clientUserId(email) },
    client_name: 'Budget',
    language: 'en',
    country_codes: ['US'],
  };
  const redirect = env('PLAID_REDIRECT_URI');
  if (redirect) base.redirect_uri = redirect;

  if (itemId) {
    const r = await sql.query('SELECT token_enc FROM items WHERE id = $1', [itemId]);
    if (!r.rows[0]) throw new PlaidError('That bank login was not found.', 'NOT_FOUND', 404);
    base.access_token = decrypt(r.rows[0].token_enc, tokenKey());
    if (consent === 'liabilities') base.additional_consented_products = ['liabilities'];
  } else {
    if (plaidEnv() === 'production') {
      tokenKey(); // fail before the bank login, not after
      if (!(await takeLinkHold(sql, email))) {
        throw new PlaidError('The other person is linking a bank right now. Try again when they are done (or in 30 minutes).', 'LINK_BUSY', 409);
      }
      if ((await slotsUsed(sql)) >= itemCap()) {
        await releaseLinkHold(email);
        throw new PlaidError(`All ${itemCap()} bank logins on the free plan are used.`, 'SLOT_CAP', 409);
      }
    }
    base.products = ['transactions'];
    // Card due dates and minimum payments, where the bank offers them. Optional, so banks without it still link.
    base.optional_products = ['liabilities'];
    base.transactions = { days_requested: 730 }; // two years, so yearly renewals show up
  }
  const { link_token } = await plaid<{ link_token: string }>('/link/token/create', base);
  return link_token;
}

/** Finish linking: trade the one-time public token for a long-lived access token and store it encrypted. */
export async function exchangePublicToken(email: string, publicToken: string, hintName?: string): Promise<string> {
  const sql = await db();
  const { access_token, item_id } = await plaid<{ access_token: string; item_id: string }>('/item/public_token/exchange', {
    public_token: publicToken,
  });

  // Store first, look up the bank name second: the login already counts against the cap, so never lose the token.
  const isNew = (await sql.query('SELECT 1 FROM items WHERE id = $1', [item_id])).rows.length === 0;
  await sql.query(
    `INSERT INTO items (id, owner_email, institution_name, token_enc, plaid_env, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET token_enc = EXCLUDED.token_enc, status = 'ok'`,
    [item_id, email.toLowerCase(), hintName || 'Bank', encrypt(access_token, tokenKey()), plaidEnv(), new Date().toISOString()],
  );
  if (isNew && plaidEnv() === 'production') await addSlot(sql);
  await releaseLinkHold(email);

  try {
    const { item } = await plaid<{ item: { institution_id?: string; institution_name?: string } }>('/item/get', { access_token });
    let name = item.institution_name;
    if (!name && item.institution_id) {
      const r = await plaid<{ institution: { name: string } }>('/institutions/get_by_id', {
        institution_id: item.institution_id,
        country_codes: ['US'],
      });
      name = r.institution.name;
    }
    await sql.query('UPDATE items SET institution_id = $2, institution_name = COALESCE($3, institution_name) WHERE id = $1', [
      item_id,
      item.institution_id ?? null,
      name ?? null,
    ]);
  } catch {
    /* the name is cosmetic */
  }
  return item_id;
}

/** Sandbox only: link Plaid's fake bank without opening the picker. Handy for a first test. */
export async function sandboxConnect(email: string): Promise<string> {
  if (plaidEnv() !== 'sandbox') throw new PlaidError('Only available in sandbox.', 'NOT_SANDBOX', 400);
  const { public_token } = await plaid<{ public_token: string }>('/sandbox/public_token/create', {
    institution_id: 'ins_109508',
    initial_products: ['transactions'],
    options: { transactions: { days_requested: 730 } },
  });
  return exchangePublicToken(email, public_token, 'Sandbox bank');
}

/* ---------- syncing ---------- */

export interface SyncResult {
  item: string;
  name: string;
  added: number;
  ok: boolean;
  error?: string;
}

async function syncTransactions(sql: Sql, itemId: string, token: string, startCursor: string | null): Promise<{ cursor: string | null; added: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let cursor = startCursor;
    const added: any[] = [];
    const removed: string[] = [];
    try {
      for (let page = 0; page < 200; page++) {
        const r = await plaid<any>('/transactions/sync', { access_token: token, cursor: cursor ?? undefined, count: 500 });
        added.push(...r.added, ...r.modified);
        removed.push(...r.removed.map((x: any) => x.transaction_id));
        cursor = r.next_cursor;
        if (!r.has_more) break;
      }
    } catch (e) {
      // Plaid asks us to restart from the original cursor when data changes mid-read.
      if (e instanceof PlaidError && e.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') continue;
      throw e;
    }
    const saved = await upsertTransactions(sql, itemId, added);
    await deleteTransactions(sql, removed);
    return { cursor, added: saved };
  }
  throw new PlaidError('Bank data kept changing while reading it. Try again in a minute.', 'SYNC_RETRY', 503);
}

/**
 * Account balances. /accounts/get only returns what Plaid last cached (often hours old), so ask the bank for
 * live numbers with /accounts/balance/get first. Some banks cannot answer that; then use the cached numbers
 * rather than fail the whole sync. A login problem still stops the sync so the Reconnect button shows.
 */
async function fetchAccounts(token: string, live: boolean): Promise<{ accounts: any[]; live: boolean }> {
  if (!live) {
    const r = await plaid<{ accounts: any[] }>('/accounts/get', { access_token: token });
    return { accounts: r.accounts, live: false };
  }
  try {
    const r = await plaid<{ accounts: any[] }>('/accounts/balance/get', { access_token: token });
    return { accounts: r.accounts, live: true };
  } catch (e) {
    if (e instanceof PlaidError && e.code === 'ITEM_LOGIN_REQUIRED') throw e;
    console.warn('[sync] live balances unavailable, using cached ones', e instanceof Error ? e.message : String(e));
    const r = await plaid<{ accounts: any[] }>('/accounts/get', { access_token: token });
    return { accounts: r.accounts, live: false };
  }
}

async function syncAccounts(sql: Sql, itemId: string, token: string, live: boolean): Promise<void> {
  const { accounts, live: gotLive } = await fetchAccounts(token, live);
  if (gotLive) await sql.query('UPDATE items SET live_ok = true WHERE id = $1 AND live_ok IS DISTINCT FROM true', [itemId]);
  const now = new Date().toISOString();
  for (const a of accounts) {
    await sql.query(
      `INSERT INTO accounts (id, item_id, name, official_name, mask, type, subtype, current, available, currency, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, official_name = EXCLUDED.official_name, mask = EXCLUDED.mask,
         type = EXCLUDED.type, subtype = EXCLUDED.subtype, current = EXCLUDED.current, available = EXCLUDED.available,
         currency = EXCLUDED.currency, updated_at = EXCLUDED.updated_at`,
      [
        a.account_id, itemId, a.name ?? 'Account', a.official_name ?? null, a.mask ?? null, a.type ?? 'other', a.subtype ?? null,
        a.balances?.current ?? null, a.balances?.available ?? null, a.balances?.iso_currency_code ?? null, now,
      ],
    );
  }
}

async function syncRecurring(sql: Sql, itemId: string, token: string): Promise<void> {
  let r: any;
  try {
    r = await plaid<any>('/transactions/recurring/get', { access_token: token });
  } catch (e) {
    // Right after linking Plaid is still crunching history; the next sync picks it up.
    if (e instanceof PlaidError && e.code === 'PRODUCT_NOT_READY') return;
    throw e;
  }
  await sql.query('DELETE FROM recurring WHERE item_id = $1', [itemId]);
  const rows: [any, string][] = [
    ...(r.outflow_streams ?? []).map((s: any) => [s, 'out'] as [any, string]),
    ...(r.inflow_streams ?? []).map((s: any) => [s, 'in'] as [any, string]),
  ];
  for (const [s, direction] of rows) {
    await sql.query(
      `INSERT INTO recurring (id, item_id, account_id, direction, description, merchant_name, frequency, avg_amount, last_amount,
         last_date, next_date, status, is_active, category)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING`,
      [
        s.stream_id, itemId, s.account_id, direction, s.description ?? '', s.merchant_name ?? null, s.frequency ?? 'UNKNOWN',
        s.average_amount?.amount ?? null, s.last_amount?.amount ?? null, s.last_date ?? null, s.predicted_next_date ?? null,
        s.status ?? null, s.is_active !== false, s.personal_finance_category?.primary ?? null,
      ],
    );
  }
}

// Plaid answers these when a bank cannot give card details; stop asking that bank.
const LIAB_UNSUPPORTED = ['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'INVALID_PRODUCT', 'PRODUCT_NOT_ENABLED', 'INSTITUTION_NOT_SUPPORTED'];

/** Card due dates, minimum payments and statement balances. Never fails the rest of the sync. */
async function syncLiabilities(sql: Sql, itemId: string, token: string, status: string | null): Promise<void> {
  if (status === 'unsupported' || status === 'consent') return; // waits for the owner to allow it (see Dashboard)
  const hasCard = (await sql.query(`SELECT 1 FROM accounts WHERE item_id = $1 AND type = 'credit' LIMIT 1`, [itemId])).rows.length > 0;
  if (!hasCard) return;
  let r: any;
  try {
    r = await plaid<any>('/liabilities/get', { access_token: token });
  } catch (e) {
    const code = e instanceof PlaidError ? e.code : '';
    if (code === 'ADDITIONAL_CONSENT_REQUIRED') await sql.query(`UPDATE items SET liabilities = 'consent' WHERE id = $1`, [itemId]);
    else if (LIAB_UNSUPPORTED.includes(code)) await sql.query(`UPDATE items SET liabilities = 'unsupported' WHERE id = $1`, [itemId]);
    // PRODUCT_NOT_READY and anything else: try again next sync.
    return;
  }
  const now = new Date().toISOString();
  for (const c of r.liabilities?.credit ?? []) {
    if (!c?.account_id) continue;
    await sql.query(
      `INSERT INTO card_liabilities (account_id, item_id, next_due, minimum, statement_balance, statement_date, last_payment, last_payment_date, is_overdue, updated_at, aprs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
       ON CONFLICT (account_id) DO UPDATE SET next_due = EXCLUDED.next_due, minimum = EXCLUDED.minimum, statement_balance = EXCLUDED.statement_balance,
         statement_date = EXCLUDED.statement_date, last_payment = EXCLUDED.last_payment, last_payment_date = EXCLUDED.last_payment_date,
         is_overdue = EXCLUDED.is_overdue, updated_at = EXCLUDED.updated_at, aprs = EXCLUDED.aprs`,
      [c.account_id, itemId, c.next_payment_due_date ?? null, c.minimum_payment_amount ?? null, c.last_statement_balance ?? null,
        c.last_statement_issue_date ?? null, c.last_payment_amount ?? null, c.last_payment_date ?? null, c.is_overdue === true, now,
        JSON.stringify(cleanAprs(c.aprs))],
    );
  }
  await sql.query(`UPDATE items SET liabilities = 'ok' WHERE id = $1`, [itemId]);
}

/** After the owner allowed card due dates for a bank, ask again on the next sync. */
export async function liabilitiesAllowed(itemId: string): Promise<void> {
  const sql = await db();
  await sql.query(`UPDATE items SET liabilities = NULL WHERE id = $1 AND liabilities = 'consent'`, [itemId]);
}

/**
 * After the owner signed in again to repair a bank. Some banks (Target) want a fresh sign-in for every live balance
 * check, so asking for one breaks the login that was just repaired. If a bank has never answered a live check,
 * stop asking it and use the balances Plaid already has.
 */
export async function loginRepaired(itemId: string): Promise<void> {
  const sql = await db();
  await sql.query('UPDATE items SET live_ok = false WHERE id = $1 AND live_ok IS NULL', [itemId]);
}

/**
 * Pull the latest balances, transactions and recurring charges for every linked bank. One bank failing never blocks the rest.
 * live: ask each bank for up-to-the-minute balances. Plaid bills that per call in production, so only a refresh
 * someone tapped asks for it; the daily job uses the balances Plaid already has. Banks marked live_ok = false are never asked.
 * itemId: sync only that bank.
 */
export async function syncAll({ live = true, itemId }: { live?: boolean; itemId?: string } = {}): Promise<SyncResult[]> {
  const sql = await db();
  if (inDemo()) {
    // Nothing to fetch: just make the demo look freshly updated.
    await sql.query('UPDATE items SET last_synced_at = $1', [new Date().toISOString()]);
    return [];
  }
  const items = (await sql.query('SELECT id, institution_name, token_enc, cursor, liabilities, live_ok FROM items WHERE plaid_env = $1 AND ($2::text IS NULL OR id = $2) ORDER BY created_at', [plaidEnv(), itemId ?? null])).rows;
  const results: SyncResult[] = [];
  for (const it of items) {
    try {
      const token = decrypt(it.token_enc, tokenKey());
      await syncAccounts(sql, it.id, token, live && it.live_ok !== false);
      const { cursor, added } = await syncTransactions(sql, it.id, token, it.cursor ?? null);
      await sql.query(`UPDATE items SET cursor = $2, status = 'ok', last_synced_at = $3 WHERE id = $1`, [it.id, cursor, new Date().toISOString()]);
      await syncRecurring(sql, it.id, token);
      await syncLiabilities(sql, it.id, token, it.liabilities ?? null);
      results.push({ item: it.id, name: it.institution_name, added, ok: true });
    } catch (e) {
      const code = e instanceof PlaidError ? e.code : 'ERROR';
      // ITEM_LOGIN_REQUIRED means the bank wants the owner to sign in again ("Reconnect" in the app).
      await sql.query('UPDATE items SET status = $2 WHERE id = $1', [it.id, code === 'ITEM_LOGIN_REQUIRED' ? 'reconnect' : 'error']);
      console.error('[sync]', JSON.stringify({ item: it.id, bank: it.institution_name, code, message: e instanceof Error ? e.message : String(e) }));
      results.push({ item: it.id, name: it.institution_name, added: 0, ok: false, error: e instanceof Error ? e.message : 'Sync failed' });
    }
  }
  return results;
}

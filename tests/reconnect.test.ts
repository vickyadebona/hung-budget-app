import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'vite';

// A bank like Target: signing in works, but any live balance check makes it demand another sign-in.
test('reconnecting a bank that rejects live balance checks sticks, also after a refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-test-'));
  Object.assign(process.env, { DATABASE_URL: '', DATA_DIR: dir, PLAID_ENV: 'sandbox', PLAID_CLIENT_ID: 'x', PLAID_SECRET: 'x', TOKEN_KEY: 'ab'.repeat(32) });
  const vite = await createServer({
    configFile: false, envFile: false, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, resolve: { alias: { '@': path.resolve('src') } },
  });
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; await vite.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const signedIn: Record<string, boolean> = { target: true, other: true };
  const liveCalls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const p = new URL(url).pathname;
    const bank: string = JSON.parse(init.body).access_token;
    if (p === '/accounts/balance/get') { liveCalls.push(bank); if (bank === 'target') signedIn.target = false; }
    if (!signedIn[bank]) return Response.json({ error_code: 'ITEM_LOGIN_REQUIRED', error_message: 'login required' }, { status: 400 });
    if (p === '/transactions/sync') return Response.json({ added: [], modified: [], removed: [], next_cursor: 'c', has_more: false });
    return Response.json({ accounts: [] });
  }) as unknown as typeof fetch;

  const { db } = await vite.ssrLoadModule('/src/lib/db.ts');
  const { encrypt, keyFromHex } = await vite.ssrLoadModule('/src/lib/secrets.ts');
  const { syncAll } = await vite.ssrLoadModule('/src/lib/plaid.ts');
  const { POST } = await vite.ssrLoadModule('/src/pages/api/plaid/updated.ts');
  const sql = await db();
  for (const id of ['target', 'other']) {
    await sql.query(`INSERT INTO items (id, owner_email, token_enc, plaid_env, created_at) VALUES ($1, 'a@example.com', $2, 'sandbox', '2026')`,
      [id, encrypt(id, keyFromHex(process.env.TOKEN_KEY!))]);
  }
  const status = async (id: string) => (await sql.query('SELECT status FROM items WHERE id = $1', [id])).rows[0].status;

  await syncAll();
  assert.equal(await status('target'), 'reconnect');
  assert.equal(await status('other'), 'ok');

  signedIn.target = true; // the owner signs in again
  liveCalls.length = 0;
  const res = await POST({ request: new Request('http://localhost/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"itemId":"target"}' }) });
  const { results } = await res.json();
  assert.deepEqual(results.map((r: { item: string; ok: boolean }) => [r.item, r.ok]), [['target', true]]);
  assert.equal(await status('target'), 'ok');
  assert.deepEqual(liveCalls, []);

  await syncAll(); // the Refresh button
  assert.equal(await status('target'), 'ok');
  assert.deepEqual(liveCalls, ['other']); // other banks still get live balances
});

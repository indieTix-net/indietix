import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { startTestServer, stopTestServer, secretsMock } from './helpers/testServer.mjs';

// "indietix" is the database superuser's secret, never a venue: public pages
// given it as ?client= must not make QRScanner fetch that secret.

let ctx;
before(async () => { ctx = await startTestServer(); });
after(async () => { await stopTestServer(ctx); });

const superuserReads = () => secretsMock.commandCalls(GetSecretValueCommand)
  .filter(c => /\/clients\/(indietix|INDIETIX|postgres)\//.test(c.args[0].input.SecretId || '')).length;

test('reserved client IDs never reach Secrets Manager from public routes', async () => {
  const before = superuserReads();
  for (const clientId of ['indietix', 'INDIETIX', 'postgres']) {
    await ctx.request('POST', '/api/forgot-password', { body: { email: 'x@example.com', clientId } });
    await ctx.request('POST', '/api/login', { body: { username: 'x', password: 'y', clientId } });
    await ctx.request('GET', `/api/public/opt-in?token=abc&client=${clientId}`);
    await ctx.request('POST', '/api/public/email-signup', { body: { clientId, email: 'x@example.com' } });
  }
  assert.equal(superuserReads(), before);
});

test('a real venue still works', async () => {
  const { status } = await ctx.request('POST', '/api/forgot-password', { body: { email: 'nobody@example.com', clientId: ctx.clientId } });
  assert.equal(status, 200);
});

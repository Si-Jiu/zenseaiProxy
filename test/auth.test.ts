import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthError, TokenManager, saveAuthFile } from '../src/auth.ts';

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function makeJwt(expSec: number): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ userId: 1, exp: expSec })}.sig`;
}

function tmpAuthFile(): { file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zense-auth-'));
  return { file: path.join(dir, '.data', 'auth.json'), dir };
}

type Recorded = { url: string; init: RequestInit };

function scriptedFetch(responses: Array<() => Response>) {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error('unexpected fetch call');
    return next();
  };
  return { calls, fetchImpl };
}

test('refresh sends refreshToken cookie and persists rotated refreshToken with 0600', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'old-refresh-token');
  const token = makeJwt(2_000_000_000);
  const { calls, fetchImpl } = scriptedFetch([
    () =>
      new Response(JSON.stringify({ token }), {
        status: 201,
        headers: [
          ['content-type', 'application/json'],
          ['set-cookie', 'refreshToken=rotated-token-123; Path=/; HttpOnly; Secure; SameSite=Lax'],
          ['set-cookie', `token=${token}; Path=/; HttpOnly`],
        ],
      }),
  ]);
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://app.zenseai.io', fetchImpl, now: () => 1_000_000_000_000 });
  const got = await tm.getToken();
  assert.equal(got, token);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://app.zenseai.io/api/auth/refresh');
  assert.equal(calls[0]!.init.method, 'POST');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.match(headers.Cookie ?? '', /refreshToken=old-refresh-token/);
  assert.equal(calls[0]!.init.body, '{}');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.refreshToken, 'rotated-token-123');
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('caches token until near expiry and refreshes within 60s of exp', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'rt');
  const nowSec = 1_700_000_000;
  const exp1 = nowSec + 3600;
  const exp2 = nowSec + 7200;
  const token1 = makeJwt(exp1);
  const token2 = makeJwt(exp2);
  const { calls, fetchImpl } = scriptedFetch([
    () => new Response(JSON.stringify({ token: token1 }), { status: 201 }),
    () => new Response(JSON.stringify({ token: token2 }), { status: 201 }),
  ]);
  let nowMs = nowSec * 1000;
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://x', fetchImpl, now: () => nowMs });
  assert.equal(await tm.getToken(), token1);
  assert.equal(await tm.getToken(), token1);
  assert.equal(calls.length, 1);
  nowMs = (exp1 - 30) * 1000;
  assert.equal(await tm.getToken(), token2);
  assert.equal(calls.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('concurrent getToken calls share a single refresh', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'rt');
  const token = makeJwt(2_000_000_000);
  let resolveFetch!: (r: Response) => void;
  let count = 0;
  const fetchImpl = async () => {
    count++;
    return new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
  };
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://x', fetchImpl, now: () => 1_000_000_000_000 });
  const p1 = tm.getToken();
  const p2 = tm.getToken();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(count, 1);
  resolveFetch(new Response(JSON.stringify({ token }), { status: 201 }));
  assert.deepEqual(await Promise.all([p1, p2]), [token, token]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('invalidate forces refresh when given token matches or is omitted', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'rt');
  const t1 = makeJwt(2_000_000_000);
  const t2 = makeJwt(2_000_000_100);
  const { calls, fetchImpl } = scriptedFetch([
    () => new Response(JSON.stringify({ token: t1 }), { status: 201 }),
    () => new Response(JSON.stringify({ token: t2 }), { status: 201 }),
  ]);
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://x', fetchImpl, now: () => 1_000_000_000_000 });
  assert.equal(await tm.getToken(), t1);
  tm.invalidate('some-other-token');
  assert.equal(await tm.getToken(), t1);
  tm.invalidate(t1);
  assert.equal(await tm.getToken(), t2);
  assert.equal(calls.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('missing auth file throws AuthError with helpful message', async () => {
  const { file, dir } = tmpAuthFile();
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://x', fetchImpl: async () => new Response('no') });
  await assert.rejects(() => tm.getToken(), (e: unknown) => e instanceof AuthError && /auth file/i.test(e.message));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-2xx refresh response throws AuthError with status', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'rt');
  const tm = new TokenManager({
    authFile: file,
    baseUrl: 'https://x',
    fetchImpl: async () => new Response(JSON.stringify({ message: 'nope' }), { status: 401 }),
  });
  await assert.rejects(
    () => tm.getToken(),
    (e: unknown) => e instanceof AuthError && e.status === 401,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hasCachedToken reflects cached token state', async () => {
  const { file, dir } = tmpAuthFile();
  await saveAuthFile(file, 'rt');
  const token = makeJwt(2_000_000_000);
  const { fetchImpl } = scriptedFetch([() => new Response(JSON.stringify({ token }), { status: 201 })]);
  const tm = new TokenManager({ authFile: file, baseUrl: 'https://x', fetchImpl, now: () => 1_000_000_000_000 });
  assert.equal(tm.hasCachedToken(), false);
  await tm.getToken();
  assert.equal(tm.hasCachedToken(), true);
  tm.invalidate();
  assert.equal(tm.hasCachedToken(), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

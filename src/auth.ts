import fs from 'node:fs/promises';
import path from 'node:path';

export class AuthError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AuthError';
    if (status !== undefined) this.status = status;
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TokenManagerOptions {
  authFile: string;
  baseUrl: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  refreshSkewSec?: number;
}

interface CachedToken {
  token: string;
  exp: number;
}

export async function saveAuthFile(authFile: string, refreshToken: string): Promise<void> {
  const dir = path.dirname(authFile);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${authFile}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ refreshToken, updatedAt: new Date().toISOString() }, null, 2) + '\n';
  await fs.writeFile(tmp, payload, { mode: 0o600 });
  await fs.rename(tmp, authFile);
}

async function readRefreshToken(authFile: string): Promise<string> {
  let raw: string;
  try {
    raw = await fs.readFile(authFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AuthError(
        `Auth file not found at ${authFile}. Log in with scripts/launch-login.cjs then run scripts/export-auth.cjs.`,
      );
    }
    throw new AuthError(`Cannot read auth file ${authFile}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AuthError(`Auth file ${authFile} is not valid JSON`);
  }
  const rt = (parsed as { refreshToken?: unknown })?.refreshToken;
  if (typeof rt !== 'string' || rt.trim() === '') {
    throw new AuthError(`Auth file ${authFile} is missing refreshToken`);
  }
  return rt.trim();
}

function decodeExp(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : 0;
  } catch {
    return 0;
  }
}

function extractRefreshToken(headers: Headers): string | null {
  const list =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers.get('set-cookie') ?? '').split(/,(?=\s*[A-Za-z0-9_-]+=)/).filter(Boolean);
  for (const sc of list) {
    const m = /(?:^|;\s*)refreshToken=([^;,\s]+)/.exec(sc);
    if (m?.[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  return null;
}

export class TokenManager {
  private readonly authFile: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly refreshSkewSec: number;
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;

  constructor(opts: TokenManagerOptions) {
    this.authFile = opts.authFile;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? (() => Date.now());
    this.refreshSkewSec = opts.refreshSkewSec ?? 60;
  }

  hasCachedToken(): boolean {
    return this.cached !== null;
  }

  async getToken(): Promise<string> {
    if (this.cached) {
      const nowSec = Math.floor(this.now() / 1000);
      if (this.cached.exp > 0 && nowSec < this.cached.exp - this.refreshSkewSec) {
        return this.cached.token;
      }
    }
    return this.refresh();
  }

  refresh(): Promise<string> {
    if (!this.inflight) {
      this.inflight = this.doRefresh().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  invalidate(token?: string): void {
    if (token === undefined || (this.cached && this.cached.token === token)) {
      this.cached = null;
    }
  }

  private async doRefresh(): Promise<string> {
    const refreshToken = await readRefreshToken(this.authFile);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `refreshToken=${refreshToken}`,
        },
        body: '{}',
      });
    } catch (err) {
      throw new AuthError(`Token refresh request failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      throw new AuthError(`Token refresh failed with HTTP ${res.status}`, res.status);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AuthError('Token refresh response was not valid JSON');
    }
    const token = (body as { token?: unknown })?.token;
    if (typeof token !== 'string' || token === '') {
      throw new AuthError('Token refresh response was missing token');
    }
    const rotated = extractRefreshToken(res.headers);
    if (rotated && rotated !== refreshToken) {
      try {
        await saveAuthFile(this.authFile, rotated);
      } catch (err) {
        throw new AuthError(`Failed to persist rotated refreshToken: ${(err as Error).message}`);
      }
    }
    this.cached = { token, exp: decodeExp(token) };
    return token;
  }
}

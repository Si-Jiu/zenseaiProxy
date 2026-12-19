import path from 'node:path';

export interface Config {
  port: number;
  host: string;
  zenseBase: string;
  authFile: string;
  apiKey: string | null;
  modelsTtlMs: number;
  requestTimeoutMs: number;
  corsOrigins: string[];
  allowedHosts: string[] | null;
}

function listEnv(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name]?.trim() ?? '';
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^-?\d+$/.test(raw.trim())) throw new Error(`Invalid ${name}: ${raw}`);
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}: ${raw}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Config {
  const apiKeyRaw = env.API_KEY?.trim() ?? '';
  return {
    port: intEnv(env, 'PORT', 8787, 0, 65535),
    host: env.HOST?.trim() || '127.0.0.1',
    zenseBase: (env.ZENSE_BASE?.trim() || 'https://app.zenseai.io').replace(/\/+$/, ''),
    authFile: env.AUTH_FILE?.trim() ? path.resolve(env.AUTH_FILE.trim()) : path.resolve(cwd, '.data/auth.json'),
    apiKey: apiKeyRaw ? apiKeyRaw : null,
    modelsTtlMs: intEnv(env, 'MODELS_TTL_MS', 600000, 0, 86_400_000),
    requestTimeoutMs: intEnv(env, 'REQUEST_TIMEOUT_MS', 600000, 1000, 3_600_000),
    corsOrigins: listEnv(env, 'CORS_ORIGIN'),
    allowedHosts: env.ALLOWED_HOSTS?.trim() ? listEnv(env, 'ALLOWED_HOSTS') : null,
  };
}

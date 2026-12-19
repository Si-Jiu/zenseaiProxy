import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';

test('loadConfig uses documented defaults', () => {
  const cfg = loadConfig({}, '/tmp/proj');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.zenseBase, 'https://app.zenseai.io');
  assert.equal(cfg.authFile, path.resolve('/tmp/proj', '.data/auth.json'));
  assert.equal(cfg.apiKey, null);
  assert.equal(cfg.modelsTtlMs, 600000);
  assert.equal(cfg.requestTimeoutMs, 600000);
  assert.deepEqual(cfg.corsOrigins, []);
  assert.equal(cfg.allowedHosts, null);
});

test('loadConfig reads env overrides', () => {
  const cfg = loadConfig(
    {
      PORT: '9000',
      HOST: '0.0.0.0',
      ZENSE_BASE: 'https://example.test/',
      AUTH_FILE: '/var/lib/zense/auth.json',
      API_KEY: 'secret-key',
      MODELS_TTL_MS: '5000',
      REQUEST_TIMEOUT_MS: '120000',
      CORS_ORIGIN: 'http://localhost:3000, https://app.example',
      ALLOWED_HOSTS: 'localhost, proxy.lan',
    },
    '/tmp/proj',
  );
  assert.equal(cfg.port, 9000);
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.zenseBase, 'https://example.test');
  assert.equal(cfg.authFile, '/var/lib/zense/auth.json');
  assert.equal(cfg.apiKey, 'secret-key');
  assert.equal(cfg.modelsTtlMs, 5000);
  assert.equal(cfg.requestTimeoutMs, 120000);
  assert.deepEqual(cfg.corsOrigins, ['http://localhost:3000', 'https://app.example']);
  assert.deepEqual(cfg.allowedHosts, ['localhost', 'proxy.lan']);
});

test('loadConfig treats empty API_KEY as null and rejects bad PORT', () => {
  const cfg = loadConfig({ API_KEY: '', PORT: '' }, '/tmp/proj');
  assert.equal(cfg.apiKey, null);
  assert.equal(cfg.port, 8787);
  assert.equal(loadConfig({ PORT: '0' }, '/tmp/proj').port, 0);
  assert.throws(() => loadConfig({ PORT: 'abc' }, '/tmp/proj'), /PORT/);
  assert.throws(() => loadConfig({ PORT: '70000' }, '/tmp/proj'), /PORT/);
});

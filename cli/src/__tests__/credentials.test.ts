import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  deleteOriginCredential,
  deleteOriginCredentialIfMatching,
  resolveActiveCredential,
  resolveConfigDir,
  resolveCredentialsPath,
  saveOriginCredential,
} from '../credentials.js';
import { CliError } from '../errors.js';

function syntheticToken(tag: string, fill: string): string {
  return `tpk_${tag}_${fill.repeat(40)}`;
}

describe('credentials store', () => {
  it('prefers THUMPIKS_CONFIG_DIR over OS defaults', () => {
    const dir = resolveConfigDir({ THUMPIKS_CONFIG_DIR: '/custom/cfg' }, 'linux');
    assert.equal(dir, '/custom/cfg');

    const winDir = resolveConfigDir({ LOCALAPPDATA: 'C:\\Users\\Me\\AppData\\Local' }, 'win32');
    assert.equal(winDir, path.join('C:\\Users\\Me\\AppData\\Local', 'thumpiks'));

    const posixDir = resolveConfigDir({ XDG_CONFIG_HOME: '/home/me/.xdg' }, 'linux');
    assert.equal(posixDir, path.join('/home/me/.xdg', 'thumpiks'));
  });

  it('stores credentials keyed by origin without clobbering sibling origins', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-'));
    try {
      const env = { THUMPIKS_CONFIG_DIR: tmpDir };
      const staging = 'https://staging.example.com';
      const prod = 'https://prod.example.com';
      const stagingTok = syntheticToken('test', 's');
      const prodTok = syntheticToken('live', 'p');

      await saveOriginCredential(
        staging,
        {
          token: stagingTok,
          keyPrefix: stagingTok.slice(0, 14),
          createdAt: '2026-12-27T00:00:00Z',
        },
        { env }
      );
      await saveOriginCredential(
        prod,
        {
          token: prodTok,
          keyPrefix: prodTok.slice(0, 14),
          createdAt: '2026-12-27T00:01:00Z',
        },
        { env }
      );

      const resolvedStaging = await resolveActiveCredential(staging, { env });
      assert.equal(resolvedStaging?.source, 'file');
      assert.equal(resolvedStaging?.token, stagingTok);

      const resolvedProd = await resolveActiveCredential(prod, { env });
      assert.equal(resolvedProd?.source, 'file');
      assert.equal(resolvedProd?.token, prodTok);

      const deleted = await deleteOriginCredential(staging, { env });
      assert.equal(deleted, true);
      assert.equal(await resolveActiveCredential(staging, { env }), null);
      assert.equal((await resolveActiveCredential(prod, { env }))?.token, prodTok);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('gives THUMPIKS_API_KEY env var precedence without persisting it to disk', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-env-'));
    try {
      const envTok = syntheticToken('test', 'e');
      const env = { THUMPIKS_CONFIG_DIR: tmpDir, THUMPIKS_API_KEY: envTok };
      const active = await resolveActiveCredential('https://api.example.com', { env });
      assert.equal(active?.source, 'env');
      assert.equal(active?.token, envTok);

      await assert.rejects(() => fs.access(resolveCredentialsPath(env)));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles malformed credentials.json cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-bad-'));
    try {
      const credsPath = path.join(tmpDir, 'credentials.json');
      await fs.writeFile(credsPath, '{ not valid json');

      await assert.rejects(
        () =>
          resolveActiveCredential('https://api.example.com', {
            env: { THUMPIKS_CONFIG_DIR: tmpDir },
          }),
        (err: unknown) => err instanceof CliError && err.message.includes('credentials.json')
      );

      const warnings: string[] = [];
      const envTok = syntheticToken('test', 'w');
      const active = await resolveActiveCredential('https://api.example.com', {
        env: { THUMPIKS_CONFIG_DIR: tmpDir, THUMPIKS_API_KEY: envTok },
        onWarn: msg => warnings.push(msg),
      });
      assert.equal(active?.source, 'env');
      assert.equal(active?.token, envTok);
      assert.equal(warnings.length, 0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('backs up corrupt credentials.json before saving a new login', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-bak-'));
    try {
      const credsPath = path.join(tmpDir, 'credentials.json');
      await fs.writeFile(credsPath, '{ corrupt');
      const warnings: string[] = [];
      const tok = syntheticToken('test', 'b');

      await saveOriginCredential(
        'https://api.example.com',
        {
          token: tok,
          keyPrefix: tok.slice(0, 16),
          createdAt: '2026-12-27T00:00:00Z',
        },
        { env: { THUMPIKS_CONFIG_DIR: tmpDir }, onWarn: msg => warnings.push(msg) }
      );

      const files = await fs.readdir(tmpDir);
      const backups = files.filter(f => f.startsWith('credentials.json.corrupt-') && f.endsWith('.bak'));
      assert.equal(backups.length, 1);
      assert.equal(await fs.readFile(path.join(tmpDir, backups[0]!), 'utf8'), '{ corrupt');
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /backed it up/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves both origins when concurrent saveOriginCredential calls race', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-lock-'));
    try {
      const env = { THUMPIKS_CONFIG_DIR: tmpDir };
      const tokA = syntheticToken('test', 'a');
      const tokB = syntheticToken('test', 'c');

      await Promise.all([
        saveOriginCredential(
          'https://one.example.com',
          { token: tokA, keyPrefix: tokA.slice(0, 16), createdAt: '2026-12-27T00:00:00Z' },
          { env }
        ),
        saveOriginCredential(
          'https://two.example.com',
          { token: tokB, keyPrefix: tokB.slice(0, 16), createdAt: '2026-12-27T00:00:00Z' },
          { env }
        ),
      ]);

      assert.equal((await resolveActiveCredential('https://one.example.com', { env }))?.token, tokA);
      assert.equal((await resolveActiveCredential('https://two.example.com', { env }))?.token, tokB);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('deleteOriginCredentialIfMatching preserves a concurrent replacement token', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumpiks-creds-cad-'));
    try {
      const env = { THUMPIKS_CONFIG_DIR: tmpDir };
      const origin = 'https://api.example.com';
      const oldTok = syntheticToken('test', 'o');
      const newTok = syntheticToken('test', 'n');

      await saveOriginCredential(
        origin,
        { token: newTok, keyPrefix: newTok.slice(0, 16), createdAt: '2026-12-27T00:01:00Z' },
        { env }
      );

      assert.equal(await deleteOriginCredentialIfMatching(origin, oldTok, { env }), 'changed');
      assert.equal((await resolveActiveCredential(origin, { env }))?.token, newTok);
      assert.equal(await deleteOriginCredentialIfMatching(origin, newTok, { env }), 'deleted');
      assert.equal(await deleteOriginCredentialIfMatching(origin, newTok, { env }), 'missing');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

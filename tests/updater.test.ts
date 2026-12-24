import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { compareSemver, PluginUpdater } from '../src/server/updater.js';

function makePluginArchive(
  pluginName: string,
  version: string,
  extraEntries?: (stageDir: string) => void,
): { archiveBuf: Buffer; sha256: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-pkg-'));
  const stage = path.join(tmp, 'stage');
  const out = path.join(tmp, 'pkg.tar.gz');
  try {
    fs.mkdirSync(path.join(stage, 'server'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'ui'), { recursive: true });
    fs.writeFileSync(
      path.join(stage, 'plugin.json'),
      JSON.stringify({ name: pluginName, version }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(stage, 'server', 'mcp-server.mjs'),
      `console.log('server-v${version}');\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(stage, 'ui', 'app.html'),
      `<html><body>ui-v${version}</body></html>\n`,
      'utf8',
    );
    extraEntries?.(stage);
    execFileSync('tar', ['-czf', out, '-C', stage, '.']);
    const archiveBuf = fs.readFileSync(out);
    const sha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    return { archiveBuf, sha256 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function makeTarSlipArchive(): { archiveBuf: Buffer; sha256: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-slip-'));
  const outer = path.join(tmp, 'outer');
  const inner = path.join(outer, 'sub');
  const out = path.join(tmp, 'slip.tar.gz');
  try {
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(outer, 'evil.txt'), 'boom', 'utf8');
    execFileSync('tar', ['-P', '-czf', out, '-C', inner, '../evil.txt']);
    const archiveBuf = fs.readFileSync(out);
    const sha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    return { archiveBuf, sha256 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function startMockGitHub(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function setupFakeInstall(version: string): { root: string; installDir: string; dataDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-inst-'));
  const installDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(installDir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'ui'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(installDir, 'plugin.json'),
    JSON.stringify({ name: 'api-relay', version }),
    'utf8',
  );
  fs.writeFileSync(path.join(installDir, 'server', 'mcp-server.mjs'), `// old ${version}\n`, 'utf8');
  fs.writeFileSync(path.join(installDir, 'ui', 'app.html'), `old ${version}`, 'utf8');
  fs.writeFileSync(path.join(dataDir, 'providers.json'), '{"keep":true}', 'utf8');
  return { root, installDir, dataDir };
}

test('compareSemver handles numeric segments, v prefix, and prereleases', () => {
  assert.equal(compareSemver('v1.10.0', 'v1.2.0'), 1);
  assert.equal(compareSemver('1.6.1', 'v1.6.1'), 0);
  assert.equal(compareSemver('2.0.0-beta.1', '2.0.0'), -1);
  assert.equal(compareSemver('2.0.0', '2.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.6.1', '1.6.2'), -1);
});

test('PluginUpdater returns authRequired on private 404 and persists token at 0600 without leaking plaintext', async () => {
  const { root, installDir, dataDir } = setupFakeInstall('1.6.1');
  const mock = await startMockGitHub((req, res) => {
    if (!req.headers.authorization) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ tag_name: 'v1.7.0', assets: [] }));
  });

  try {
    const updater = new PluginUpdater({
      pluginName: 'api-relay',
      displayName: 'API中转站',
      repo: 'Floatw007/antigravity-api-relay',
      assetPrefix: 'api-relay-v',
      fallbackVersion: '1.6.1',
      dataDir,
      installDir,
      apiBaseUrl: mock.baseUrl,
      disableGhCliFallback: true,
    });

    const unauth = await updater.checkForUpdates({ force: true });
    assert.equal(unauth.authRequired, true);
    assert.equal(unauth.tokenSource, 'none');

    const saved = updater.saveSettingsInput({ githubToken: 'ghp_secretTokenValue1234' });
    assert.equal(saved.hasSavedToken, true);
    assert.equal(saved.tokenSource, 'saved');
    assert.equal(JSON.stringify(saved).includes('ghp_secretTokenValue1234'), false);
    assert.match(saved.maskedToken, /1234$/);

    const settingsFile = path.join(dataDir, 'updater-settings.json');
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);

    const authed = await updater.checkForUpdates({ force: true });
    assert.equal(authed.authRequired, false);
    assert.equal(authed.updateAvailable, true);
    assert.equal(authed.latestVersion, '1.7.0');
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PluginUpdater strips Authorization on 302 S3 redirect, verifies SHA256, updates files, and preserves data', async () => {
  const { root, installDir, dataDir } = setupFakeInstall('1.6.1');
  const { archiveBuf, sha256 } = makePluginArchive('api-relay', '1.7.0');
  const sumsText = `${sha256}  api-relay-v1.7.0.tar.gz\n`;

  const assetAuthHeaders: Array<string | undefined> = [];
  const s3AuthHeaders: Array<string | undefined> = [];

  const s3Mock = await startMockGitHub((req, res) => {
    s3AuthHeaders.push(req.headers.authorization);
    if (req.url === '/blob/archive') {
      res.end(archiveBuf);
    } else if (req.url === '/blob/sums') {
      res.end(sumsText);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  const apiMock = await startMockGitHub((req, res) => {
    if (req.url === '/repos/Floatw007/antigravity-api-relay/releases/latest') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          tag_name: 'v1.7.0',
          body: '新增自动更新功能',
          assets: [
            { name: 'api-relay-v1.7.0.tar.gz', url: `${apiMock.baseUrl}/assets/1` },
            { name: 'SHA256SUMS.txt', url: `${apiMock.baseUrl}/assets/2` },
          ],
        }),
      );
      return;
    }
    if (req.url === '/assets/1' || req.url === '/assets/2') {
      assetAuthHeaders.push(req.headers.authorization);
      res.statusCode = 302;
      res.setHeader('Location', `${s3Mock.baseUrl}/blob/${req.url === '/assets/1' ? 'archive' : 'sums'}`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const updater = new PluginUpdater({
      pluginName: 'api-relay',
      displayName: 'API中转站',
      repo: 'Floatw007/antigravity-api-relay',
      assetPrefix: 'api-relay-v',
      fallbackVersion: '1.6.1',
      dataDir,
      installDir,
      apiBaseUrl: apiMock.baseUrl,
      disableGhCliFallback: true,
    });
    updater.saveSettingsInput({ githubToken: 'ghp_privateToken9876', autoUpdate: true });

    const snap = await updater.checkForUpdates({ force: true });
    assert.equal(snap.justUpdatedTo, '1.7.0');
    assert.equal(snap.currentVersion, '1.7.0');
    assert.equal(snap.updateAvailable, false);

    assert.equal(assetAuthHeaders.every((h) => h === 'Bearer ghp_privateToken9876'), true);
    assert.equal(s3AuthHeaders.every((h) => h === undefined), true);

    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'plugin.json'), 'utf8')).version, '1.7.0');
    assert.match(fs.readFileSync(path.join(installDir, 'server', 'mcp-server.mjs'), 'utf8'), /server-v1\.7\.0/);
    assert.match(fs.readFileSync(path.join(installDir, 'ui', 'app.html'), 'utf8'), /ui-v1\.7\.0/);
    assert.equal(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf8'), '{"keep":true}');
  } finally {
    await apiMock.close();
    await s3Mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PluginUpdater rejects mismatched SHA256, TarSlip paths, and .git source directories', async () => {
  const { root, installDir, dataDir } = setupFakeInstall('1.6.1');
  const { archiveBuf } = makePluginArchive('api-relay', '1.7.0');
  const slip = makeTarSlipArchive();

  let mode: 'bad-hash' | 'tarslip' = 'bad-hash';
  const apiMock = await startMockGitHub((req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          tag_name: 'v1.7.0',
          assets: [
            { name: 'api-relay-v1.7.0.tar.gz', url: `${apiMock.baseUrl}/assets/archive` },
            { name: 'SHA256SUMS.txt', url: `${apiMock.baseUrl}/assets/sums` },
          ],
        }),
      );
      return;
    }
    if (req.url === '/assets/archive') {
      res.end(mode === 'bad-hash' ? archiveBuf : slip.archiveBuf);
      return;
    }
    if (req.url === '/assets/sums') {
      const hash = mode === 'bad-hash' ? '0'.repeat(64) : slip.sha256;
      res.end(`${hash}  api-relay-v1.7.0.tar.gz\n`);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const updater = new PluginUpdater({
      pluginName: 'api-relay',
      displayName: 'API中转站',
      repo: 'Floatw007/antigravity-api-relay',
      assetPrefix: 'api-relay-v',
      fallbackVersion: '1.6.1',
      dataDir,
      installDir,
      apiBaseUrl: apiMock.baseUrl,
      disableGhCliFallback: true,
    });

    await updater.checkForUpdates({ force: true });
    await assert.rejects(() => updater.applyUpdate(), /SHA256/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'plugin.json'), 'utf8')).version, '1.6.1');

    mode = 'tarslip';
    await assert.rejects(() => updater.applyUpdate(), /不安全路径/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installDir, 'plugin.json'), 'utf8')).version, '1.6.1');

    fs.mkdirSync(path.join(installDir, '.git'));
    await assert.rejects(() => updater.applyUpdate(), /Git 源码目录/);
  } finally {
    await apiMock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

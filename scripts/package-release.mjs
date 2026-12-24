import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const releaseDir = path.join(rootDir, 'release');

const manifest = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'plugin', 'plugin.json'), 'utf8'),
);
const version = String(manifest.version || '0.0.0').replace(/^[vV]/, '');
const archiveName = `api-relay-v${version}.tar.gz`;
const archivePath = path.join(releaseDir, archiveName);

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-relay-rel-'));
try {
  const files = [
    ['dist/server/mcp-server.mjs', 'server/mcp-server.mjs'],
    ['dist/ui/app.html', 'ui/app.html'],
    ['plugin/plugin.json', 'plugin.json'],
    ['plugin/mcp_config.json', 'mcp_config.json'],
    ['plugin/assets/logo.svg', 'assets/logo.svg'],
    ['plugin/skills/api-relay/SKILL.md', 'skills/api-relay/SKILL.md'],
  ];

  for (const [srcRel, dstRel] of files) {
    const src = path.join(rootDir, srcRel);
    const dst = path.join(stageDir, dstRel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing build artifact: ${src}`);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (dstRel === 'server/mcp-server.mjs') {
      fs.chmodSync(dst, 0o755);
    }
  }

  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  execFileSync('tar', ['-czf', archivePath, '-C', stageDir, '.']);

  const buf = fs.readFileSync(archivePath);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${sha}  ${archiveName}\n`, 'utf8');

  console.log(`Packaged ${archiveName} (${(buf.length / 1024).toFixed(1)} KB)`);
  console.log(`SHA256: ${sha}`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

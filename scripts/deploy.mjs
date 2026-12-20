import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'api-relay');

function copyFile(srcRel, destRel) {
  const src = path.join(rootDir, srcRel);
  const dest = path.join(targetDir, destRel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing build artifact or asset: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`Copied ${srcRel} -> ${dest}`);
}

fs.mkdirSync(targetDir, { recursive: true });

copyFile('dist/server/mcp-server.mjs', 'server/mcp-server.mjs');
copyFile('dist/ui/app.html', 'ui/app.html');
fs.rmSync(path.join(targetDir, 'ui', 'cli.html'), { force: true });
copyFile('plugin/plugin.json', 'plugin.json');
copyFile('plugin/mcp_config.json', 'mcp_config.json');
copyFile('plugin/assets/logo.svg', 'assets/logo.svg');
copyFile('plugin/skills/api-relay/SKILL.md', 'skills/api-relay/SKILL.md');

console.log(`\nDeployed api-relay plugin to ${targetDir}`);

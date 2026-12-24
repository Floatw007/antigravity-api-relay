import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const GH_TOKEN_CACHE_MS = 5 * 60 * 1000;
const MAX_NOTES_CHARS = 1200;

export interface CachedReleaseInfo {
  latestVersion: string;
  tagName: string;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string;
  archiveAssetName?: string;
  archiveAssetUrl?: string;
  archiveBrowserUrl?: string;
  checksumAssetUrl?: string;
  checksumBrowserUrl?: string;
  authRequired?: boolean;
  error?: string;
}

interface UpdaterSettings {
  autoCheck: boolean;
  autoUpdate: boolean;
  githubToken?: string;
  lastCheckAt?: string;
  lastResult?: CachedReleaseInfo;
}

export type TokenSource = 'env' | 'saved' | 'gh_cli' | 'none';

export interface UpdateStatusSnapshot {
  currentVersion: string;
  repo: string;
  autoCheck: boolean;
  autoUpdate: boolean;
  hasSavedToken: boolean;
  tokenSource: TokenSource;
  maskedToken: string;
  checking: boolean;
  updating: boolean;
  lastCheckAt?: string;
  updateAvailable: boolean;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string;
  authRequired?: boolean;
  justUpdatedTo?: string;
  error?: string;
}

export interface PluginUpdaterOptions {
  pluginName: string;
  displayName: string;
  repo: string;
  assetPrefix: string;
  fallbackVersion: string;
  dataDir: string;
  installDir: string;
  apiBaseUrl?: string;
  disableGhCliFallback?: boolean;
}

interface GitHubReleaseAsset {
  name?: string;
  url?: string;
  browser_download_url?: string;
}

interface GitHubReleaseResponse {
  tag_name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

function parseSemver(raw: string): { main: [number, number, number]; pre: string[] } | null {
  const cleaned = raw.trim().replace(/^[vV]/, '');
  if (!cleaned) return null;
  const [corePart] = cleaned.split('+');
  const dashIdx = corePart.indexOf('-');
  const numPart = dashIdx >= 0 ? corePart.slice(0, dashIdx) : corePart;
  const prePart = dashIdx >= 0 ? corePart.slice(dashIdx + 1) : '';
  const nums = numPart.split('.');
  if (nums.length === 0 || nums.length > 3) return null;
  const parsed: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (i < nums.length) {
      if (!/^\d+$/.test(nums[i])) return null;
      parsed[i] = Number.parseInt(nums[i], 10);
    }
  }
  const pre = prePart ? prePart.split('.').filter(Boolean) : [];
  return { main: parsed, pre };
}

/**
 * Compare two semantic version strings (with optional leading `v` and prerelease suffix).
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const na = a.trim().replace(/^[vV]/, '');
    const nb = b.trim().replace(/^[vV]/, '');
    if (na === nb) return 0;
    return na > nb ? 1 : -1;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa.main[i] !== pb.main[i]) {
      return pa.main[i] > pb.main[i] ? 1 : -1;
    }
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const av = Number.parseInt(ai, 10);
      const bv = Number.parseInt(bi, 10);
      if (av !== bv) return av > bv ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

function maskToken(token?: string): string {
  const t = token?.trim() ?? '';
  if (!t) return '';
  if (t.length <= 8) return '••••';
  const prefix = t.startsWith('ghp_') || t.startsWith('gho_') || t.startsWith('ghu_')
    ? t.slice(0, 4)
    : t.startsWith('github_pat_')
      ? 'github_pat_'
      : t.slice(0, 3);
  return `${prefix}••••${t.slice(-4)}`;
}

function isSafeArchiveEntry(entry: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(trimmed)) return false;
  if (trimmed.includes('\\')) return false;
  const normalized = trimmed.replace(/^\.\//, '');
  if (!normalized || normalized === '.') return true;
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  return true;
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (ent.isFile()) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
      if (ent.name === 'mcp-server.mjs') {
        try {
          fs.chmodSync(dstPath, 0o755);
        } catch {
          // ignore chmod error on non-posix filesystems
        }
      }
    }
  }
}

export class PluginUpdater {
  private readonly pluginName: string;
  private readonly displayName: string;
  private readonly repo: string;
  private readonly assetPrefix: string;
  private readonly fallbackVersion: string;
  private readonly dataDir: string;
  private readonly installDir: string;
  private readonly settingsPath: string;
  private readonly apiBaseUrl: string;
  private readonly disableGhCliFallback: boolean;

  private settings: UpdaterSettings;
  private checking = false;
  private updating = false;
  private justUpdatedTo: string | undefined;
  private transientError: string | undefined;
  private inFlightCheck: Promise<UpdateStatusSnapshot> | null = null;
  private inFlightUpdate: Promise<UpdateStatusSnapshot> | null = null;
  private ghTokenCache: { token: string | null; fetchedAt: number } | null = null;

  constructor(options: PluginUpdaterOptions) {
    this.pluginName = options.pluginName;
    this.displayName = options.displayName;
    this.repo = options.repo;
    this.assetPrefix = options.assetPrefix;
    this.fallbackVersion = options.fallbackVersion;
    this.dataDir = options.dataDir;
    this.installDir = options.installDir;
    this.settingsPath = path.join(options.dataDir, 'updater-settings.json');
    this.apiBaseUrl = (options.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
    this.disableGhCliFallback = Boolean(options.disableGhCliFallback);
    this.settings = this.loadSettings();
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  private loadSettings(): UpdaterSettings {
    const defaults: UpdaterSettings = {
      autoCheck: true,
      autoUpdate: false,
    };
    if (!fs.existsSync(this.settingsPath)) {
      return defaults;
    }
    try {
      const raw = fs.readFileSync(this.settingsPath, 'utf8').trim();
      if (!raw) return defaults;
      const parsed = JSON.parse(raw) as Partial<UpdaterSettings>;
      return {
        autoCheck: typeof parsed.autoCheck === 'boolean' ? parsed.autoCheck : true,
        autoUpdate: typeof parsed.autoUpdate === 'boolean' ? parsed.autoUpdate : false,
        githubToken:
          typeof parsed.githubToken === 'string' && parsed.githubToken.trim()
            ? parsed.githubToken.trim()
            : undefined,
        lastCheckAt: typeof parsed.lastCheckAt === 'string' ? parsed.lastCheckAt : undefined,
        lastResult:
          parsed.lastResult && typeof parsed.lastResult === 'object'
            ? (parsed.lastResult as CachedReleaseInfo)
            : undefined,
      };
    } catch {
      return defaults;
    }
  }

  private saveSettings(): void {
    this.ensureDir();
    const tmp = `${this.settingsPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.settingsPath);
    fs.chmodSync(this.settingsPath, 0o600);
  }

  public readCurrentVersion(): string {
    if (this.justUpdatedTo) return this.justUpdatedTo;
    const manifestPath = path.join(this.installDir, 'plugin.json');
    try {
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim().replace(/^[vV]/, '');
        }
      }
    } catch {
      // fall through
    }
    return this.fallbackVersion.replace(/^[vV]/, '');
  }

  private getSyncTokenInfo(): { token: string | null; source: TokenSource } {
    const envToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
    if (envToken) return { token: envToken, source: 'env' };
    if (this.settings.githubToken?.trim()) {
      return { token: this.settings.githubToken.trim(), source: 'saved' };
    }
    if (this.ghTokenCache && Date.now() - this.ghTokenCache.fetchedAt < GH_TOKEN_CACHE_MS) {
      if (this.ghTokenCache.token) return { token: this.ghTokenCache.token, source: 'gh_cli' };
    }
    return { token: null, source: 'none' };
  }

  private async resolveGitHubToken(): Promise<{ token: string | null; source: TokenSource }> {
    const envToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
    if (envToken) return { token: envToken, source: 'env' };

    if (this.settings.githubToken?.trim()) {
      return { token: this.settings.githubToken.trim(), source: 'saved' };
    }

    if (this.disableGhCliFallback) {
      return { token: null, source: 'none' };
    }

    if (this.ghTokenCache && Date.now() - this.ghTokenCache.fetchedAt < GH_TOKEN_CACHE_MS) {
      return {
        token: this.ghTokenCache.token,
        source: this.ghTokenCache.token ? 'gh_cli' : 'none',
      };
    }

    try {
      const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
        timeout: 4000,
      });
      const tok = stdout.trim() || null;
      this.ghTokenCache = { token: tok, fetchedAt: Date.now() };
      return { token: tok, source: tok ? 'gh_cli' : 'none' };
    } catch {
      this.ghTokenCache = { token: null, fetchedAt: Date.now() };
      return { token: null, source: 'none' };
    }
  }

  private buildSnapshot(): UpdateStatusSnapshot {
    const currentVersion = this.readCurrentVersion();
    const tokenInfo = this.getSyncTokenInfo();
    const last = this.settings.lastResult;
    const latestVersion = last?.latestVersion?.replace(/^[vV]/, '');
    const updateAvailable = Boolean(
      latestVersion && !this.justUpdatedTo && compareSemver(latestVersion, currentVersion) > 0,
    );

    return {
      currentVersion,
      repo: this.repo,
      autoCheck: this.settings.autoCheck,
      autoUpdate: this.settings.autoUpdate,
      hasSavedToken: Boolean(this.settings.githubToken?.trim()),
      tokenSource: tokenInfo.source,
      maskedToken: tokenInfo.token ? maskToken(tokenInfo.token) : '',
      checking: this.checking,
      updating: this.updating,
      lastCheckAt: this.settings.lastCheckAt,
      updateAvailable,
      latestVersion: latestVersion || undefined,
      releaseUrl: last?.releaseUrl,
      releaseNotes: last?.releaseNotes,
      publishedAt: last?.publishedAt,
      authRequired: last?.authRequired,
      justUpdatedTo: this.justUpdatedTo,
      error: this.transientError ?? last?.error,
    };
  }

  public getCachedStatus(): UpdateStatusSnapshot {
    return this.buildSnapshot();
  }

  public saveSettingsInput(input: {
    autoCheck?: boolean;
    autoUpdate?: boolean;
    githubToken?: string;
    clearToken?: boolean;
  }): UpdateStatusSnapshot {
    if (typeof input.autoCheck === 'boolean') {
      this.settings.autoCheck = input.autoCheck;
    }
    if (typeof input.autoUpdate === 'boolean') {
      this.settings.autoUpdate = input.autoUpdate;
    }
    if (input.clearToken) {
      delete this.settings.githubToken;
    } else if (typeof input.githubToken === 'string' && input.githubToken.trim()) {
      this.settings.githubToken = input.githubToken.trim();
      this.transientError = undefined;
      if (this.settings.lastResult?.authRequired) {
        this.settings.lastResult = undefined;
        this.settings.lastCheckAt = undefined;
      }
    }
    this.saveSettings();
    return this.buildSnapshot();
  }

  private isCacheFresh(): boolean {
    if (!this.settings.lastCheckAt || !this.settings.lastResult) return false;
    if (this.settings.lastResult.authRequired || this.settings.lastResult.error) return false;
    const ts = Date.parse(this.settings.lastCheckAt);
    if (!Number.isFinite(ts)) return false;
    return Date.now() - ts < CHECK_INTERVAL_MS;
  }

  public async checkForUpdates(options?: { force?: boolean }): Promise<UpdateStatusSnapshot> {
    if (!options?.force && this.isCacheFresh()) {
      const snap = this.buildSnapshot();
      if (
        snap.updateAvailable &&
        this.settings.autoUpdate &&
        !fs.existsSync(path.join(this.installDir, '.git')) &&
        this.settings.lastResult?.archiveAssetUrl &&
        this.settings.lastResult?.checksumAssetUrl
      ) {
        return this.applyUpdate();
      }
      return snap;
    }

    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    this.checking = true;
    this.transientError = undefined;
    this.inFlightCheck = this.runCheckInternal()
      .finally(() => {
        this.checking = false;
        this.inFlightCheck = null;
      });
    return this.inFlightCheck;
  }

  private async runCheckInternal(): Promise<UpdateStatusSnapshot> {
    const { token } = await this.resolveGitHubToken();
    const url = `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'antigravity-plugin-updater',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.transientError = `检查更新失败：${msg}`;
      return this.buildSnapshot();
    }

    const nowIso = new Date().toISOString();

    if (res.status === 401 || res.status === 403 || res.status === 404) {
      if (!token) {
        this.settings.lastCheckAt = nowIso;
        this.settings.lastResult = {
          latestVersion: this.readCurrentVersion(),
          tagName: '',
          authRequired: true,
          error:
            '当前仓库为私有仓库或尚未发布 Release。请运行 `gh auth login`、设置 `GH_TOKEN` 环境变量，或在下方更新设置中填入只读 GitHub Token（Contents: Read-only）。',
        };
        this.saveSettings();
        return this.buildSnapshot();
      }

      const errorMsg =
        res.status === 404
          ? '仓库暂未发布任何 GitHub Release（或当前 Token 缺少该仓库 Contents 只读权限）。'
          : `GitHub API 访问被拒绝（HTTP ${res.status}），请检查 Token 权限与有效期。`;
      this.settings.lastCheckAt = nowIso;
      this.settings.lastResult = {
        latestVersion: this.readCurrentVersion(),
        tagName: '',
        authRequired: res.status === 401 || res.status === 403,
        error: errorMsg,
      };
      this.saveSettings();
      return this.buildSnapshot();
    }

    if (!res.ok) {
      this.transientError = `GitHub API 返回异常（HTTP ${res.status}）`;
      return this.buildSnapshot();
    }

    const data = (await res.json()) as GitHubReleaseResponse;
    const tagName = (data.tag_name ?? '').trim();
    const latestVersion = tagName.replace(/^[vV]/, '');
    const assets = Array.isArray(data.assets) ? data.assets : [];

    const archiveAsset = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.startsWith(this.assetPrefix) &&
        a.name.endsWith('.tar.gz'),
    );
    const checksumAsset = assets.find((a) => a.name === 'SHA256SUMS.txt');

    const rawBody = typeof data.body === 'string' ? data.body.trim() : '';
    const releaseNotes =
      rawBody.length > MAX_NOTES_CHARS ? `${rawBody.slice(0, MAX_NOTES_CHARS)}…` : rawBody;

    this.settings.lastCheckAt = nowIso;
    this.settings.lastResult = {
      latestVersion: latestVersion || this.readCurrentVersion(),
      tagName,
      releaseUrl: data.html_url,
      releaseNotes: releaseNotes || undefined,
      publishedAt: data.published_at,
      archiveAssetName: archiveAsset?.name,
      archiveAssetUrl: archiveAsset?.url,
      archiveBrowserUrl: archiveAsset?.browser_download_url,
      checksumAssetUrl: checksumAsset?.url,
      checksumBrowserUrl: checksumAsset?.browser_download_url,
      authRequired: false,
      error: undefined,
    };
    this.saveSettings();

    const snap = this.buildSnapshot();
    if (
      snap.updateAvailable &&
      this.settings.autoUpdate &&
      !fs.existsSync(path.join(this.installDir, '.git')) &&
      (archiveAsset?.url || archiveAsset?.browser_download_url) &&
      (checksumAsset?.url || checksumAsset?.browser_download_url)
    ) {
      return this.applyUpdate();
    }

    return snap;
  }

  private async downloadGitHubAsset(
    assetUrl: string | undefined,
    browserDownloadUrl: string | undefined,
    token: string | null,
  ): Promise<Buffer> {
    if (token && assetUrl) {
      const res = await fetch(assetUrl, {
        headers: {
          Accept: 'application/octet-stream',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'antigravity-plugin-updater',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(60000),
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`下载 Release 资产重定向缺少 Location（HTTP ${res.status}）`);
        }
        // Strip Authorization header before following presigned S3 redirect
        const s3Res = await fetch(location, {
          headers: {
            'User-Agent': 'antigravity-plugin-updater',
          },
          signal: AbortSignal.timeout(60000),
        });
        if (!s3Res.ok) {
          throw new Error(`下载 Release 资产失败（HTTP ${s3Res.status}）`);
        }
        return Buffer.from(await s3Res.arrayBuffer());
      }

      if (!res.ok) {
        throw new Error(`下载 Release 资产失败（HTTP ${res.status}）`);
      }
      return Buffer.from(await res.arrayBuffer());
    }

    const fallbackUrl = browserDownloadUrl || assetUrl;
    if (!fallbackUrl) {
      throw new Error('Release 缺少可用的资产下载地址');
    }
    const res = await fetch(fallbackUrl, {
      headers: {
        'User-Agent': 'antigravity-plugin-updater',
      },
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new Error(`下载 Release 资产失败（HTTP ${res.status}）`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  public async applyUpdate(): Promise<UpdateStatusSnapshot> {
    if (this.inFlightUpdate) {
      return this.inFlightUpdate;
    }

    this.updating = true;
    this.transientError = undefined;
    this.inFlightUpdate = this.runUpdateInternal().finally(() => {
      this.updating = false;
      this.inFlightUpdate = null;
    });
    return this.inFlightUpdate;
  }

  private async runUpdateInternal(): Promise<UpdateStatusSnapshot> {
    if (fs.existsSync(path.join(this.installDir, '.git'))) {
      throw new Error('当前运行在 Git 源码目录中，已拦截自覆盖，请使用本地构建部署脚本。');
    }

    let last = this.settings.lastResult;
    if (!last || (!last.archiveAssetUrl && !last.archiveBrowserUrl) || (!last.checksumAssetUrl && !last.checksumBrowserUrl)) {
      await this.checkForUpdates({ force: true });
      last = this.settings.lastResult;
    }

    if (!last || !last.latestVersion) {
      throw new Error(last?.error || '未获取到可用的 Release 版本信息');
    }
    if (!last.archiveAssetName || (!last.archiveAssetUrl && !last.archiveBrowserUrl)) {
      throw new Error(`Release ${last.tagName || last.latestVersion} 缺少 ${this.assetPrefix}*.tar.gz 安装包`);
    }
    if (!last.checksumAssetUrl && !last.checksumBrowserUrl) {
      throw new Error(`Release ${last.tagName || last.latestVersion} 缺少 SHA256SUMS.txt 校验文件，已拒绝安装`);
    }

    const { token } = await this.resolveGitHubToken();
    const [archiveBuf, checksumBuf] = await Promise.all([
      this.downloadGitHubAsset(last.archiveAssetUrl, last.archiveBrowserUrl, token),
      this.downloadGitHubAsset(last.checksumAssetUrl, last.checksumBrowserUrl, token),
    ]);

    const checksumLines = checksumBuf.toString('utf8').split(/\r?\n/);
    let expectedHash = '';
    for (const line of checksumLines) {
      const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m && m[2].trim() === last.archiveAssetName) {
        expectedHash = m[1].toLowerCase();
        break;
      }
    }
    if (!expectedHash) {
      throw new Error(`SHA256SUMS.txt 中未找到 ${last.archiveAssetName} 的校验值，已拒绝安装`);
    }

    const actualHash = crypto.createHash('sha256').update(archiveBuf).digest('hex').toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`安装包 SHA256 校验失败（期望 ${expectedHash.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…），已中止更新`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upd-'));
    try {
      const archivePath = path.join(tmpDir, last.archiveAssetName);
      const stageDir = path.join(tmpDir, 'stage');
      fs.writeFileSync(archivePath, archiveBuf);
      fs.mkdirSync(stageDir, { recursive: true });

      const { stdout: listOut } = await execFileAsync('tar', ['-tzf', archivePath], {
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const entry of listOut.split(/\r?\n/)) {
        if (!isSafeArchiveEntry(entry)) {
          throw new Error(`安装包包含不安全路径（${entry}），已拦截更新`);
        }
      }

      await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir], {
        timeout: 30000,
      });

      const stagedManifestPath = path.join(stageDir, 'plugin.json');
      const stagedServerPath = path.join(stageDir, 'server', 'mcp-server.mjs');
      const stagedUiPath = path.join(stageDir, 'ui', 'app.html');
      if (
        !fs.existsSync(stagedManifestPath) ||
        !fs.existsSync(stagedServerPath) ||
        !fs.existsSync(stagedUiPath)
      ) {
        throw new Error('安装包缺少必需文件（plugin.json / server/mcp-server.mjs / ui/app.html），已中止更新');
      }

      const stagedManifest = JSON.parse(fs.readFileSync(stagedManifestPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (stagedManifest.name !== this.pluginName) {
        throw new Error(
          `安装包插件名不匹配（期望 ${this.pluginName}，实际 ${stagedManifest.name || '未知'}），已中止更新`,
        );
      }

      copyDirRecursive(stageDir, this.installDir);
      const installedVersion = (stagedManifest.version || last.latestVersion).replace(/^[vV]/, '');
      this.justUpdatedTo = installedVersion;
      this.transientError = undefined;
      return this.buildSnapshot();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

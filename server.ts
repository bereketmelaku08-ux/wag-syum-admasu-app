import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';

dotenv.config();

type ApkSourceType = 'permanent' | 'github' | 'local';

interface ApkRecord {
  id: string;
  appName: string;
  version: string;
  description: string;
  originalFilename: string;
  storedFilename: string;
  sizeBytes: number;
  status: 'staged' | 'published';
  uploadedAt: string;
  publishedAt: string | null;
  downloadCount: number;
  locked?: boolean;
  externalUrl?: string;
}

interface PublicApkDto {
  id: string;
  appName: string;
  version: string;
  description: string;
  originalFilename: string;
  sizeBytes: number;
  publishedAt: string | null;
  downloadCount: number;
  isPermanent?: boolean;
}

interface AdminApkDto extends PublicApkDto {
  status: 'staged' | 'published';
  uploadedAt: string;
  sourceType?: ApkSourceType;
}

interface SessionPayload {
  username: string;
  exp: number;
}

interface GitHubAsset {
  id: number;
  name: string;
  size: number;
  download_count: number;
  url: string;
  browser_download_url: string;
}

interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  created_at: string;
  published_at: string | null;
  assets: GitHubAsset[];
}

interface ParsedReleaseMeta {
  appName?: string;
  version?: string;
  description?: string;
  originalFilename?: string;
  locked?: boolean;
  externalUrl?: string;
  sizeBytes?: number;
}

interface PermanentManifestEntry {
  id?: string;
  appName?: string;
  version?: string;
  description?: string;
  filename?: string;
  externalUrl?: string;
  originalFilename?: string;
  sizeBytes?: number;
  publishedAt?: string;
}

interface ResolvedPermanentApp {
  dto: AdminApkDto;
  localPath?: string;
  externalUrl?: string;
}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const APK_DIR = path.resolve(DATA_DIR, 'apks');
const PERMANENT_APK_DIR = path.resolve(process.cwd(), 'permanent-apks');
const PERMANENT_MANIFEST_FILE = path.resolve(process.cwd(), 'permanent-apps.json');
const TMP_UPLOAD_DIR = path.resolve(os.tmpdir(), 'wagsiyum-apk-uploads');
const METADATA_FILE = path.resolve(DATA_DIR, 'apps.json');
const FIREBASE_CONFIG_FILE = path.resolve(process.cwd(), 'firebase-applet-config.json');

interface FirebasePublicConfig {
  projectId: string;
  databaseId: string;
}

function loadFirebasePublicConfig(): FirebasePublicConfig | null {
  try {
    if (!fs.existsSync(FIREBASE_CONFIG_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_FILE, 'utf8')) as {
      projectId?: string;
      firestoreDatabaseId?: string;
    };
    const projectId = (raw.projectId || '').trim();
    const databaseId = (raw.firestoreDatabaseId || '(default)').trim();
    if (!projectId || projectId.startsWith('remixed-')) return null;
    return { projectId, databaseId };
  } catch {
    return null;
  }
}

const FIREBASE_PUBLIC_CONFIG = loadFirebasePublicConfig();

fs.mkdirSync(APK_DIR, { recursive: true });
fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(METADATA_FILE)) {
  fs.writeFileSync(METADATA_FILE, JSON.stringify([], null, 2), 'utf8');
}

const DEFAULT_GITHUB_REPO = 'bereketmelaku08-ux/wag-syum-admasu-app';
const RENDER_GIT_REPO = (process.env.RENDER_GIT_REPO_SLUG || '').trim();
const RAW_GITHUB_REPO = (process.env.GITHUB_REPO || RENDER_GIT_REPO || DEFAULT_GITHUB_REPO)
  .trim()
  .replace(/^['"]|['"]$/g, '');
const GITHUB_REPO = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(RAW_GITHUB_REPO)
  ? RAW_GITHUB_REPO
  : DEFAULT_GITHUB_REPO;
const RAW_PUBLIC_MIRROR_REPO = (process.env.PUBLIC_APK_GITHUB_REPO || '')
  .trim()
  .replace(/^['"]|['"]$/g, '');
const PUBLIC_APK_GITHUB_REPO = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(RAW_PUBLIC_MIRROR_REPO)
  ? RAW_PUBLIC_MIRROR_REPO
  : '';
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '')
  .trim()
  .replace(/^['"]|['"]$/g, '');
const IS_VALID_GITHUB_TOKEN_FORMAT =
  /^(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{20,}|[0-9a-f]{40})$/.test(GITHUB_TOKEN);
let githubAuthRejected = false;
function isGitHubStorageActive(): boolean {
  return IS_VALID_GITHUB_TOKEN_FORMAT && !githubAuthRejected;
}

// Server-side credential verification using salted scrypt hash (no plaintext secret stored)
const DEFAULT_ADMIN_USERNAME = 'wag@siyum';
const DEFAULT_PASSWORD_HASH =
  'wagsiyum_2026_v2:f46f7508d58172301d9687746d433b5b3489f508d44879effe4d9359afdf7d398e43853e16d893f628a1b8c8932e9b947f7dc93ce32453d1493497027a007ef4';

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length > 0
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function verifyAdminCredentials(username: string, password: string): boolean {
  const inputUser = username.trim();
  const userBuf = Buffer.from(inputUser, 'utf8');
  const expectedUserBuf = Buffer.from(DEFAULT_ADMIN_USERNAME, 'utf8');
  const userMatches =
    userBuf.length === expectedUserBuf.length && crypto.timingSafeEqual(userBuf, expectedUserBuf);

  const [salt, storedHex] = DEFAULT_PASSWORD_HASH.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(storedHex, 'hex');
  const passwordMatches =
    derived.length === storedBuf.length && crypto.timingSafeEqual(derived, storedBuf);

  return userMatches && passwordMatches;
}

function createSessionToken(username: string): string {
  const payload: SessionPayload = {
    username,
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const decoded = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as SessionPayload;
    if (!decoded.username || typeof decoded.exp !== 'number' || decoded.exp < Date.now()) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'እባክዎ መጀመሪያ በአድሚን ይግቡ።' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const session = verifySessionToken(token);
  if (!session) {
    res.status(401).json({ error: 'የአድሚን ክፍለ ጊዜዎ አልቋል። እባክዎ እንደገና ይግቡ።' });
    return;
  }
  next();
}

function readRecords(): ApkRecord[] {
  try {
    const raw = fs.readFileSync(METADATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ApkRecord[]) : [];
  } catch {
    return [];
  }
}

function writeRecords(records: ApkRecord[]): void {
  const tmpPath = `${METADATA_FILE}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2), 'utf8');
  fs.renameSync(tmpPath, METADATA_FILE);
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._\-\u1200-\u137F ]+/g, '_').trim();
  if (!base) return 'wag-siyum-app.apk';
  return base.toLowerCase().endsWith('.apk') ? base : `${base}.apk`;
}

function sanitizeGitHubAssetFilename(name: string): string {
  const ascii = path.basename(name).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!ascii || ascii === '.apk') return 'wag-siyum-app.apk';
  return ascii.toLowerCase().endsWith('.apk') ? ascii : `${ascii}.apk`;
}

function resolveSafeApkPath(storedFilename: string): string | null {
  const safeBase = path.basename(storedFilename);
  if (!safeBase || !safeBase.endsWith('.apk')) return null;
  const resolved = path.resolve(APK_DIR, safeBase);
  if (!resolved.startsWith(APK_DIR + path.sep)) return null;
  return resolved;
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

function resolveSafePermanentApkPath(filename: string): string | null {
  const safeBase = path.basename(filename);
  if (!safeBase || !safeBase.toLowerCase().endsWith('.apk')) return null;
  const resolved = path.resolve(PERMANENT_APK_DIR, safeBase);
  if (!resolved.startsWith(PERMANENT_APK_DIR + path.sep)) return null;
  return resolved;
}

const ALLOWED_EXTERNAL_APK_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'drive.google.com',
  'drive.usercontent.google.com',
  'dl.dropboxusercontent.com',
  'www.dropbox.com',
]);

function parseAllowedExternalApkUrl(
  rawUrl: string
): { url: string; inferredFilename: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    net.isIP(host) !== 0 ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !ALLOWED_EXTERNAL_APK_HOSTS.has(host)
  ) {
    return null;
  }

  if (host === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const idParam = parsed.searchParams.get('id');
    const fileId = fileMatch?.[1] || (idParam && /^[a-zA-Z0-9_-]+$/.test(idParam) ? idParam : '');
    if (!fileId) return null;
    return {
      url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
      inferredFilename: 'wag-siyum-app.apk',
    };
  }

  if (host === 'drive.usercontent.google.com') {
    const idParam = parsed.searchParams.get('id');
    const fileId = idParam && /^[a-zA-Z0-9_-]+$/.test(idParam) ? idParam : '';
    if (!fileId) return null;
    return {
      url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
      inferredFilename: 'wag-siyum-app.apk',
    };
  }

  if (host === 'www.dropbox.com') {
    parsed.searchParams.set('dl', '1');
    const baseName = path.basename(parsed.pathname);
    return {
      url: parsed.toString(),
      inferredFilename: sanitizeFilename(baseName || 'wag-siyum-app.apk'),
    };
  }

  if (host === 'github.com') {
    const isReleaseAsset = /^\/[^/]+\/[^/]+\/releases\/download\/.+/i.test(parsed.pathname);
    const isRawApk = /^\/[^/]+\/[^/]+\/(?:raw|blob)\/.+\.apk$/i.test(parsed.pathname);
    if (!isReleaseAsset && !isRawApk) {
      return null;
    }
    if (isRawApk) {
      parsed.pathname = parsed.pathname.replace(/^(\/[^/]+\/[^/]+\/)blob(\/)/i, '$1raw$2');
    }
  }

  if (host === 'raw.githubusercontent.com' && !parsed.pathname.toLowerCase().endsWith('.apk')) {
    return null;
  }

  const lastSegment = decodeURIComponent(path.basename(parsed.pathname) || 'wag-siyum-app.apk');
  return {
    url: parsed.toString(),
    inferredFilename: sanitizeFilename(lastSegment),
  };
}

async function resolveGitHubReleaseTagInput(rawUrl: string): Promise<{
  externalUrl: string;
  originalFilename: string;
  sizeBytes: number;
  appName?: string;
  version?: string;
  description?: string;
} | null> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
    return null;
  }

  const tagMatch = parsed.pathname.match(/^\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\/releases\/tag\/([^/?#]+)\/?$/);
  const latestMatch = parsed.pathname.match(/^\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\/releases\/latest\/?$/);
  if (!tagMatch && !latestMatch) return null;

  let apiUrl = '';
  if (tagMatch) {
    const [, owner, repo, rawTag] = tagMatch;
    const tag = decodeURIComponent(rawTag);
    if (tag.includes('..') || !/^[a-zA-Z0-9._+\-/]+$/.test(tag)) {
      return null;
    }
    apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`;
  } else if (latestMatch) {
    const [, owner, repo] = latestMatch;
    apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  }

  const res = await fetch(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'WagSiyum-APK-Portal',
    },
  });
  if (!res.ok) return null;

  const release = (await res.json()) as GitHubRelease;
  const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
  if (!apkAsset) return null;
  const verified = parseAllowedExternalApkUrl(apkAsset.browser_download_url);
  if (!verified) return null;

  return {
    externalUrl: verified.url,
    originalFilename: sanitizeFilename(apkAsset.name),
    sizeBytes: apkAsset.size || 0,
    appName: release.name || undefined,
    version: release.tag_name || undefined,
    description: release.body ? release.body.replace(/<!--[\s\S]*?-->/g, '').trim() : undefined,
  };
}

const permanentDownloadCounts = new Map<string, number>();

function recordPermanentDownload(id: string): void {
  permanentDownloadCounts.set(id, (permanentDownloadCounts.get(id) || 0) + 1);
}

function loadPermanentCatalogApps(): ResolvedPermanentApp[] {
  const results: ResolvedPermanentApp[] = [];
  const coveredFilenames = new Set<string>();
  const seenIds = new Set<string>();

  if (fs.existsSync(PERMANENT_MANIFEST_FILE)) {
    try {
      const raw = fs.readFileSync(PERMANENT_MANIFEST_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (let idx = 0; idx < parsed.length; idx++) {
          const item = parsed[idx] as PermanentManifestEntry;
          const id =
            typeof item.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(item.id)
              ? item.id
              : `perm-manifest-${idx + 1}`;
          if (seenIds.has(id)) continue;

          if (typeof item.filename === 'string' && item.filename.trim().length > 0) {
            const safePath = resolveSafePermanentApkPath(item.filename.trim());
            if (!safePath || !fs.existsSync(safePath)) continue;
            const stat = fs.statSync(safePath);
            const baseFile = path.basename(safePath);
            coveredFilenames.add(baseFile);
            seenIds.add(id);
            const fallbackName = baseFile.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
            const publishedAt = item.publishedAt || stat.mtime.toISOString();
            results.push({
              localPath: safePath,
              dto: {
                id,
                appName: (item.appName || fallbackName || 'ዋግ ስዩም አፕሊኬሽን').slice(0, 100),
                version: (item.version || '1.0').slice(0, 32),
                description: (item.description || '').slice(0, 400),
                originalFilename: sanitizeFilename(item.originalFilename || baseFile),
                sizeBytes: stat.size,
                status: 'published',
                uploadedAt: publishedAt,
                publishedAt,
                downloadCount: permanentDownloadCounts.get(id) || 0,
                isPermanent: true,
                sourceType: 'permanent',
              },
            });
          } else if (typeof item.externalUrl === 'string' && item.externalUrl.trim().length > 0) {
            const verified = parseAllowedExternalApkUrl(item.externalUrl);
            if (!verified) continue;
            seenIds.add(id);
            const originalFilename = sanitizeFilename(item.originalFilename || verified.inferredFilename);
            const fallbackName = originalFilename.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
            const publishedAt = item.publishedAt || new Date().toISOString();
            results.push({
              externalUrl: verified.url,
              dto: {
                id,
                appName: (item.appName || fallbackName || 'ዋግ ስዩም አፕሊኬሽን').slice(0, 100),
                version: (item.version || '1.0').slice(0, 32),
                description: (item.description || '').slice(0, 400),
                originalFilename,
                sizeBytes: typeof item.sizeBytes === 'number' && item.sizeBytes > 0 ? item.sizeBytes : 0,
                status: 'published',
                uploadedAt: publishedAt,
                publishedAt,
                downloadCount: permanentDownloadCounts.get(id) || 0,
                isPermanent: true,
                sourceType: 'permanent',
              },
            });
          }
        }
      }
    } catch (err) {
      console.warn('Failed to parse permanent-apps.json:', err);
    }
  }

  if (fs.existsSync(PERMANENT_APK_DIR)) {
    try {
      const files = fs.readdirSync(PERMANENT_APK_DIR);
      for (const file of files) {
        if (!file.toLowerCase().endsWith('.apk') || coveredFilenames.has(file)) continue;
        const safePath = resolveSafePermanentApkPath(file);
        if (!safePath || !fs.existsSync(safePath)) continue;
        const stat = fs.statSync(safePath);
        if (!stat.isFile()) continue;
        const hash = crypto.createHash('sha256').update(file).digest('hex').slice(0, 10);
        const id = `perm-file-${hash}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const fallbackName = file.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
        const publishedAt = stat.mtime.toISOString();
        results.push({
          localPath: safePath,
          dto: {
            id,
            appName: fallbackName || 'ዋግ ስዩም አፕሊኬሽን',
            version: '1.0',
            description: '',
            originalFilename: sanitizeFilename(file),
            sizeBytes: stat.size,
            status: 'published',
            uploadedAt: publishedAt,
            publishedAt,
            downloadCount: permanentDownloadCounts.get(id) || 0,
            isPermanent: true,
            sourceType: 'permanent',
          },
        });
      }
    } catch (err) {
      console.warn('Failed to scan permanent-apks directory:', err);
    }
  }

  const envUrl = (process.env.PERMANENT_APK_URL || '').trim();
  if (envUrl) {
    const verified = parseAllowedExternalApkUrl(envUrl);
    if (verified && !seenIds.has('perm-env-app')) {
      const originalFilename = sanitizeFilename(verified.inferredFilename);
      const fallbackName = originalFilename.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
      const nowIso = new Date().toISOString();
      results.push({
        externalUrl: verified.url,
        dto: {
          id: 'perm-env-app',
          appName: (process.env.PERMANENT_APP_NAME || fallbackName || 'ዋግ ስዩም አድማሱ ወሰን አፕሊኬሽን')
            .trim()
            .slice(0, 100),
          version: (process.env.PERMANENT_APP_VERSION || '1.0').trim().slice(0, 32),
          description: (process.env.PERMANENT_APP_DESC || '').trim().slice(0, 400),
          originalFilename,
          sizeBytes: 0,
          status: 'published',
          uploadedAt: nowIso,
          publishedAt: nowIso,
          downloadCount: permanentDownloadCounts.get('perm-env-app') || 0,
          isPermanent: true,
          sourceType: 'permanent',
        },
      });
    }
  }

  return results;
}

const publicMirrorCache = new Map<
  string,
  { fetchedAt: number; etag?: string; items: ResolvedPermanentApp[] }
>();
const PUBLIC_MIRROR_TTL_MS = 60 * 1000;

async function fetchPublicMirrorRepo(
  repoSlug: string,
  forceRefresh = false
): Promise<ResolvedPermanentApp[]> {
  const cached = publicMirrorCache.get(repoSlug);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < PUBLIC_MIRROR_TTL_MS) {
    return cached.items;
  }

  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'WagSiyum-APK-Portal',
    };
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const res = await fetch(`https://api.github.com/repos/${repoSlug}/releases?per_page=20`, {
      headers,
    });

    if (res.status === 304 && cached) {
      publicMirrorCache.set(repoSlug, { ...cached, fetchedAt: Date.now() });
      return cached.items;
    }

    if (!res.ok) {
      publicMirrorCache.set(repoSlug, {
        fetchedAt: Date.now(),
        etag: cached?.etag,
        items: cached?.items || [],
      });
      return cached?.items || [];
    }

    const releases = (await res.json()) as GitHubRelease[];
    const mapped: ResolvedPermanentApp[] = [];
    for (const rel of releases) {
      if (rel.draft) continue;
      const apkAsset = rel.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
      const meta = parseReleaseMeta(rel, apkAsset);
      const rawDownloadUrl = apkAsset?.browser_download_url || meta.externalUrl || '';
      if (!rawDownloadUrl) continue;
      const verified = parseAllowedExternalApkUrl(rawDownloadUrl);
      if (!verified) continue;
      const id = `mirror-${rel.id}`;
      mapped.push({
        externalUrl: verified.url,
        dto: {
          id,
          appName: meta.appName || rel.name || (apkAsset ? apkAsset.name.replace(/\.apk$/i, '') : 'ዋግ ስዩም አፕሊኬሽን'),
          version: meta.version || rel.tag_name || '1.0',
          description: meta.description || '',
          originalFilename: sanitizeFilename(
            meta.originalFilename || (apkAsset ? apkAsset.name : verified.inferredFilename)
          ),
          sizeBytes: apkAsset ? apkAsset.size || 0 : meta.sizeBytes || 0,
          status: 'published',
          uploadedAt: rel.created_at,
          publishedAt: rel.published_at || rel.created_at,
          downloadCount:
            (apkAsset ? apkAsset.download_count || 0 : 0) + (permanentDownloadCounts.get(id) || 0),
          isPermanent: true,
          sourceType: 'permanent',
        },
      });
    }
    const nextEtag = res.headers.get('etag') || undefined;
    publicMirrorCache.set(repoSlug, { fetchedAt: Date.now(), etag: nextEtag, items: mapped });
    return mapped;
  } catch (err) {
    console.warn(`Public mirror fetch failed for ${repoSlug}:`, err);
    return cached?.items || [];
  }
}

async function fetchPublicMirrorApps(forceRefresh = false): Promise<ResolvedPermanentApp[]> {
  const reposToFetch: string[] = [];
  if (PUBLIC_APK_GITHUB_REPO) {
    if (!isGitHubStorageActive() || PUBLIC_APK_GITHUB_REPO.toLowerCase() !== GITHUB_REPO.toLowerCase()) {
      reposToFetch.push(PUBLIC_APK_GITHUB_REPO);
    }
  }
  if (
    !isGitHubStorageActive() &&
    GITHUB_REPO &&
    !reposToFetch.some((r) => r.toLowerCase() === GITHUB_REPO.toLowerCase())
  ) {
    reposToFetch.push(GITHUB_REPO);
  }
  if (reposToFetch.length === 0) return [];

  const lists = await Promise.all(
    reposToFetch.map((repo) => fetchPublicMirrorRepo(repo, forceRefresh))
  );
  return lists.flat();
}

async function getAllPermanentEntries(forceRefresh = false): Promise<ResolvedPermanentApp[]> {
  const localBuiltIns = loadPermanentCatalogApps();
  const mirrorApps = await fetchPublicMirrorApps(forceRefresh);
  const seen = new Set(localBuiltIns.map((e) => e.dto.id));
  const combined = [...localBuiltIns];
  for (const item of mirrorApps) {
    if (!seen.has(item.dto.id)) {
      seen.add(item.dto.id);
      combined.push(item);
    }
  }
  return combined;
}

interface FirestoreRestValue {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
  bytesValue?: string;
}

interface FirestoreRestDoc {
  name: string;
  fields?: Record<string, FirestoreRestValue>;
}

interface ResolvedFirestoreApp {
  dto: PublicApkDto;
  storageKind: 'external_link' | 'firestore_chunks';
  externalUrl?: string;
  chunkCount: number;
}

function mapFirestoreRestDoc(docObj: FirestoreRestDoc): ResolvedFirestoreApp | null {
  const f = docObj.fields;
  if (!f || f.status?.stringValue !== 'published') return null;

  const docId = f.id?.stringValue || path.basename(docObj.name);
  if (!docId || !/^[a-zA-Z0-9_-]+$/.test(docId)) return null;

  const storageKind =
    f.storageKind?.stringValue === 'firestore_chunks' ? 'firestore_chunks' : 'external_link';
  const chunkCount = Number(f.chunkCount?.integerValue ?? f.chunkCount?.doubleValue ?? 0);
  const rawUrl = f.externalUrl?.stringValue || '';
  const verifiedUrl = storageKind === 'external_link' ? parseAllowedExternalApkUrl(rawUrl) : null;

  if (storageKind === 'external_link' && !verifiedUrl) return null;
  if (storageKind === 'firestore_chunks' && (!Number.isFinite(chunkCount) || chunkCount <= 0)) {
    return null;
  }

  const sizeBytes = Number(f.sizeBytes?.integerValue ?? f.sizeBytes?.doubleValue ?? 0);
  const baseCount = Number(f.downloadCount?.integerValue ?? f.downloadCount?.doubleValue ?? 0);
  const publishedAt = f.publishedAt?.timestampValue || new Date().toISOString();

  return {
    dto: {
      id: docId,
      appName: (f.appName?.stringValue || 'ዋግ ስዩም አፕሊኬሽን').slice(0, 100),
      version: (f.version?.stringValue || '1.0').slice(0, 32),
      description: (f.description?.stringValue || '').slice(0, 400),
      originalFilename: sanitizeFilename(
        f.originalFilename?.stringValue || verifiedUrl?.inferredFilename || 'wag-siyum-app.apk'
      ),
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
      publishedAt,
      downloadCount:
        (Number.isFinite(baseCount) ? baseCount : 0) + (permanentDownloadCounts.get(docId) || 0),
      isPermanent: true,
    },
    storageKind,
    externalUrl: verifiedUrl?.url,
    chunkCount: Math.max(0, Math.floor(chunkCount)),
  };
}

async function fetchPublishedFirestoreAppsList(): Promise<PublicApkDto[]> {
  if (!FIREBASE_PUBLIC_CONFIG) return [];
  try {
    const { projectId, databaseId } = FIREBASE_PUBLIC_CONFIG;
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents:runQuery`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'apps' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'status' },
              op: 'EQUAL',
              value: { stringValue: 'published' },
            },
          },
        },
      }),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as { document?: FirestoreRestDoc }[];
    const mapped: PublicApkDto[] = [];
    for (const row of rows) {
      if (!row.document) continue;
      const entry = mapFirestoreRestDoc(row.document);
      if (entry) mapped.push(entry.dto);
    }
    return mapped;
  } catch (err) {
    console.warn('Firestore REST list warning:', err);
    return [];
  }
}

async function fetchPublishedFirestoreAppById(id: string): Promise<ResolvedFirestoreApp | null> {
  if (!FIREBASE_PUBLIC_CONFIG || !/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  try {
    const { projectId, databaseId } = FIREBASE_PUBLIC_CONFIG;
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/apps/${encodeURIComponent(id)}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const docObj = (await res.json()) as FirestoreRestDoc;
    return mapFirestoreRestDoc(docObj);
  } catch (err) {
    console.warn('Firestore REST get warning:', err);
    return null;
  }
}

async function fetchFirestoreChunkBuffer(appId: string, chunkIndex: number): Promise<Buffer | null> {
  if (!FIREBASE_PUBLIC_CONFIG) return null;
  const { projectId, databaseId } = FIREBASE_PUBLIC_CONFIG;
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/apps/${encodeURIComponent(appId)}/chunks/${chunkIndex}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const docObj = (await res.json()) as FirestoreRestDoc;
  const b64 = docObj.fields?.payload?.bytesValue;
  if (typeof b64 !== 'string' || !b64) return null;
  return Buffer.from(b64, 'base64');
}

// --- GitHub Releases permanent storage helpers ---
let cachedRepoPrivate: boolean | null = null;

async function githubApiFetch<T>(apiPath: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`https://api.github.com${apiPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'WagSiyum-APK-Portal',
      ...(init.headers || {}),
    },
  });

  if (!res.ok) {
    if (res.status === 401) {
      githubAuthRejected = true;
    }
    const errText = await res.text().catch(() => '');
    throw new Error(`GitHub API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

async function isGitHubRepoPrivate(): Promise<boolean> {
  if (cachedRepoPrivate !== null) return cachedRepoPrivate;
  const repoInfo = await githubApiFetch<{ private: boolean }>(`/repos/${GITHUB_REPO}`);
  cachedRepoPrivate = Boolean(repoInfo.private);
  return cachedRepoPrivate;
}

function buildReleaseBody(meta: ParsedReleaseMeta): string {
  const cleanDesc = (meta.description || '').trim();
  const payload = JSON.stringify({
    appName: meta.appName,
    version: meta.version,
    description: cleanDesc,
    originalFilename: meta.originalFilename,
    ...(meta.locked ? { locked: true } : {}),
    ...(meta.externalUrl ? { externalUrl: meta.externalUrl } : {}),
    ...(typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0 ? { sizeBytes: meta.sizeBytes } : {}),
  });
  return `${cleanDesc ? `${cleanDesc}\n\n` : ''}<!-- WAGSIYUM_META:${payload} -->`;
}

function parseReleaseMeta(release: GitHubRelease, apkAsset?: GitHubAsset): ParsedReleaseMeta {
  const body = release.body || '';
  const match = body.match(/<!--\s*WAGSIYUM_META:([\s\S]*?)\s*-->/);
  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1]) as ParsedReleaseMeta;
      return parsed;
    } catch {
      // Fall through to defaults
    }
  }
  return {
    appName: release.name || (apkAsset ? apkAsset.name.replace(/\.apk$/i, '') : 'ዋግ ስዩም አፕሊኬሽን'),
    version: release.tag_name || '1.0',
    description: body.replace(/<!--[\s\S]*?-->/g, '').trim(),
    originalFilename: apkAsset ? apkAsset.name : 'wag-siyum-app.apk',
  };
}

function mapReleaseToAdminDto(release: GitHubRelease): AdminApkDto | null {
  const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
  const meta = parseReleaseMeta(release, apkAsset);
  const verifiedExternal = meta.externalUrl ? parseAllowedExternalApkUrl(meta.externalUrl) : null;
  if (!apkAsset && !verifiedExternal) return null;

  const id = String(release.id);
  const baseCount = apkAsset ? apkAsset.download_count || 0 : permanentDownloadCounts.get(id) || 0;
  return {
    id,
    appName:
      meta.appName ||
      release.name ||
      (apkAsset ? apkAsset.name.replace(/\.apk$/i, '') : 'ዋግ ስዩም አፕሊኬሽን'),
    version: meta.version || release.tag_name || '1.0',
    description: meta.description || '',
    originalFilename:
      meta.originalFilename ||
      (apkAsset ? apkAsset.name : verifiedExternal?.inferredFilename || 'wag-siyum-app.apk'),
    sizeBytes: apkAsset ? apkAsset.size : meta.sizeBytes || 0,
    status: release.draft ? 'staged' : 'published',
    uploadedAt: release.created_at,
    publishedAt: release.draft ? null : release.published_at || release.created_at,
    downloadCount: baseCount,
    isPermanent: Boolean(meta.locked),
    sourceType: 'github',
  };
}

async function listGitHubReleases(): Promise<GitHubRelease[]> {
  return githubApiFetch<GitHubRelease[]>(`/repos/${GITHUB_REPO}/releases?per_page=50`);
}

// Multer writes uploaded APKs temporarily to disk (zero RAM bloat for large files)
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, isGitHubStorageActive() ? TMP_UPLOAD_DIR : APK_DIR);
  },
  filename: (_req, _file, cb) => {
    const id = crypto.randomUUID();
    cb(null, `${id}.apk`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 250 * 1024 * 1024, // 250 MB max APK size
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext !== '.apk') {
      cb(new Error('እባክዎ ትክክለኛ የኤፒኬ (.apk) ፋይል ብቻ ይምረጡ።'));
      return;
    }
    cb(null, true);
  },
});

function getPublicBaseUrl(req: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  const host = req.get('host') || `localhost:${PORT}`;
  return `${req.protocol}://${host}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/robots.txt', (req, res) => {
    const baseUrl = getPublicBaseUrl(req);
    res.type('text/plain');
    res.send(`User-agent: *\nAllow: /\nDisallow: /api/admin/\nSitemap: ${baseUrl}/sitemap.xml\n`);
  });

  app.get('/sitemap.xml', (req, res) => {
    const baseUrl = getPublicBaseUrl(req);
    const today = new Date().toISOString().split('T')[0];
    res.type('application/xml');
    res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        `  <url>\n` +
        `    <loc>${escapeXml(baseUrl + '/')}</loc>\n` +
        `    <lastmod>${today}</lastmod>\n` +
        `    <changefreq>weekly</changefreq>\n` +
        `    <priority>1.0</priority>\n` +
        `  </url>\n` +
        `</urlset>\n`
    );
  });

  // Health check endpoint for uptime monitoring
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  // Public API: get published APKs (no login required)
  app.get('/api/apps', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const forceRefresh = req.query.refresh === '1';
      const permanentEntries = await getAllPermanentEntries(forceRefresh);
      const permanentPublic: PublicApkDto[] = permanentEntries.map(
        ({ dto: { status: _status, uploadedAt: _uploadedAt, sourceType: _sourceType, ...pub } }) => pub
      );

      let dynamicPublic: PublicApkDto[] = [];
      let loadedFromGitHub = false;

      if (isGitHubStorageActive()) {
        try {
          const releases = await listGitHubReleases();
          dynamicPublic = releases
            .filter((r) => !r.draft)
            .map(mapReleaseToAdminDto)
            .filter((item): item is AdminApkDto => item !== null)
            .sort((a, b) => {
              const tA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
              const tB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
              return tB - tA;
            })
            .map(({ status: _status, uploadedAt: _uploadedAt, sourceType: _sourceType, ...pub }) => pub);
          loadedFromGitHub = true;
        } catch (err) {
          console.warn('GitHub releases fetch failed, falling back to local storage:', err);
        }
      }

      if (!loadedFromGitHub) {
        dynamicPublic = readRecords()
          .filter((item) => item.status === 'published')
          .sort((a, b) => {
            const tA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
            const tB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
            return tB - tA;
          })
          .map((item) => ({
            id: item.id,
            appName: item.appName,
            version: item.version,
            description: item.description,
            originalFilename: item.originalFilename,
            sizeBytes: item.sizeBytes,
            publishedAt: item.publishedAt,
            downloadCount: item.downloadCount,
            isPermanent: Boolean(item.locked),
          }));
      }

      const seenIds = new Set(permanentPublic.map((a) => a.id));
      const firestorePublic = await fetchPublishedFirestoreAppsList();
      const merged: PublicApkDto[] = [...permanentPublic];
      for (const fsItem of firestorePublic) {
        if (!seenIds.has(fsItem.id)) {
          seenIds.add(fsItem.id);
          merged.push(fsItem);
        }
      }
      for (const dynItem of dynamicPublic) {
        if (!seenIds.has(dynItem.id)) {
          seenIds.add(dynItem.id);
          merged.push(dynItem);
        }
      }
      res.json({ apps: merged });
    } catch (err) {
      console.error('Failed to fetch public apps:', err);
      res.status(500).json({ error: 'አፕሊኬሽኖችን ማምጣት አልተቻለም።' });
    }
  });

  // Public API: download a published APK file
  app.get('/api/apps/:id/download', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { id } = req.params;

    let permanentEntries = await getAllPermanentEntries(false);
    let permanentMatch = permanentEntries.find((entry) => entry.dto.id === id);
    if (!permanentMatch && id.startsWith('mirror-')) {
      permanentEntries = await getAllPermanentEntries(true);
      permanentMatch = permanentEntries.find((entry) => entry.dto.id === id);
    }
    if (permanentMatch) {
      if (permanentMatch.localPath) {
        const safePermPath = resolveSafePermanentApkPath(path.basename(permanentMatch.localPath));
        if (!safePermPath || !fs.existsSync(safePermPath)) {
          res.status(404).json({ error: 'የኤፒኬ ፋይሉ አልተገኘም።' });
          return;
        }
        recordPermanentDownload(id);
        const downloadName = sanitizeFilename(permanentMatch.dto.originalFilename);
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${downloadName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.sendFile(safePermPath);
        return;
      }

      if (permanentMatch.externalUrl) {
        const verified = parseAllowedExternalApkUrl(permanentMatch.externalUrl);
        if (!verified) {
          res.status(404).json({ error: 'ይህ አፕሊኬሽን አልተገኘም።' });
          return;
        }
        recordPermanentDownload(id);
        res.redirect(302, verified.url);
        return;
      }
    }

    const firestoreApp = await fetchPublishedFirestoreAppById(id);
    if (firestoreApp) {
      if (firestoreApp.storageKind === 'external_link' && firestoreApp.externalUrl) {
        const verified = parseAllowedExternalApkUrl(firestoreApp.externalUrl);
        if (!verified) {
          res.status(404).json({ error: 'ይህ አፕሊኬሽን አልተገኘም።' });
          return;
        }
        recordPermanentDownload(id);
        res.redirect(302, verified.url);
        return;
      }

      if (firestoreApp.storageKind === 'firestore_chunks' && firestoreApp.chunkCount > 0) {
        let clientAborted = false;
        req.on('close', () => {
          clientAborted = true;
        });

        const downloadName = sanitizeFilename(firestoreApp.dto.originalFilename);
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${downloadName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        );
        if (firestoreApp.dto.sizeBytes > 0) {
          res.setHeader('Content-Length', String(firestoreApp.dto.sizeBytes));
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');

        try {
          const BATCH = 3;
          for (let start = 0; start < firestoreApp.chunkCount; start += BATCH) {
            if (clientAborted) return;
            const indices: number[] = [];
            for (let i = start; i < Math.min(start + BATCH, firestoreApp.chunkCount); i++) {
              indices.push(i);
            }
            const buffers = await Promise.all(
              indices.map((chunkIdx) => fetchFirestoreChunkBuffer(id, chunkIdx))
            );
            for (const buf of buffers) {
              if (clientAborted) return;
              if (!buf) {
                if (!res.headersSent) {
                  res.status(502).json({ error: 'የኤፒኬ ፋይሉን ከDatabase ማምጣት አልተቻለም።' });
                } else {
                  res.destroy();
                }
                return;
              }
              const ok = res.write(buf);
              if (!ok) {
                await new Promise<void>((resolve) => res.once('drain', resolve));
              }
            }
          }
          recordPermanentDownload(id);
          res.end();
        } catch (err) {
          console.error('Firestore chunk stream error:', err);
          if (!res.headersSent) {
            res.status(502).json({ error: 'የኤፒኬ ፋይሉን ማውረድ አልተቻለም።' });
          } else {
            res.destroy();
          }
        }
        return;
      }
    }

    if (isGitHubStorageActive() && /^\d+$/.test(id)) {
      try {
        const release = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`);
        if (release.draft) {
          res.status(404).json({ error: 'ይህ አፕሊኬሽን አልተገኘም።' });
          return;
        }
        const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
        const meta = parseReleaseMeta(release, apkAsset);

        if (!apkAsset) {
          if (meta.externalUrl) {
            const verified = parseAllowedExternalApkUrl(meta.externalUrl);
            if (verified) {
              recordPermanentDownload(id);
              res.redirect(302, verified.url);
              return;
            }
          }
          res.status(404).json({ error: 'የኤፒኬ ፋይሉ አልተገኘም።' });
          return;
        }

        const isPrivate = await isGitHubRepoPrivate();
        if (!isPrivate) {
          res.redirect(302, apkAsset.browser_download_url);
          return;
        }

        // Stream asset for private repos
        const assetRes = await fetch(apkAsset.url, {
          headers: {
            Authorization: `Bearer ${GITHUB_TOKEN}`,
            Accept: 'application/octet-stream',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'WagSiyum-APK-Portal',
          },
        });
        if (!assetRes.ok || !assetRes.body) {
          res.status(502).json({ error: 'ፋይሉን ማውረድ አልተቻለም።' });
          return;
        }
        const downloadName = sanitizeFilename(meta.originalFilename || apkAsset.name);
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${downloadName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        Readable.fromWeb(assetRes.body as unknown as import('node:stream/web').ReadableStream).pipe(res);
        return;
      } catch (err) {
        console.error('GitHub download error:', err);
        res.status(404).json({ error: 'ይህ አፕሊኬሽን አልተገኘም።' });
        return;
      }
    }

    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ልክ ያልሆነ መለያ።' });
      return;
    }

    const records = readRecords();
    const index = records.findIndex((item) => item.id === id && item.status === 'published');
    if (index === -1) {
      res.status(404).json({ error: 'ይህ አፕሊኬሽን አልተገኘም።' });
      return;
    }

    const record = records[index];
    if (record.externalUrl) {
      const verified = parseAllowedExternalApkUrl(record.externalUrl);
      if (!verified) {
        res.status(404).json({ error: 'የኤፒኬ ፋይሉ አልተገኘም።' });
        return;
      }
      records[index] = {
        ...record,
        downloadCount: record.downloadCount + 1,
      };
      writeRecords(records);
      res.redirect(302, verified.url);
      return;
    }

    const safePath = resolveSafeApkPath(record.storedFilename);
    if (!safePath || !fs.existsSync(safePath)) {
      res.status(404).json({ error: 'የኤፒኬ ፋይሉ በሰርቨሩ ላይ አልተገኘም።' });
      return;
    }

    records[index] = {
      ...record,
      downloadCount: record.downloadCount + 1,
    };
    writeRecords(records);

    const downloadName = sanitizeFilename(record.originalFilename);
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${downloadName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(safePath);
  });

  // Admin Login
  app.post('/api/admin/login', (req, res) => {
    const body = req.body as { username?: unknown; password?: unknown };
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      res.status(400).json({ error: 'እባክዎ የተጠቃሚ ስም እና የይለፍ ቃል ያስገቡ።' });
      return;
    }

    if (!verifyAdminCredentials(body.username, body.password)) {
      res.status(401).json({ error: 'የተሳሳተ የተጠቃሚ ስም ወይም የይለፍ ቃል ነው።' });
      return;
    }

    const token = createSessionToken(body.username.trim());
    res.json({
      token,
      username: body.username.trim(),
    });
  });

  // Admin: Verify session
  app.get('/api/admin/session', requireAdmin, (_req, res) => {
    res.json({ ok: true });
  });

  // Admin: List all APKs (permanent + staged + published)
  app.get('/api/admin/apps', requireAdmin, async (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const permanentApps = (await getAllPermanentEntries(true)).map((entry) => entry.dto);

      let storageReason: 'active' | 'missing_token' | 'invalid_token' | 'auth_rejected' | 'repo_error' =
        !GITHUB_TOKEN
          ? 'missing_token'
          : !IS_VALID_GITHUB_TOKEN_FORMAT
            ? 'invalid_token'
            : githubAuthRejected
              ? 'auth_rejected'
              : 'active';

      if (isGitHubStorageActive()) {
        try {
          const releases = await listGitHubReleases();
          const ghApps = releases
            .map(mapReleaseToAdminDto)
            .filter((item): item is AdminApkDto => item !== null)
            .sort((a, b) => Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt));
          const seenIds = new Set(permanentApps.map((a) => a.id));
          res.json({
            apps: [...permanentApps, ...ghApps.filter((a) => !seenIds.has(a.id))],
            storageMode: 'github',
            storageReason: 'active',
            storageRepo: GITHUB_REPO,
          });
          return;
        } catch (err) {
          console.warn('GitHub admin list failed, falling back to local storage:', err);
          storageReason = githubAuthRejected ? 'auth_rejected' : 'repo_error';
        }
      }

      const records: AdminApkDto[] = readRecords()
        .sort((a, b) => Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt))
        .map((item) => ({
          id: item.id,
          appName: item.appName,
          version: item.version,
          description: item.description,
          originalFilename: item.originalFilename,
          sizeBytes: item.sizeBytes,
          status: item.status,
          uploadedAt: item.uploadedAt,
          publishedAt: item.publishedAt,
          downloadCount: item.downloadCount,
          isPermanent: Boolean(item.locked),
          sourceType: 'local',
        }));

      const seenIds = new Set(permanentApps.map((a) => a.id));
      res.json({
        apps: [...permanentApps, ...records.filter((a) => !seenIds.has(a.id))],
        storageMode: 'local',
        storageReason,
        storageRepo: GITHUB_REPO,
      });
    } catch (err) {
      console.error('Failed to fetch admin apps:', err);
      res.status(500).json({ error: 'የአፕሊኬሽኖችን ዝርዝር ማምጣት አልተቻለም።' });
    }
  });

  // Admin: Upload APK file (starts in 'staged' / draft state until admin clicks 'ልቀቅ')
  app.post('/api/admin/upload', requireAdmin, upload.single('apk'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'እባክዎ የኤፒኬ (.apk) ፋይል ይምረጡ።' });
      return;
    }

    const body = req.body as {
      appName?: unknown;
      version?: unknown;
      description?: unknown;
    };

    const originalFilename = sanitizeFilename(file.originalname || 'app.apk');
    const fallbackName = originalFilename.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
    const appName =
      typeof body.appName === 'string' && body.appName.trim().length > 0
        ? body.appName.trim().slice(0, 100)
        : fallbackName || 'ዋግ ስዩም አድማሱ ወሰን አፕሊኬሽን';
    const version =
      typeof body.version === 'string' && body.version.trim().length > 0
        ? body.version.trim().slice(0, 32)
        : '1.0';
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 400) : '';

    if (isGitHubStorageActive()) {
      let createdReleaseId: number | null = null;
      try {
        const tagName = `apk-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const release = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag_name: tagName,
            name: appName,
            body: buildReleaseBody({ appName, version, description, originalFilename }),
            draft: true,
            prerelease: false,
          }),
        });
        createdReleaseId = release.id;

        const assetName = sanitizeGitHubAssetFilename(originalFilename);
        const uploadUrl = `https://uploads.github.com/repos/${GITHUB_REPO}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`;
        const webStream = Readable.toWeb(fs.createReadStream(file.path));

        const assetRes = await fetch(uploadUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': String(file.size),
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'WagSiyum-APK-Portal',
          },
          body: webStream as unknown as BodyInit,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' });

        if (!assetRes.ok) {
          const errText = await assetRes.text().catch(() => '');
          throw new Error(`Asset upload failed (${assetRes.status}): ${errText.slice(0, 200)}`);
        }

        const uploadedAsset = (await assetRes.json()) as GitHubAsset;
        const appDto: AdminApkDto = {
          id: String(release.id),
          appName,
          version,
          description,
          originalFilename,
          sizeBytes: uploadedAsset.size || file.size,
          status: 'staged',
          uploadedAt: release.created_at,
          publishedAt: null,
          downloadCount: 0,
        };

        res.status(201).json({ app: appDto });
      } catch (err) {
        console.error('GitHub release upload error:', err);
        if (createdReleaseId !== null) {
          await githubApiFetch(`/repos/${GITHUB_REPO}/releases/${createdReleaseId}`, {
            method: 'DELETE',
          }).catch(() => undefined);
        }
        res.status(502).json({
          error: 'ፋይሉን ወደ GitHub ቋሚ ማከማቻ መጫን አልተቻለም። እባክዎ የGITHUB_TOKEN ፍቃድን ያረጋግጡ።',
        });
      } finally {
        safeUnlink(file.path);
      }
      return;
    }

    const id = path.basename(file.filename, '.apk');
    const newRecord: ApkRecord = {
      id,
      appName,
      version,
      description,
      originalFilename,
      storedFilename: file.filename,
      sizeBytes: file.size,
      status: 'staged',
      uploadedAt: new Date().toISOString(),
      publishedAt: null,
      downloadCount: 0,
    };

    const records = readRecords();
    records.unshift(newRecord);
    writeRecords(records);

    res.status(201).json({ app: newRecord });
  });

  // Admin: Register a permanent locked APK from a verified HTTPS release link (GitHub Releases / Drive)
  app.post('/api/admin/permanent-link', requireAdmin, async (req, res) => {
    const body = (req.body || {}) as {
      apkUrl?: unknown;
      appName?: unknown;
      version?: unknown;
      description?: unknown;
    };

    if (typeof body.apkUrl !== 'string' || !body.apkUrl.trim()) {
      res.status(400).json({ error: 'እባክዎ ትክክለኛ የGitHub Release ወይም የGoogle Drive APK ሊንክ ያስገቡ።' });
      return;
    }

    const rawUrl = body.apkUrl.trim();
    let resolvedUrl = '';
    let resolvedFilename = 'wag-siyum-app.apk';
    let resolvedSizeBytes = 0;
    let resolvedName: string | undefined;
    let resolvedVersion: string | undefined;
    let resolvedDesc: string | undefined;

    const directCheck = parseAllowedExternalApkUrl(rawUrl);
    if (directCheck) {
      resolvedUrl = directCheck.url;
      resolvedFilename = directCheck.inferredFilename;
    } else {
      const releaseCheck = await resolveGitHubReleaseTagInput(rawUrl);
      if (!releaseCheck) {
        res.status(400).json({
          error:
            'ሊንኩ ትክክለኛ አይደለም። እባክዎ ከGitHub Releases (.apk asset ወይም /releases/tag/ ሊንክ)፣ Google Drive ወይም Dropbox የተወሰደ HTTPS ሊንክ ያስገቡ።',
        });
        return;
      }
      resolvedUrl = releaseCheck.externalUrl;
      resolvedFilename = releaseCheck.originalFilename;
      resolvedSizeBytes = releaseCheck.sizeBytes;
      resolvedName = releaseCheck.appName;
      resolvedVersion = releaseCheck.version;
      resolvedDesc = releaseCheck.description;
    }

    const fallbackName = resolvedFilename.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
    const appName =
      typeof body.appName === 'string' && body.appName.trim().length > 0
        ? body.appName.trim().slice(0, 100)
        : resolvedName || fallbackName || 'ዋግ ስዩም አድማሱ ወሰን አፕሊኬሽን';
    const version =
      typeof body.version === 'string' && body.version.trim().length > 0
        ? body.version.trim().slice(0, 32)
        : resolvedVersion || '1.0';
    const description =
      typeof body.description === 'string' && body.description.trim().length > 0
        ? body.description.trim().slice(0, 400)
        : (resolvedDesc || '').slice(0, 400);

    if (isGitHubStorageActive()) {
      try {
        const tagName = `perm-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const release = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag_name: tagName,
            name: appName,
            body: buildReleaseBody({
              appName,
              version,
              description,
              originalFilename: resolvedFilename,
              locked: true,
              externalUrl: resolvedUrl,
              sizeBytes: resolvedSizeBytes,
            }),
            draft: false,
            prerelease: false,
          }),
        });
        const dto = mapReleaseToAdminDto(release);
        if (!dto) {
          throw new Error('Failed to map permanent release');
        }
        res.status(201).json({ app: dto, persistedIn: 'github' });
        return;
      } catch (err) {
        console.error('Failed to persist permanent link on GitHub:', err);
        res.status(502).json({
          error: 'ቋሚ ሊንኩን GitHub ላይ ማስቀመጥ አልተቻለም። እባክዎ የGITHUB_TOKEN ፍቃድን ያረጋግጡ።',
        });
        return;
      }
    }

    const id = `perm-link-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const newRecord: ApkRecord = {
      id,
      appName,
      version,
      description,
      originalFilename: resolvedFilename,
      storedFilename: '',
      sizeBytes: resolvedSizeBytes,
      status: 'published',
      uploadedAt: nowIso,
      publishedAt: nowIso,
      downloadCount: 0,
      locked: true,
      externalUrl: resolvedUrl,
    };

    const records = readRecords();
    records.unshift(newRecord);
    writeRecords(records);

    res.status(201).json({
      app: {
        id: newRecord.id,
        appName: newRecord.appName,
        version: newRecord.version,
        description: newRecord.description,
        originalFilename: newRecord.originalFilename,
        sizeBytes: newRecord.sizeBytes,
        status: newRecord.status,
        uploadedAt: newRecord.uploadedAt,
        publishedAt: newRecord.publishedAt,
        downloadCount: newRecord.downloadCount,
        isPermanent: true,
        sourceType: 'local',
      } satisfies AdminApkDto,
      persistedIn: 'local',
    });
  });

  // Admin: Lock an already-published APK so admin cannot delete or unpublish it
  app.post('/api/admin/apps/:id/lock', requireAdmin, async (req, res) => {
    const { id } = req.params;

    const permanentEntries = await getAllPermanentEntries();
    const existingPermanent = permanentEntries.find((entry) => entry.dto.id === id);
    if (existingPermanent) {
      res.json({ app: existingPermanent.dto });
      return;
    }

    if (isGitHubStorageActive() && /^\d+$/.test(id)) {
      try {
        const release = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`);
        if (release.draft) {
          res.status(400).json({ error: 'ለመቆለፍ መጀመሪያ አፕሊኬሽኑን «ልቀቅ» ብለው መልቀቅ አለብዎት።' });
          return;
        }
        const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
        const meta = parseReleaseMeta(release, apkAsset);
        const updatedBody = buildReleaseBody({
          ...meta,
          appName: meta.appName || release.name || undefined,
          version: meta.version || release.tag_name || '1.0',
          originalFilename:
            meta.originalFilename || (apkAsset ? apkAsset.name : 'wag-siyum-app.apk'),
          locked: true,
        });
        const updated = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: updatedBody }),
        });
        const dto = mapReleaseToAdminDto(updated);
        if (!dto) {
          res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
          return;
        }
        res.json({ app: dto });
        return;
      } catch (err) {
        console.error('GitHub lock error:', err);
        res.status(502).json({ error: 'አፕሊኬሽኑን መቆለፍ አልተቻለም።' });
        return;
      }
    }

    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ልክ ያልሆነ መለያ።' });
      return;
    }

    const records = readRecords();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
      return;
    }
    if (records[index].status !== 'published') {
      res.status(400).json({ error: 'ለመቆለፍ መጀመሪያ አፕሊኬሽኑን «ልቀቅ» ብለው መልቀቅ አለብዎት።' });
      return;
    }

    const updatedRecord: ApkRecord = {
      ...records[index],
      locked: true,
    };
    records[index] = updatedRecord;
    writeRecords(records);

    res.json({
      app: {
        id: updatedRecord.id,
        appName: updatedRecord.appName,
        version: updatedRecord.version,
        description: updatedRecord.description,
        originalFilename: updatedRecord.originalFilename,
        sizeBytes: updatedRecord.sizeBytes,
        status: updatedRecord.status,
        uploadedAt: updatedRecord.uploadedAt,
        publishedAt: updatedRecord.publishedAt,
        downloadCount: updatedRecord.downloadCount,
        isPermanent: true,
        sourceType: 'local',
      } satisfies AdminApkDto,
    });
  });

  // Admin: Publish staged APK ('ልቀቅ')
  app.post('/api/admin/apps/:id/publish', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const body = (req.body || {}) as {
      appName?: unknown;
      version?: unknown;
      description?: unknown;
      lockPermanent?: unknown;
    };
    const lockPermanent = body.lockPermanent !== false;

    if (isGitHubStorageActive() && /^\d+$/.test(id)) {
      try {
        const patchPayload: { draft: boolean; body?: string } = { draft: false };
        if (lockPermanent) {
          const current = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`);
          const apkAsset = current.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
          const meta = parseReleaseMeta(current, apkAsset);
          patchPayload.body = buildReleaseBody({
            ...meta,
            appName: meta.appName || current.name || undefined,
            version: meta.version || current.tag_name || '1.0',
            originalFilename:
              meta.originalFilename || (apkAsset ? apkAsset.name : 'wag-siyum-app.apk'),
            locked: true,
          });
        }
        const updated = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patchPayload),
        });
        const dto = mapReleaseToAdminDto(updated);
        if (!dto) {
          res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
          return;
        }
        res.json({ app: dto });
      } catch (err) {
        console.error('GitHub publish error:', err);
        res.status(502).json({ error: 'አፕሊኬሽኑን መልቀቅ አልተቻለም።' });
      }
      return;
    }

    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ልክ ያልሆነ መለያ።' });
      return;
    }

    const records = readRecords();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
      return;
    }

    const existing = records[index];
    const updated: ApkRecord = {
      ...existing,
      appName:
        typeof body.appName === 'string' && body.appName.trim().length > 0
          ? body.appName.trim().slice(0, 100)
          : existing.appName,
      version:
        typeof body.version === 'string' && body.version.trim().length > 0
          ? body.version.trim().slice(0, 32)
          : existing.version,
      description:
        typeof body.description === 'string'
          ? body.description.trim().slice(0, 400)
          : existing.description,
      status: 'published',
      publishedAt: new Date().toISOString(),
      locked: lockPermanent ? true : existing.locked,
    };

    records[index] = updated;
    writeRecords(records);

    res.json({ app: { ...updated, isPermanent: Boolean(updated.locked), sourceType: 'local' } });
  });

  // Admin: Unpublish APK (blocked for permanent/locked apps)
  app.post('/api/admin/apps/:id/unpublish', requireAdmin, async (req, res) => {
    const { id } = req.params;

    const permanentEntries = await getAllPermanentEntries();
    if (permanentEntries.some((entry) => entry.dto.id === id)) {
      res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይደበቅም ወይም አይጠፋም።' });
      return;
    }

    if (isGitHubStorageActive() && /^\d+$/.test(id)) {
      try {
        const current = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`);
        const apkAsset = current.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
        const meta = parseReleaseMeta(current, apkAsset);
        if (meta.locked) {
          res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይደበቅም ወይም አይጠፋም።' });
          return;
        }
        const updated = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draft: true }),
        });
        const dto = mapReleaseToAdminDto(updated);
        if (!dto) {
          res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
          return;
        }
        res.json({ app: dto });
      } catch (err) {
        console.error('GitHub unpublish error:', err);
        res.status(502).json({ error: 'ማስቆም አልተቻለም።' });
      }
      return;
    }

    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ልክ ያልሆነ መለያ።' });
      return;
    }

    const records = readRecords();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
      return;
    }
    if (records[index].locked) {
      res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይደበቅም ወይም አይጠፋም።' });
      return;
    }

    const updated: ApkRecord = {
      ...records[index],
      status: 'staged',
    };
    records[index] = updated;
    writeRecords(records);

    res.json({ app: { ...updated, isPermanent: false, sourceType: 'local' } });
  });

  // Admin: Delete APK (blocked for permanent/locked apps)
  app.delete('/api/admin/apps/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;

    const permanentEntries = await getAllPermanentEntries();
    if (permanentEntries.some((entry) => entry.dto.id === id)) {
      res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይጠፋም።' });
      return;
    }

    if (isGitHubStorageActive() && /^\d+$/.test(id)) {
      try {
        const release = await githubApiFetch<GitHubRelease>(`/repos/${GITHUB_REPO}/releases/${id}`);
        const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
        const meta = parseReleaseMeta(release, apkAsset);
        if (meta.locked) {
          res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይጠፋም።' });
          return;
        }
        await githubApiFetch(`/repos/${GITHUB_REPO}/releases/${id}`, {
          method: 'DELETE',
        });
        if (!release.draft && release.tag_name) {
          await githubApiFetch(
            `/repos/${GITHUB_REPO}/git/refs/tags/${encodeURIComponent(release.tag_name)}`,
            { method: 'DELETE' }
          ).catch(() => undefined);
        }
        res.json({ deletedId: id });
      } catch (err) {
        console.error('GitHub delete error:', err);
        res.status(502).json({ error: 'ማጥፋት አልተቻለም።' });
      }
      return;
    }

    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) {
      res.status(400).json({ error: 'ልክ ያልሆነ መለያ።' });
      return;
    }

    const records = readRecords();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'አፕሊኬሽኑ አልተገኘም።' });
      return;
    }
    if (records[index].locked) {
      res.status(403).json({ error: 'ይህ አፕሊኬሽን ቋሚ ስለሆነ በአድሚን አይጠፋም።' });
      return;
    }

    const [removed] = records.splice(index, 1);
    const safePath = resolveSafeApkPath(removed.storedFilename);
    if (safePath && fs.existsSync(safePath)) {
      fs.unlinkSync(safePath);
    }
    writeRecords(records);

    res.json({ deletedId: id });
  });

  // Error handler for upload / API errors
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'የፋይሉ መጠን ከ250 ሜጋባይት መብለጥ የለበትም።' });
        return;
      }
      res.status(400).json({ error: `የመጫን ስህተት: ${err.message}` });
      return;
    }
    if (err instanceof Error) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'ያልታወቀ የሰርቨር ስህተት ተከስቷል።' });
  });

  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isDev = process.env.NODE_ENV === 'development' || !fs.existsSync(distIndex);

  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(distIndex);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Wag Siyum APK Portal listening on http://0.0.0.0:${PORT} (storage: ${
        isGitHubStorageActive() ? `github:${GITHUB_REPO}` : 'local'
      })`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

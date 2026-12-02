import { getApp, getApps, initializeApp } from 'firebase/app';
import { GoogleAuthProvider, getAuth } from 'firebase/auth';
import {
  Bytes,
  Timestamp,
  deleteDoc,
  doc,
  getDocFromServer,
  getFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type { AdminApk } from './types';

export const ADMIN_ALLOWED_EMAIL = 'bereketmelaku08@gmail.com';
export const FIRESTORE_CHUNK_SIZE = 650_000; // ~635 KiB raw binary per doc (safely under 1 MiB limit)
export const MAX_FIRESTORE_APK_BYTES = 100 * 1024 * 1024; // 100 MB (~162 chunks <= 250 rule max)

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();

const ALLOWED_EXTERNAL_HOSTS = new Set([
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

function sanitizeApkFilename(name: string): string {
  const base = name
    .split(/[\\/]/)
    .pop()
    ?.replace(/[^a-zA-Z0-9._\-\u1200-\u137F ]+/g, '_')
    .trim();
  if (!base) return 'wag-siyum-app.apk';
  const normalized = base.toLowerCase().endsWith('.apk') ? base : `${base}.apk`;
  return normalized.slice(0, 120);
}

export function normalizeAllowedExternalApkUrl(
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
  if (!ALLOWED_EXTERNAL_HOSTS.has(host)) {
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
    const baseName = parsed.pathname.split('/').pop() || 'wag-siyum-app.apk';
    return {
      url: parsed.toString(),
      inferredFilename: sanitizeApkFilename(baseName),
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

  const lastSegment = decodeURIComponent(parsed.pathname.split('/').pop() || 'wag-siyum-app.apk');
  return {
    url: parsed.toString(),
    inferredFilename: sanitizeApkFilename(lastSegment),
  };
}

interface GitHubReleaseApiResponse {
  name: string | null;
  tag_name: string;
  body: string | null;
  assets: {
    name: string;
    size: number;
    browser_download_url: string;
  }[];
}

export async function resolveExternalApkInput(rawUrl: string): Promise<{
  externalUrl: string;
  originalFilename: string;
  sizeBytes: number;
  appName?: string;
  version?: string;
  description?: string;
} | null> {
  const direct = normalizeAllowedExternalApkUrl(rawUrl);
  if (direct) {
    return {
      externalUrl: direct.url,
      originalFilename: direct.inferredFilename,
      sizeBytes: 0,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
    return null;
  }

  const tagMatch = parsed.pathname.match(
    /^\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\/releases\/tag\/([^/?#]+)\/?$/
  );
  const latestMatch = parsed.pathname.match(
    /^\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\/releases\/latest\/?$/
  );
  if (!tagMatch && !latestMatch) return null;

  let apiUrl = '';
  if (tagMatch) {
    const [, owner, repo, rawTag] = tagMatch;
    const tag = decodeURIComponent(rawTag);
    if (tag.includes('..') || !/^[a-zA-Z0-9._+\-/]+$/.test(tag)) return null;
    apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`;
  } else if (latestMatch) {
    const [, owner, repo] = latestMatch;
    apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  }

  const res = await fetch(apiUrl, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) return null;

  const release = (await res.json()) as GitHubReleaseApiResponse;
  const apkAsset = release.assets.find((asset) => asset.name.toLowerCase().endsWith('.apk'));
  if (!apkAsset) return null;
  const verified = normalizeAllowedExternalApkUrl(apkAsset.browser_download_url);
  if (!verified) return null;

  return {
    externalUrl: verified.url,
    originalFilename: sanitizeApkFilename(apkAsset.name),
    sizeBytes: apkAsset.size || 0,
    appName: release.name || undefined,
    version: release.tag_name || undefined,
    description: release.body ? release.body.replace(/<!--[\s\S]*?-->/g, '').trim() : undefined,
  };
}

export interface SaveFirestoreApkInput {
  appName: string;
  version: string;
  description: string;
  originalFilename: string;
  externalUrl: string;
  sizeBytes: number;
}

export async function savePermanentApkToFirestore(input: SaveFirestoreApkInput): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Firebase Google verification is required.');
  }

  const id = `fs-link-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const docPath = `apps/${id}`;
  const cleanName = input.appName.trim().slice(0, 100) || 'ዋግ ስዩም አድማሱ ወሰን አፕሊኬሽን';
  const cleanVersion = input.version.trim().slice(0, 32) || '1.0';
  const cleanDesc = input.description.trim().slice(0, 400);
  const cleanFilename = sanitizeApkFilename(input.originalFilename);
  const cleanSize = Number.isFinite(input.sizeBytes) && input.sizeBytes > 0 ? Math.round(input.sizeBytes) : 0;

  try {
    await setDoc(doc(db, 'apps', id), {
      id,
      appName: cleanName,
      version: cleanVersion,
      description: cleanDesc,
      originalFilename: cleanFilename,
      storageKind: 'external_link',
      externalUrl: input.externalUrl.slice(0, 500),
      chunkCount: 0,
      sizeBytes: cleanSize,
      status: 'published',
      isPermanent: true,
      downloadCount: 0,
      createdByUid: user.uid,
      publishedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, docPath);
  }
}

export interface UploadApkToFirestoreInput {
  file: File;
  appName: string;
  version: string;
  description: string;
  onProgress: (percent: number, uploadedBytes: number) => void;
}

export async function uploadApkFileToFirestore({
  file,
  appName,
  version,
  description,
  onProgress,
}: UploadApkToFirestoreInput): Promise<AdminApk> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Firebase Google verification is required.');
  }
  if (file.size <= 0) {
    throw new Error('የተመረጠው የAPK ፋይል ባዶ ነው።');
  }
  if (file.size > MAX_FIRESTORE_APK_BYTES) {
    throw new Error(
      'በቀጥታ ወደ Database የሚጫን APK እስከ 100 MB መሆን አለበት። ከ100 MB በላይ ከሆነ ከታች የGitHub Release ወይም Google Drive ሊንክ ይጠቀሙ።'
    );
  }

  const id = `fs-apk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const cleanName =
    appName.trim().slice(0, 100) ||
    file.name.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim() ||
    'ዋግ ስዩም አፕሊኬሽን';
  const cleanVersion = version.trim().slice(0, 32) || '1.0';
  const cleanDesc = description.trim().slice(0, 400);
  const cleanFilename = sanitizeApkFilename(file.name);
  const totalChunks = Math.ceil(file.size / FIRESTORE_CHUNK_SIZE);
  const writtenChunkIndices: number[] = [];

  try {
    onProgress(1, 0);
    await setDoc(doc(db, 'apps', id), {
      id,
      appName: cleanName,
      version: cleanVersion,
      description: cleanDesc,
      originalFilename: cleanFilename,
      storageKind: 'firestore_chunks',
      externalUrl: '',
      chunkCount: totalChunks,
      sizeBytes: file.size,
      status: 'uploading',
      isPermanent: true,
      downloadCount: 0,
      createdByUid: user.uid,
      publishedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const CONCURRENCY = 3;
    let uploadedBytes = 0;

    for (let startIdx = 0; startIdx < totalChunks; startIdx += CONCURRENCY) {
      const batchTasks: Promise<void>[] = [];
      for (let i = startIdx; i < Math.min(startIdx + CONCURRENCY, totalChunks); i++) {
        const byteStart = i * FIRESTORE_CHUNK_SIZE;
        const byteEnd = Math.min(byteStart + FIRESTORE_CHUNK_SIZE, file.size);
        batchTasks.push(
          (async () => {
            const buffer = await file.slice(byteStart, byteEnd).arrayBuffer();
            const chunkBytes = Bytes.fromUint8Array(new Uint8Array(buffer));
            await setDoc(doc(db, 'apps', id, 'chunks', String(i)), {
              appId: id,
              chunkIndex: i,
              payload: chunkBytes,
              createdByUid: user.uid,
            });
            writtenChunkIndices.push(i);
            uploadedBytes += byteEnd - byteStart;
            const pct = Math.max(2, Math.min(98, Math.round((uploadedBytes / file.size) * 98)));
            onProgress(pct, Math.min(uploadedBytes, file.size));
          })()
        );
      }
      await Promise.all(batchTasks);
    }

    await updateDoc(doc(db, 'apps', id), {
      status: 'staged',
      updatedAt: serverTimestamp(),
    });

    onProgress(100, file.size);
    const nowIso = new Date().toISOString();
    return {
      id,
      appName: cleanName,
      version: cleanVersion,
      description: cleanDesc,
      originalFilename: cleanFilename,
      sizeBytes: file.size,
      status: 'staged',
      uploadedAt: nowIso,
      publishedAt: null,
      downloadCount: 0,
      isPermanent: true,
      sourceType: 'firestore',
      storageKind: 'firestore_chunks',
      chunkCount: totalChunks,
    };
  } catch (error) {
    // Clean up partial upload so no orphaned chunks remain
    for (const idx of writtenChunkIndices) {
      await deleteDoc(doc(db, 'apps', id, 'chunks', String(idx))).catch(() => undefined);
    }
    await deleteDoc(doc(db, 'apps', id)).catch(() => undefined);
    handleFirestoreError(error, OperationType.WRITE, `apps/${id}`);
  }
}

export async function publishFirestoreStagedApk(
  id: string,
  meta?: { appName?: string; version?: string; description?: string }
): Promise<void> {
  const payload: Record<string, unknown> = {
    status: 'published',
    publishedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (meta?.appName && meta.appName.trim()) {
    payload.appName = meta.appName.trim().slice(0, 100);
  }
  if (meta?.version && meta.version.trim()) {
    payload.version = meta.version.trim().slice(0, 32);
  }
  if (typeof meta?.description === 'string') {
    payload.description = meta.description.trim().slice(0, 400);
  }
  try {
    await updateDoc(doc(db, 'apps', id), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `apps/${id}`);
  }
}

export async function deleteFirestoreStagedApk(id: string, chunkCount = 0): Promise<void> {
  try {
    for (let i = 0; i < chunkCount; i++) {
      await deleteDoc(doc(db, 'apps', id, 'chunks', String(i))).catch(() => undefined);
    }
    await deleteDoc(doc(db, 'apps', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `apps/${id}`);
  }
}

export function firestoreTimestampToIso(value: unknown): string | null {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

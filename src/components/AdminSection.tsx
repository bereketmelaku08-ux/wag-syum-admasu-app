import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  FileArchive,
  Link2,
  Lock,
  LogOut,
  Rocket,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import type { User } from 'firebase/auth';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import {
  ADMIN_ALLOWED_EMAIL,
  auth,
  db,
  deleteFirestoreStagedApk,
  firestoreTimestampToIso,
  googleProvider,
  publishFirestoreStagedApk,
  resolveExternalApkInput,
  savePermanentApkToFirestore,
  uploadApkFileToFirestore,
} from '../firebase';
import type { AdminApk, StorageMode, StorageReason } from '../types';
import type { Translations } from '../i18n';
import { formatBytes, formatDateShort } from '../utils/format';

interface AdminSectionProps {
  authToken: string | null;
  adminUsername: string | null;
  firestoreApps: AdminApk[];
  t: Translations;
  onLoginSuccess: (token: string, username: string) => void;
  onLogout: () => void;
  onPublicDataChanged: () => void;
  onBack: () => void;
}

export function AdminSection({
  authToken,
  adminUsername,
  firestoreApps,
  t,
  onLoginSuccess,
  onLogout,
  onPublicDataChanged,
  onBack,
}: AdminSectionProps) {
  // Login form state
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Admin workspace state
  const [apps, setApps] = useState<AdminApk[]>([]);
  const [storageMode, setStorageMode] = useState<StorageMode | null>(null);
  const [storageReason, setStorageReason] = useState<StorageReason | null>(null);
  const [storageRepo, setStorageRepo] = useState<string>('');
  const [loadingApps, setLoadingApps] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Upload workflow state (File select -> Upload 1%-100% -> Publish)
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [appName, setAppName] = useState('');
  const [version, setVersion] = useState('1.0');
  const [description, setDescription] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [readyToPublishApp, setReadyToPublishApp] = useState<AdminApk | null>(null);
  const [lockOnPublish, setLockOnPublish] = useState(true);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Permanent external link form state (for GitHub Releases / Drive without touching friend's repo)
  const [linkUrl, setLinkUrl] = useState('');
  const [linkAppName, setLinkAppName] = useState('');
  const [linkVersion, setLinkVersion] = useState('1.0');
  const [linkDesc, setLinkDesc] = useState('');
  const [savingLink, setSavingLink] = useState(false);

  // Firebase Auth verification state (required for hardened Firestore rules writes)
  const [firebaseUser, setFirebaseUser] = useState<User | null>(() => auth.currentUser);
  const [connectingGoogle, setConnectingGoogle] = useState(false);
  const [stagedFirestoreApps, setStagedFirestoreApps] = useState<AdminApk[]>([]);

  const isFirebaseAdminVerified = Boolean(
    firebaseUser &&
      firebaseUser.emailVerified &&
      firebaseUser.email?.toLowerCase() === ADMIN_ALLOWED_EMAIL
  );

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!isFirebaseAdminVerified || !firebaseUser?.uid) {
      setStagedFirestoreApps([]);
      return;
    }
    const adminQuery = query(collection(db, 'apps'), where('createdByUid', '==', firebaseUser.uid));
    const unsubscribe = onSnapshot(
      adminQuery,
      (snapshot) => {
        const items: AdminApk[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as Record<string, unknown>;
          if (data.status !== 'staged') return;
          const uploadedIso = firestoreTimestampToIso(data.updatedAt) || new Date().toISOString();
          items.push({
            id: typeof data.id === 'string' ? data.id : docSnap.id,
            appName: typeof data.appName === 'string' ? data.appName : 'ዋግ ስዩም አፕሊኬሽን',
            version: typeof data.version === 'string' ? data.version : '1.0',
            description: typeof data.description === 'string' ? data.description : '',
            originalFilename:
              typeof data.originalFilename === 'string' ? data.originalFilename : 'wag-siyum-app.apk',
            sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
            status: 'staged',
            uploadedAt: uploadedIso,
            publishedAt: null,
            downloadCount: 0,
            isPermanent: false,
            sourceType: 'firestore',
            storageKind:
              data.storageKind === 'firestore_chunks' ? 'firestore_chunks' : 'external_link',
            chunkCount: typeof data.chunkCount === 'number' ? data.chunkCount : 0,
          });
        });
        items.sort((a, b) => Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt));
        setStagedFirestoreApps(items);
      },
      (err) => {
        console.warn('Firestore staged apps listener warning:', err);
      }
    );
    return () => unsubscribe();
  }, [isFirebaseAdminVerified, firebaseUser?.uid]);

  const displayedApps = useMemo<AdminApk[]>(() => {
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    const combined: AdminApk[] = [];
    for (const stagedApp of stagedFirestoreApps) {
      seenIds.add(stagedApp.id);
      combined.push(stagedApp);
    }
    for (const fsApp of firestoreApps) {
      if (seenIds.has(fsApp.id)) continue;
      seenIds.add(fsApp.id);
      if (fsApp.externalUrl) seenUrls.add(fsApp.externalUrl);
      combined.push(fsApp);
    }
    for (const srvApp of apps) {
      if (seenIds.has(srvApp.id)) continue;
      if (srvApp.externalUrl && seenUrls.has(srvApp.externalUrl)) continue;
      seenIds.add(srvApp.id);
      combined.push(srvApp);
    }
    return combined;
  }, [stagedFirestoreApps, firestoreApps, apps]);

  const fetchAdminApps = useCallback(async () => {
    if (!authToken) return;
    setLoadingApps(true);
    setWorkspaceError(null);
    try {
      const res = await fetch('/api/admin/apps', {
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      const data = (await res.json()) as {
        apps?: AdminApk[];
        storageMode?: StorageMode;
        storageReason?: StorageReason;
        storageRepo?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || t.admin.fetchAppsError);
      }
      setApps(data.apps || []);
      if (data.storageMode) {
        setStorageMode(data.storageMode);
      }
      if (data.storageReason) {
        setStorageReason(data.storageReason);
      }
      if (data.storageRepo) {
        setStorageRepo(data.storageRepo);
      }
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setLoadingApps(false);
    }
  }, [authToken, onLogout, t.admin.fetchAppsError, t.admin.unknownError]);

  useEffect(() => {
    if (authToken) {
      void fetchAdminApps();
    }
  }, [authToken, fetchAdminApps]);

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    if (!username.trim() || !password) {
      setLoginError(t.admin.missingCredsError);
      return;
    }

    setLoginLoading(true);
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      const data = (await res.json()) as { token?: string; username?: string; error?: string };
      if (!res.ok || !data.token || !data.username) {
        throw new Error(data.error || t.admin.loginFailedError);
      }
      setPassword('');
      onLoginSuccess(data.token, data.username);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : t.admin.loginFailedError);
    } finally {
      setLoginLoading(false);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    setWorkspaceError(null);
    setStatusMessage(null);
    setReadyToPublishApp(null);
    const file = e.target.files?.[0] || null;
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.apk')) {
      setWorkspaceError(t.admin.onlyApkError);
      e.target.value = '';
      return;
    }

    setSelectedFile(file);
    setUploadProgress(0);
    setUploadedBytes(0);
    const cleanName = file.name.replace(/\.apk$/i, '').replace(/[_-]+/g, ' ').trim();
    setAppName(cleanName || t.admin.defaultAppName);
  };

  const runFirestoreUpload = async (fileToUpload: File) => {
    setUploading(true);
    setUploadProgress(1);
    setUploadedBytes(0);
    try {
      const stagedApp = await uploadApkFileToFirestore({
        file: fileToUpload,
        appName: appName.trim() || fileToUpload.name.replace(/\.apk$/i, ''),
        version: version.trim() || '1.0',
        description: description.trim(),
        onProgress: (pct, bytes) => {
          setUploadProgress(pct);
          setUploadedBytes(bytes);
        },
      });
      setUploadProgress(100);
      setUploadedBytes(fileToUpload.size);
      setReadyToPublishApp(stagedApp);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      let friendly = err instanceof Error ? err.message : t.admin.unknownError;
      try {
        const parsed = JSON.parse(friendly) as { error?: string };
        if (parsed?.error) friendly = parsed.error;
      } catch {
        // Keep raw error string
      }
      setWorkspaceError(friendly);
    } finally {
      setUploading(false);
    }
  };

  const handleStartUpload = async () => {
    if (!selectedFile || !authToken || uploading) return;

    setWorkspaceError(null);
    setStatusMessage(null);
    setReadyToPublishApp(null);

    // Prefer permanent Firebase Database upload whenever verified (or verify inline when local disk is temporary)
    if (isFirebaseAdminVerified) {
      await runFirestoreUpload(selectedFile);
      return;
    }

    if (storageMode !== 'github') {
      setConnectingGoogle(true);
      try {
        const cred = await signInWithPopup(auth, googleProvider);
        const email = cred.user.email?.toLowerCase() || '';
        if (email !== ADMIN_ALLOWED_EMAIL || !cred.user.emailVerified) {
          await signOut(auth);
          setWorkspaceError(t.admin.firebaseWrongAccount(ADMIN_ALLOWED_EMAIL));
          return;
        }
        setConnectingGoogle(false);
        await runFirestoreUpload(selectedFile);
        return;
      } catch (err) {
        setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
        return;
      } finally {
        setConnectingGoogle(false);
      }
    }

    setUploading(true);
    setUploadProgress(1);
    setUploadedBytes(0);

    const formData = new FormData();
    formData.append('apk', selectedFile);
    formData.append('appName', appName.trim() || selectedFile.name.replace(/\.apk$/i, ''));
    formData.append('version', version.trim() || '1.0');
    formData.append('description', description.trim());

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/upload', true);
    xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.max(1, Math.min(100, Math.round((event.loaded / event.total) * 100)));
        setUploadProgress(pct);
        setUploadedBytes(event.loaded);
      }
    };

    xhr.onload = () => {
      setUploading(false);
      if (xhr.status === 401) {
        onLogout();
        return;
      }
      try {
        const data = JSON.parse(xhr.responseText) as { app?: AdminApk; error?: string };
        if (xhr.status >= 200 && xhr.status < 300 && data.app) {
          setUploadProgress(100);
          setUploadedBytes(selectedFile.size);
          setReadyToPublishApp(data.app);
          setSelectedFile(null);
          if (fileInputRef.current) fileInputRef.current.value = '';
          void fetchAdminApps();
        } else {
          setWorkspaceError(data.error || t.admin.unknownError);
        }
      } catch {
        setWorkspaceError(t.admin.serverParseError);
      }
    };

    xhr.onerror = () => {
      setUploading(false);
      setWorkspaceError(t.admin.networkError);
    };

    xhr.send(formData);
  };

  const handlePublishApp = async (id: string, shouldLock = false) => {
    if (!authToken) return;
    setPublishingId(id);
    setWorkspaceError(null);
    setStatusMessage(null);
    try {
      const firestoreTarget =
        (readyToPublishApp?.id === id && readyToPublishApp.sourceType === 'firestore'
          ? readyToPublishApp
          : null) || stagedFirestoreApps.find((item) => item.id === id);

      if (firestoreTarget) {
        await publishFirestoreStagedApk(id, {
          appName: firestoreTarget.appName,
          version: firestoreTarget.version,
          description: firestoreTarget.description,
        });
        setReadyToPublishApp(null);
        setStatusMessage(t.admin.firebaseSavedSuccess(firestoreTarget.appName));
        onPublicDataChanged();
        return;
      }

      const res = await fetch(`/api/admin/apps/${encodeURIComponent(id)}/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ lockPermanent: shouldLock }),
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      const data = (await res.json()) as { app?: AdminApk; error?: string };
      if (!res.ok || !data.app) {
        throw new Error(data.error || t.admin.unknownError);
      }
      setReadyToPublishApp(null);
      setStatusMessage(t.admin.publishedSuccess(data.app.appName));
      await fetchAdminApps();
      onPublicDataChanged();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setPublishingId(null);
    }
  };

  const handleUnpublishApp = async (id: string) => {
    if (!authToken) return;
    setPublishingId(id);
    setWorkspaceError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/admin/apps/${encodeURIComponent(id)}/unpublish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error || t.admin.unknownError);
      }
      setStatusMessage(t.admin.unpublishedSuccess);
      await fetchAdminApps();
      onPublicDataChanged();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setPublishingId(null);
    }
  };

  const handleDeleteApp = async (id: string) => {
    if (!authToken) return;
    setPublishingId(id);
    setWorkspaceError(null);
    setStatusMessage(null);
    try {
      const stagedTarget = stagedFirestoreApps.find((item) => item.id === id);
      if (stagedTarget) {
        await deleteFirestoreStagedApk(id, stagedTarget.chunkCount || 0);
        setConfirmDeleteId(null);
        if (readyToPublishApp?.id === id) setReadyToPublishApp(null);
        setStatusMessage(t.admin.deletedSuccess);
        return;
      }

      const res = await fetch(`/api/admin/apps/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error || t.admin.unknownError);
      }
      setConfirmDeleteId(null);
      if (readyToPublishApp?.id === id) setReadyToPublishApp(null);
      setStatusMessage(t.admin.deletedSuccess);
      await fetchAdminApps();
      onPublicDataChanged();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setPublishingId(null);
    }
  };

  const handleLockApp = async (id: string) => {
    if (!authToken) return;
    setPublishingId(id);
    setWorkspaceError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(`/api/admin/apps/${encodeURIComponent(id)}/lock`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      const data = (await res.json()) as { app?: AdminApk; error?: string };
      if (!res.ok || !data.app) {
        throw new Error(data.error || t.admin.unknownError);
      }
      setStatusMessage(t.admin.lockedSuccess(data.app.appName));
      await fetchAdminApps();
      onPublicDataChanged();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setPublishingId(null);
    }
  };

  const handleConnectGoogleSync = async () => {
    setWorkspaceError(null);
    setStatusMessage(null);
    setConnectingGoogle(true);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      const email = cred.user.email?.toLowerCase() || '';
      if (email !== ADMIN_ALLOWED_EMAIL || !cred.user.emailVerified) {
        await signOut(auth);
        setWorkspaceError(t.admin.firebaseWrongAccount(ADMIN_ALLOWED_EMAIL));
      }
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setConnectingGoogle(false);
    }
  };

  const handleDisconnectGoogleSync = async () => {
    try {
      await signOut(auth);
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    }
  };

  const handlePermanentLinkSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!authToken || savingLink) return;
    setWorkspaceError(null);
    setStatusMessage(null);
    setSavingLink(true);
    try {
      if (isFirebaseAdminVerified) {
        const resolved = await resolveExternalApkInput(linkUrl.trim());
        if (!resolved) {
          throw new Error(
            'ሊንኩ ትክክለኛ አይደለም። እባክዎ ከGitHub Releases፣ Google Drive ወይም Dropbox የተወሰደ HTTPS ሊንክ ያስገቡ።'
          );
        }
        const fallbackName = resolved.originalFilename
          .replace(/\.apk$/i, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        const finalName =
          linkAppName.trim() || resolved.appName || fallbackName || t.admin.defaultAppName;
        const finalVersion = linkVersion.trim() || resolved.version || '1.0';
        const finalDesc = linkDesc.trim() || resolved.description || '';

        await savePermanentApkToFirestore({
          appName: finalName,
          version: finalVersion,
          description: finalDesc,
          originalFilename: resolved.originalFilename,
          externalUrl: resolved.externalUrl,
          sizeBytes: resolved.sizeBytes,
        });

        setLinkUrl('');
        setLinkAppName('');
        setLinkVersion('1.0');
        setLinkDesc('');
        setStatusMessage(t.admin.firebaseSavedSuccess(finalName));
        onPublicDataChanged();
        return;
      }

      const res = await fetch('/api/admin/permanent-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          apkUrl: linkUrl.trim(),
          appName: linkAppName.trim(),
          version: linkVersion.trim() || '1.0',
          description: linkDesc.trim(),
        }),
      });
      if (res.status === 401) {
        onLogout();
        return;
      }
      const data = (await res.json()) as {
        app?: AdminApk;
        persistedIn?: 'github' | 'local';
        error?: string;
      };
      if (!res.ok || !data.app) {
        throw new Error(data.error || t.admin.unknownError);
      }
      setLinkUrl('');
      setLinkAppName('');
      setLinkVersion('1.0');
      setLinkDesc('');
      const baseMsg = t.admin.permanentLinkSaved(data.app.appName);
      setStatusMessage(
        data.persistedIn === 'local' ? `${baseMsg} ${t.admin.permanentLinkLocalTip}` : baseMsg
      );
      await fetchAdminApps();
      onPublicDataChanged();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t.admin.unknownError);
    } finally {
      setSavingLink(false);
    }
  };

  // Unauthenticated Admin Login Screen
  if (!authToken) {
    return (
      <section className="mx-auto max-w-5xl px-4 pb-8 pt-4 sm:px-6 sm:pb-10">
        <div className="mb-6">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 whitespace-nowrap transition-colors hover:bg-slate-50 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-800"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t.admin.backHome}</span>
          </button>
        </div>

        <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-50 text-blue-900">
              <Lock className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900">{t.admin.loginTitle}</h1>
              <p className="text-xs text-slate-500">{t.schoolName}</p>
            </div>
          </div>

          <p className="mb-6 text-sm leading-relaxed text-slate-600">
            {t.admin.loginDesc}
          </p>

          {loginError && (
            <div
              role="alert"
              className="mb-5 flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{loginError}</span>
            </div>
          )}

          <form onSubmit={handleLoginSubmit} className="space-y-4">
            <div>
              <label htmlFor="admin-username" className="mb-1.5 block text-sm font-medium text-slate-800">
                {t.admin.usernameLabel}
              </label>
              <input
                id="admin-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={t.admin.usernamePlaceholder}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
                required
              />
            </div>

            <div>
              <label htmlFor="admin-password" className="mb-1.5 block text-sm font-medium text-slate-800">
                {t.admin.passwordLabel}
              </label>
              <div className="relative">
                <input
                  id="admin-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t.admin.passwordPlaceholder}
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-3.5 pr-12 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? t.admin.hidePassword : t.admin.showPassword}
                  className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg text-slate-500 hover:text-slate-800"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loginLoading}
              className="mt-2 inline-flex min-h-[48px] w-full items-center justify-center rounded-xl bg-blue-900 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-800 focus-visible:ring-offset-2"
            >
              {loginLoading ? t.admin.verifying : t.admin.loginBtn}
            </button>
          </form>
        </div>
      </section>
    );
  }

  // Authenticated Admin Workspace
  return (
    <section className="mx-auto max-w-5xl px-4 pb-8 pt-4 sm:px-6 sm:pb-10">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 whitespace-nowrap transition-colors hover:bg-slate-50 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-800"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.admin.backHome}</span>
        </button>

        <div className="flex items-center gap-4">
          <span className="text-sm text-slate-600">
            {t.admin.adminLabel}: <strong className="font-semibold text-slate-900">{adminUsername}</strong>
          </span>
          <button
            type="button"
            onClick={onLogout}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 whitespace-nowrap transition-colors hover:bg-red-50 hover:border-red-200 hover:text-red-700"
          >
            <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t.admin.logout}</span>
          </button>
        </div>
      </div>

      {storageMode && (
        <div
          role={storageMode === 'local' ? 'alert' : 'status'}
          className={`mb-4 flex items-start gap-2.5 rounded-xl border px-4 py-3.5 text-xs font-medium leading-relaxed sm:text-sm ${
            storageMode === 'github'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-amber-300 bg-amber-50 text-amber-950'
          }`}
        >
          {storageMode === 'github' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          ) : (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
          )}
          <span>
            {storageMode === 'github'
              ? t.admin.storageGithubActive
              : storageReason === 'invalid_token'
                ? t.admin.storageInvalidToken
                : storageReason === 'auth_rejected'
                  ? t.admin.storageAuthRejected(storageRepo || 'GitHub')
                  : storageReason === 'repo_error'
                    ? t.admin.storageRepoError(storageRepo || 'GitHub')
                    : t.admin.storageLocalNotice}
          </span>
        </div>
      )}

      {/* Firebase Firestore Admin Verification Bar */}
      <div
        role="status"
        className={`mb-6 flex flex-col justify-between gap-3 rounded-xl border px-4 py-3.5 text-xs font-medium leading-relaxed sm:flex-row sm:items-center sm:text-sm ${
          isFirebaseAdminVerified
            ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
            : 'border-blue-200 bg-blue-50 text-blue-950'
        }`}
      >
        <div className="flex items-start gap-2.5">
          {isFirebaseAdminVerified ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          ) : (
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-blue-900" aria-hidden="true" />
          )}
          <span>
            {isFirebaseAdminVerified && firebaseUser?.email
              ? t.admin.firebaseSyncActive(firebaseUser.email)
              : t.admin.firebaseSyncPrompt}
          </span>
        </div>

        <div className="shrink-0">
          {isFirebaseAdminVerified ? (
            <button
              type="button"
              onClick={handleDisconnectGoogleSync}
              className="inline-flex min-h-[38px] items-center rounded-lg border border-emerald-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-emerald-900 whitespace-nowrap hover:bg-emerald-100"
            >
              {t.admin.firebaseDisconnectBtn}
            </button>
          ) : (
            <button
              type="button"
              disabled={connectingGoogle}
              onClick={handleConnectGoogleSync}
              className="inline-flex min-h-[40px] items-center rounded-lg bg-blue-900 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-blue-800 disabled:opacity-60"
            >
              {connectingGoogle ? t.admin.firebaseConnectingBtn : t.admin.firebaseConnectBtn}
            </button>
          )}
        </div>
      </div>

      {workspaceError && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-800"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{workspaceError}</span>
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="mb-6 flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-5 py-4 text-sm text-emerald-900"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          <span>{statusMessage}</span>
        </div>
      )}

      {/* Upload & Publish Panel */}
      <div className="mb-10 rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
        <div className="mb-6">
          <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
            {t.admin.uploadTitle}
          </h1>
          <p className="mt-1.5 text-sm text-slate-600">
            {t.admin.uploadDesc}
          </p>
        </div>

        {/* Hidden file input targeting Android/desktop storage */}
        <input
          ref={fileInputRef}
          id="apk-file-input"
          type="file"
          accept=".apk,application/vnd.android.package-archive"
          onChange={handleFileChange}
          className="sr-only"
        />

        {/* Step 1: Select APK from internal storage */}
        {!selectedFile && !uploading && !readyToPublishApp && (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex w-full flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50/70 px-6 py-12 text-center transition-colors hover:border-blue-800 hover:bg-blue-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-800"
          >
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-xl bg-blue-900 text-white">
              <Upload className="h-6 w-6" aria-hidden="true" />
            </div>
            <span className="text-base font-bold text-slate-900 sm:text-lg">
              {t.admin.pickFileTitle}
            </span>
            <span className="mt-1.5 text-sm text-slate-500">
              {t.admin.pickFileHint}
            </span>
          </button>
        )}

        {/* Step 2: File selected -> Review & Tap Upload */}
        {selectedFile && !uploading && !readyToPublishApp && (
          <div className="space-y-5 rounded-xl border border-slate-200 bg-slate-50/60 p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-900 text-white">
                  <FileArchive className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate font-mono text-sm font-semibold text-slate-900">
                    {selectedFile.name}
                  </p>
                  <p className="font-mono text-xs text-slate-500 tabular-nums">
                    {t.admin.sizePrefix} {formatBytes(selectedFile.size)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50"
              >
                {t.admin.changeFile}
              </button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="apk-app-name" className="mb-1.5 block text-sm font-medium text-slate-800">
                  {t.admin.appNameLabel}
                </label>
                <input
                  id="apk-app-name"
                  type="text"
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
                />
              </div>
              <div>
                <label htmlFor="apk-version" className="mb-1.5 block text-sm font-medium text-slate-800">
                  {t.admin.versionLabel}
                </label>
                <input
                  id="apk-version"
                  type="text"
                  value={version}
                  onChange={(e) => setVersion(e.target.value)}
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
                />
              </div>
            </div>

            <div>
              <label htmlFor="apk-desc" className="mb-1.5 block text-sm font-medium text-slate-800">
                {t.admin.descLabel}
              </label>
              <input
                id="apk-desc"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t.admin.descPlaceholder}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={handleStartUpload}
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-blue-900 px-6 py-3 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-blue-800 active:scale-[0.98]"
              >
                <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t.admin.uploadBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
                className="inline-flex min-h-[48px] items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50"
              >
                {t.admin.cancelBtn}
              </button>
            </div>
          </div>
        )}

        {/* Step 3: Real 1% to 100% upload progress */}
        {uploading && (
          <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-6">
            <div className="mb-3 flex items-baseline justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-slate-900">
                  {t.admin.uploadingTitle}
                </p>
                {selectedFile && (
                  <p className="mt-0.5 font-mono text-xs text-slate-600 tabular-nums">
                    {formatBytes(uploadedBytes)} / {formatBytes(selectedFile.size)}
                  </p>
                )}
              </div>
              <span className="font-mono text-3xl font-bold text-blue-900 tabular-nums">
                {uploadProgress}%
              </span>
            </div>

            <div
              role="progressbar"
              aria-valuenow={uploadProgress}
              aria-valuemin={1}
              aria-valuemax={100}
              className="h-3.5 w-full overflow-hidden rounded-full bg-slate-200"
            >
              <div
                className="h-full origin-left bg-blue-900 transition-transform duration-150 ease-out"
                style={{ transform: `scaleX(${uploadProgress / 100})` }}
              />
            </div>

            <div className="mt-2 flex justify-between font-mono text-xs text-slate-500 tabular-nums">
              <span>1%</span>
              <span>50%</span>
              <span>100%</span>
            </div>
          </div>
        )}

        {/* Step 4: 100% Complete -> Prominent Publish button */}
        {readyToPublishApp && !uploading && (
          <div className="rounded-xl border border-emerald-300 bg-emerald-50/70 p-6">
            <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-emerald-800">
                  <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
                  <span className="font-mono text-sm font-bold tabular-nums">
                    {t.admin.uploadCompleteBadge}
                  </span>
                </div>
                <h2 className="text-lg font-bold text-slate-900">
                  {readyToPublishApp.appName}
                </h2>
                <p className="text-sm text-slate-700">
                  {t.admin.publishPrompt}
                </p>
                <label className="mt-2 inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs font-medium text-slate-800 sm:text-sm">
                  <input
                    type="checkbox"
                    checked={lockOnPublish}
                    onChange={(e) => setLockOnPublish(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-700"
                  />
                  <span>{t.admin.lockOnPublishLabel}</span>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <button
                  type="button"
                  disabled={publishingId === readyToPublishApp.id}
                  onClick={() => handlePublishApp(readyToPublishApp.id, lockOnPublish)}
                  className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-emerald-700 px-7 py-3 text-sm font-bold text-white whitespace-nowrap transition-colors hover:bg-emerald-800 active:scale-[0.98] disabled:opacity-60"
                >
                  <Rocket className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {publishingId === readyToPublishApp.id ? t.admin.publishingBtn : t.admin.publishBtn}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReadyToPublishApp(null);
                    fileInputRef.current?.click();
                  }}
                  className="inline-flex min-h-[48px] items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50"
                >
                  {t.admin.uploadAnotherBtn}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Permanent Link Panel (Safe Read-Only GitHub Release / Drive Link) */}
      <div className="mb-10 rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
        <div className="mb-5">
          <h2 className="text-lg font-bold text-slate-900 sm:text-xl">
            {t.admin.permanentLinkTitle}
          </h2>
          <p className="mt-1.5 text-sm text-slate-600">
            {t.admin.permanentLinkDesc}
          </p>
        </div>

        <form onSubmit={handlePermanentLinkSubmit} className="space-y-4">
          <div>
            <label htmlFor="permanent-apk-url" className="mb-1.5 block text-sm font-medium text-slate-800">
              {t.admin.apkUrlLabel}
            </label>
            <input
              id="permanent-apk-url"
              type="url"
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder={t.admin.apkUrlPlaceholder}
              required
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="permanent-app-name" className="mb-1.5 block text-sm font-medium text-slate-800">
                {t.admin.appNameLabel}
              </label>
              <input
                id="permanent-app-name"
                type="text"
                value={linkAppName}
                onChange={(e) => setLinkAppName(e.target.value)}
                placeholder={t.admin.defaultAppName}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
              />
            </div>
            <div>
              <label htmlFor="permanent-version" className="mb-1.5 block text-sm font-medium text-slate-800">
                {t.admin.versionLabel}
              </label>
              <input
                id="permanent-version"
                type="text"
                value={linkVersion}
                onChange={(e) => setLinkVersion(e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 font-mono text-sm text-slate-900 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
              />
            </div>
          </div>

          <div>
            <label htmlFor="permanent-desc" className="mb-1.5 block text-sm font-medium text-slate-800">
              {t.admin.descLabel}
            </label>
            <input
              id="permanent-desc"
              type="text"
              value={linkDesc}
              onChange={(e) => setLinkDesc(e.target.value)}
              placeholder={t.admin.descPlaceholder}
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-900 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
            />
          </div>

          <div className="pt-1">
            <button
              type="submit"
              disabled={savingLink}
              className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-slate-900 px-6 py-3 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-800 focus-visible:ring-offset-2"
            >
              <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{savingLink ? t.admin.savingPermanentLinkBtn : t.admin.savePermanentLinkBtn}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Uploaded & Published APKs List */}
      <div className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
        <div className="mb-5 flex items-center justify-between gap-4 border-b border-slate-200 pb-4">
          <h2 className="text-lg font-bold text-slate-900">
            {t.admin.listTitle(displayedApps.length)}
          </h2>
          {loadingApps && <span className="text-xs text-slate-500">{t.admin.refreshing}</span>}
        </div>

        {displayedApps.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">
            {t.admin.listEmpty}
          </p>
        ) : (
          <div className="divide-y divide-slate-100">
            {displayedApps.map((app) => (
              <div
                key={app.id}
                className="flex flex-col justify-between gap-4 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="text-base font-bold text-slate-900">{app.appName}</h3>
                    <span className="text-slate-300" aria-hidden="true">·</span>
                    {app.isPermanent ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                        <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t.admin.statusPermanent}</span>
                      </span>
                    ) : app.status === 'published' ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t.admin.statusPublished}</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700">
                        <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t.admin.statusStaged}</span>
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500">
                    <span className="font-mono tabular-nums">v{app.version}</span>
                    {app.sizeBytes > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatBytes(app.sizeBytes)}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{app.originalFilename}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatDateShort(app.uploadedAt)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">{t.admin.downloadsShort(app.downloadCount)}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  {app.isPermanent ? (
                    <span className="inline-flex min-h-[44px] items-center gap-1.5 px-2 text-xs font-semibold text-emerald-800 whitespace-nowrap">
                      <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t.admin.statusPermanent}</span>
                    </span>
                  ) : (
                    <>
                      {app.status === 'staged' ? (
                        <button
                          type="button"
                          disabled={publishingId === app.id}
                          onClick={() => handlePublishApp(app.id, true)}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-800 disabled:opacity-60"
                        >
                          <Rocket className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>{t.admin.publishBtn}</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={publishingId === app.id}
                            onClick={() => handleLockApp(app.id)}
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 whitespace-nowrap hover:bg-emerald-100 disabled:opacity-60"
                          >
                            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span>{publishingId === app.id ? t.admin.lockingBtn : t.admin.lockBtn}</span>
                          </button>
                          <button
                            type="button"
                            disabled={publishingId === app.id}
                            onClick={() => handleUnpublishApp(app.id)}
                            className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50 disabled:opacity-60"
                          >
                            {t.admin.unpublishBtn}
                          </button>
                        </>
                      )}

                      {confirmDeleteId === app.id ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={publishingId === app.id}
                            onClick={() => handleDeleteApp(app.id)}
                            className="inline-flex min-h-[44px] items-center rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-red-700 disabled:opacity-60"
                          >
                            {t.admin.confirmDeleteYes}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50"
                          >
                            {t.admin.confirmDeleteNo}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(app.id)}
                          aria-label={`${app.appName} ${t.admin.deleteBtn}`}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-red-700 whitespace-nowrap hover:border-red-200 hover:bg-red-50"
                        >
                          <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>{t.admin.deleteBtn}</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

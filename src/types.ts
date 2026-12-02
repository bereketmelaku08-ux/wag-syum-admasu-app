export type AppView = 'home' | 'download' | 'admin';

export type StorageMode = 'github' | 'local';

export type StorageReason = 'active' | 'missing_token' | 'invalid_token' | 'auth_rejected' | 'repo_error';

export type ApkSourceType = 'permanent' | 'github' | 'local';

export interface PublicApk {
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

export interface AdminApk extends PublicApk {
  status: 'staged' | 'published';
  uploadedAt: string;
  sourceType?: ApkSourceType;
}

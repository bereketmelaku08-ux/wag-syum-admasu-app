# Security Specification — Wag Siyum APK Portal (Firestore Apps & Chunks)

## 1. Data Invariants
1. Every `/apps/{appId}` document must pass `isValidSchoolApk()` with strict `hasAll`/`hasOnly` keys, bounded strings, and `isPermanent == true`.
2. When `storageKind == 'external_link'`, `chunkCount == 0` and `externalUrl` must match the HTTPS allowlist (`github.com`, `drive.usercontent.google.com`, `drive.google.com`, `dropbox.com`, etc.). When `storageKind == 'firestore_chunks'`, `externalUrl == ''` and `1 <= chunkCount <= 250`.
3. Only a verified admin (`email_verified == true` and `email == 'bereketmelaku08@gmail.com'` or `/admins/{uid}`) may create, stage, publish, or update metadata.
4. Lifecycle transitions are strictly forward (`uploading -> staged -> published`). Once `status == 'published'`, `allow delete` is `false` on both `/apps/{appId}` and `/apps/{appId}/chunks/{chunkId}`, and binary/link fields are immutable.
5. Every chunk under `/apps/{appId}/chunks/{chunkId}` requires Master Gate verification against parent `/apps/{appId}` (`status == 'uploading'`, matching `createdByUid`, `chunkIndex < parent.chunkCount`, `payload is bytes && payload.size() <= 750000`).
6. `/apps/{appId}` `allow list` only evaluates `resource.data` (`status == 'published'` or `createdByUid == request.auth.uid`) with zero `get()`/`exists()` reads.

## 2. Dirty Dozen Adversarial Payloads (Must All Return PERMISSION_DENIED)
1. Unauthenticated `create` on `/apps/x` or `/apps/x/chunks/0`.
2. Spoofed unverified admin email (`email_verified == false`).
3. Non-admin verified user uploading chunks or creating an app.
4. Shadow field injection (`{ ..., extra: 1 }`) on `/apps/{appId}` or `/chunks/{chunkId}`.
5. Untrusted/SSRF `externalUrl` (`http://127.0.0.1/a.apk`) when `storageKind == 'external_link'`.
6. Oversized chunk (`payload.size() > 750000`) or invalid `chunkIndex >= parent.chunkCount`.
7. Creating chunks when parent app `status` is already `'published'` or `'staged'`.
8. Mismatched `chunkId` vs `chunkIndex` (e.g., doc `'5'` with `chunkIndex: 0`).
9. Reverting `published -> staged` or setting `isPermanent: false` on update.
10. Deleting a published app or any of its binary chunks.
11. Mutating an already written chunk (`allow update: if false`).
12. Listing chunks (`allow list: if false`) or listing `/admins`.

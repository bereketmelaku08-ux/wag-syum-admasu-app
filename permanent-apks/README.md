# Permanent Built-in APKs

Any `.apk` file placed inside this `permanent-apks/` directory and pushed to your GitHub repository is automatically served on the public Download page as a **permanent, admin-locked** application:

- Available immediately to all visitors without login
- Persists across Render restarts and sleep cycles without requiring `GITHUB_TOKEN`
- Protected against deletion or unpublishing by the admin portal

For APKs larger than GitHub's 100 MB file limit, upload the `.apk` to a GitHub Release and set `PERMANENT_APK_URL` in Render Environment Variables (or add the link via the Admin workspace).

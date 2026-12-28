# Deploying BMS Loop (Vercel + MongoDB Atlas + Cloudinary + Clerk)

The steps below take about an hour the first time. Do them for a **staging** setup first (separate Atlas database, Clerk development instance, Cloudinary folder), test, then repeat for production.

## 1. MongoDB Atlas

1. Create an Atlas project and a cluster. Tier guidance:
   - **Free (M0):** fine for development. It has **no Atlas backups**; use `npm run db:export` (below).
   - **Flex:** takes automatic daily snapshots that cannot be turned off.
   - **Dedicated (M10+):** configurable snapshots and **continuous backup with point-in-time recovery**. Use this for production if you need to restore to a specific moment.
2. **Database users** (Database Access). Create two:
   - `bmsloop-ops`: roles `dbAdmin` + `readWrite` on database `bmsloop` **and** on `bmsloop_restore_drill` (the scratch copy the backup drill restores into). Used only from your machine for `npm run db:indexes`, `db:seed`, `db:export`, `db:restore`, `db:backup-drill`, `db:import-files`. Never put it in Vercel.
   - `bmsloop-app`: the application user. Create a **custom role** (Database Access → Custom Roles) on database `bmsloop`:
     - `find`, `insert`, `update`, `remove` on: `users`, `listings`, `listingrevisions`, `moderationresults`, `moderatorfeedbacks`, `transactions`, `notifications`, `imageassets`, `labelledexamples`, `ratelimits`
     - `find`, `insert` only on `auditlogs` (the audit log becomes append-only for the app)
     - optional, read-only metadata so `npm run verify:live` can check indexes with this user: `listIndexes`, `listCollections` on the database
     - no index, collection-management or user-management actions.

     If you prefer not to use a custom role, `readWrite@bmsloop` works, but the audit log is then not protected from the app itself.
3. **Network access.** Vercel Functions use changing IP addresses, so Atlas must allow `0.0.0.0/0` unless you use Vercel Static IPs (Pro/Enterprise) or Secure Compute (Enterprise), in which case allow only those addresses. With `0.0.0.0/0`, the protection is the dedicated user's strong random password, TLS (always on in Atlas) and least privilege. Rotate the password if it is ever exposed. For your own machine, add your IP for the ops user's work.
4. Copy the connection string for `bmsloop-app` (Connect → Drivers). This is `MONGODB_URI`; set `MONGODB_DB=bmsloop`.
5. From your machine, with the **ops** user's connection string in a local `.env`:
   ```bash
   npm install
   npm run db:indexes      # creates collections and all indexes
   npm run db:seed         # optional: the sample listings
   npm run db:import-files # optional: data from the previous file-based version (server/data)
   ```
6. Atlas → Alerts: enable alerts for connections, disk, and backup failures.

## 2. Cloudinary

1. Create a Cloudinary account. From the dashboard copy **Cloud name**, **API key**, **API secret** (`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`). The secret stays on the server; the browser uploads with a short-lived signature the server creates.
2. Settings → Security: keep **unsigned uploads disabled**, so only server-signed uploads are accepted. If you turn on **strict transformations**, allow the transformation `c_limit,w_1568,h_1568,q_auto:good,f_jpg`: the server sends that resized copy of each photo to the AI model.
3. Settings → Backup: turn on **automatic backup** (it is off by default) and run **Perform initial backup** for existing photos. Deleted or overwritten photos can then be restored.
4. Set `CLOUDINARY_FOLDER` (e.g. `prod`, `staging`) so environments don't mix. Photos are stored under `bmsloop/<folder>/listings/<userId>/…`.
5. Optional: `IMAGE_RETENTION_DAYS` (default 30) controls how long photos removed from a listing are kept for moderators before the daily cleanup deletes them.

Note: photo URLs are public but unguessable (random IDs). Photos of rejected listings are not linked anywhere public, but anyone holding a URL can open it. Use Cloudinary's authenticated delivery if that is not acceptable.

## 3. Clerk (sign-in)

1. Create a Clerk application.
2. Configure → **User & authentication**:
   - Email address: required; **Verify at sign-up** with **email verification code**; **Sign-in with email** using **email verification code**.
   - Password: off. Phone: off.
3. Configure → Restrictions: if your plan includes it, add an **allowlist** for `bmsce.ac.in`. The server enforces the domain regardless.
4. API keys: copy the **Publishable key** (`VITE_CLERK_PUBLISHABLE_KEY`), the **Secret key** (`CLERK_SECRET_KEY`), and the **JWKS Public Key** (PEM; `CLERK_JWT_KEY`, with newlines as `\n`).
5. Set `CLERK_AUTHORIZED_PARTIES` to your site URL(s), e.g. `https://bmsloop.vercel.app,https://loop.bmsce.ac.in`. It is required in production (VERCEL_ENV=production refuses sign-in without it), and tokens issued to any other site are refused.
   Use a Clerk **development** instance for staging: `npm run verify:live` creates test sessions through Clerk's Backend API, which Clerk only allows on development instances.
6. Configure → Webhooks: add `https://<your-domain>/api/webhooks/clerk` with events `user.updated` and `user.deleted`. Copy the signing secret to `CLERK_WEBHOOK_SECRET`.
7. Set `ADMIN_EMAILS` to the college addresses that should be administrators. They are promoted on sign-in. Everyone else starts as Student; an administrator can set Faculty or Administrator with `PATCH /api/admin/users/:id`.

## 4. Vercel

1. Push the repository to GitHub (check `.env` is not committed: it is in `.gitignore`). Run `npm install` locally first and **commit the updated `package-lock.json`**.
   npm 11+ blocks dependency install scripts until approved. Approve only `esbuild` (installs Vite's build binary) and `fsevents` (macOS file watching): `npm install-scripts approve esbuild fsevents`. `mongodb-memory-server` does not need its install script (it downloads MongoDB the first time tests run). Vercel's build runs `npm install` itself.
2. Vercel → Add New Project → import the repository. Framework preset: **Vite** (`vercel.json` sets the build, the `/api` function, SPA routing, security headers and the daily cron).
3. Project Settings → Environment Variables: add every variable from `.env.example` for **Production** (and separately for Preview with staging values). Mark secrets as Sensitive. Required:
   `MONGODB_URI`, `MONGODB_DB`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER`, `VITE_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_JWT_KEY`, `CLERK_AUTHORIZED_PARTIES`, `CLERK_WEBHOOK_SECRET`, `ADMIN_EMAILS`, `ALLOWED_EMAIL_DOMAIN`, `VITE_ALLOWED_EMAIL_DOMAIN`, `CRON_SECRET`, `ANTHROPIC_API_KEY`.
   Optional: `APP_ORIGINS` (extra allowed origins), model names, `IMAGE_RETENTION_DAYS`, `MONGODB_MAX_POOL_SIZE`.
4. Deploy. Then check:
   - `https://<domain>/api/health` returns `"database": {"ok": true}`, `"auth": {"configured": true}`, `"storage": {"configured": true}`.
   - Sign in, create a listing with a photo, approve/reject as an admin, sign out and back in.
5. The image cleanup cron runs daily (`/api/cron/cleanup-images`, protected by `CRON_SECRET`). Hobby plans run cron jobs at most once a day, at some point within the scheduled hour.

The function's `maxDuration` is 120 seconds, enough for a moderation check with several photos.

## 5. Local development

```bash
cp .env.example .env    # fill in a development database, Clerk dev keys, Cloudinary
npm install
npm run dev:full        # API on :8787, Vite on :5173 (proxying /api)
npm test                # starts a throwaway local MongoDB via mongodb-memory-server
```

`npm test` downloads a MongoDB binary the first time. To test against an Atlas test database instead: `MONGODB_URI_TEST="mongodb+srv://…" npm test` (it creates and drops a uniquely named database). `npm run test:memory` runs without MongoDB, using the in-memory test repository.

## 6. Backups and disaster recovery

Atlas automated backups alone are not a complete backup strategy. Use all three layers:

| Layer | What | How |
| --- | --- | --- |
| Atlas snapshots | Whole database, managed by Atlas | Flex: daily, automatic. Dedicated: set a schedule and retention in the backup policy; enable continuous backup for point-in-time recovery. Free: none. |
| Independent export | Every collection as canonical Extended JSON lines (ObjectIds and dates preserved), stored outside Atlas | `npm run db:export backups/<date>` with the ops user, then copy the folder to separate storage (another cloud account or drive). Schedule it (e.g. a weekly cron job on another machine). `mongodump` also works for a binary archive. |
| Photos | Cloudinary originals | Cloudinary automatic backup (step 2.3). The JSONL export holds the `publicId` and URL of every photo, so photos can be matched to records after a restore. |

**Restoring the database**

- *Atlas snapshot:* Atlas → Cluster → Backup → choose snapshot (or point in time) → Restore to a **new** cluster first, check it, then point `MONGODB_URI` at it (or restore in place during a maintenance window; this replaces current data).
- *From an export:* restore into a **new** database first, check it, then switch:
  ```bash
  npm run db:restore -- backups/<date> --into bmsloop_restored   # refuses a non-empty target
  MONGODB_DB=bmsloop_restored npm run db:indexes
  ```
  Point a preview deployment at `bmsloop_restored` (`MONGODB_DB`), check it, then make it the live database (update `MONGODB_DB` in Vercel and the app user's role). Restoring over the live database needs `--into bmsloop --replace` and replaces its contents.
  The files are canonical Extended JSON, so `mongoimport --mode=insert` can also load them.
- *Photos:* Cloudinary Media Library → filter deleted assets → restore, or the Admin API `restore` endpoint for a list of public IDs.

**Test the recovery before launch:** restore the latest snapshot and the latest export into a scratch cluster, point a preview deployment at it, sign in, open a few listings with photos, and record how long it took. Repeat after major changes.

## 7. Launch verification (run before opening to students)

Put **staging** credentials in your local `.env` (staging Atlas database, Clerk development instance, `CLOUDINARY_FOLDER=staging`), then:

1. `npm test` — 90+ automated tests against a local MongoDB replica set.
2. `npm run verify:live -- --local-mongodb --only mongodb` — rehearses the database checks locally (optional).
3. `npm run verify:live` — checks the **real** services and writes `verify-report.json`:
   - Atlas: connection, replica set, TLS, least-privilege user, indexes, CRUD, duplicate protection, transactions (commit and rollback), pagination, pool reuse, reconnect, outage → 503;
   - Clerk: keys, JWKS, `CLERK_JWT_KEY`, a real session token verified by the server, forged token refused, webhook secret;
   - Cloudinary: signed upload, unsigned and tampered uploads refused, non-image refused, trusted size/format, retrieval, resized copy for the AI, replace and delete;
   - AI: the ten moderation scenarios against the real API (put photos in `scripts/fixtures/live/`, see the README there);
   - end-to-end: registration, domain enforcement, roles, upload, moderation, feedback, edit, resubmission, approval, marketplace, saved items, offer, handover code, Sold, persistence after restart.
   Everything it creates is deleted afterwards (audit-log entries stay, marked `verify-live+...`).
4. `npm run db:backup-drill` with the **ops** user — exports, restores into `bmsloop_restore_drill`, compares every document and drops the copy. Only call backups "working" after this passes.
5. Deploy to a **Preview/staging** Vercel environment, then `npm run smoke:staging -- https://<staging-url>` (routing, health, headers, auth, origin check, webhook and cron protection, no secrets in the bundle).
6. Staging test by hand (about 20 minutes, two browsers): sign up with a college email (code arrives by email), try a gmail address (refused), create a listing with a real photo, approve/reject as an admin, request changes and edit, make an offer from the second account, confirm the handover with the seller's code, sign out and in, delete a test user in the Clerk dashboard and check they are signed out (webhook).

## 8. What is still demo-grade

- Fees are illustrative; no payment provider is connected. Handovers are confirmed with a per-agreement code the seller shows the buyer.
- Offers notify the seller in the app; there is no chat or email.
- Moderator-only account management (roles, suspension) is available through the API but has no screen yet.
- An offer reserves the item immediately (at most 3 per buyer at a time); the seller can cancel unwanted reservations.

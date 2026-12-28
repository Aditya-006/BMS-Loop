# BMS Loop data architecture (MongoDB Atlas)

MongoDB Atlas is the single source of truth. Every account, listing, revision, moderation result, piece of feedback, offer, notification, saved item and setting is stored there. Photos are stored in Cloudinary; MongoDB holds only their references. Nothing is kept in browser storage.

```
Browser (React, Vite)                 Vercel Function api/index.js            External services
───────────────────                   ──────────────────────────────          ─────────────────
Clerk session token  ──Bearer──▶      server/app.js (router, roles)
                                       ├─ services/users.js         ──▶ Clerk Backend API (profile, verified email)
                                       ├─ services/listings.js      ──▶ pipeline/ (AI moderation) ──▶ Anthropic API
                                       ├─ services/uploads.js       ──▶ Cloudinary (sign, verify, delete)
                                       ├─ services/transactions.js
                                       └─ db/mongoRepo.js (Mongoose) ──▶ MongoDB Atlas
Photo files ─────── signed direct upload ─────────────────────────────▶ Cloudinary
```

- Only `server/db/mongoRepo.js` builds database queries. Services pass it validated primitives, so request bodies can never become query operators. The connection also runs with Mongoose `sanitizeFilter`; the repository marks its own operators as trusted.
- One Mongoose connection pool per process, cached on `globalThis`, so warm Vercel instances reuse it instead of opening a connection per request (`server/db/connection.js`). Commands are not buffered: if Atlas is unreachable, requests fail within seconds with HTTP 503 and `Retry-After`, and the next request reconnects.
- Only Mongoose is used (no separate native driver).

## Collections

| Collection | Purpose | Key fields |
| --- | --- | --- |
| `users` | Accounts | `authProvider`, `authProviderId` (Clerk user ID), `email`, `name`, `role` (`student` / `faculty` / `admin`), `department`, `avatar {assetId, publicId, url}`, `status` (`active` / `suspended` / `deactivated`), `preferences {showEmail, showSaved}`, `savedListingIds[]`, `lastLoginAt`, timestamps |
| `listings` | Current state of each listing | `sellerId`, `sellerName`, `title`, `description`, `category`, `price`, `originalPrice`, `condition`, `location`, `images[] {assetId, publicId, url}`, `status`, `isPublished`, `publishedAt`, `revision`, `clientRequestId`, `moderation {state, revision, resultId, classification, confidence, imageAssessment, leaseId, startedAt, finishedAt, error}`, `aiPriority`, `productType`, `lastSystemAction`, `lastModeratorDecision`, timestamps |
| `listingrevisions` | Every submitted version | `listingId`, `revision`, `kind` (`created` / `edited` / `resubmitted` / `imported`), `snapshot` (all listing fields), `changedFields`, `sellerNote`, `previousStatus`, `createdBy`, `outcome {status, action, classification, confidence, reason, riskFlags, imageAssessment}` |
| `moderationresults` | Every automated check | `listingId`, `revision`, `verificationId`, `trigger`, `classification`, `confidence`, `accuracyAssessment`, `reason`, `riskFlags`, `missingInformation`, `textAnalysis`, `imageRecognition {performed, assessment (MATCH/MISMATCH/UNCERTAIN), detectedObjects, expectedProduct, matchesListing, prohibitedItemDetected, prohibitedItems, reason, images[]}`, `signals`, `engine`, `systemAction`, `analysedAt` |
| `moderatorfeedbacks` | Feedback history (append-only) | `listingId`, `sellerId`, `revision`, `moderatorId` (null = automated check), `source`, `type` (`changes_requested` / `rejected` / `auto_rejected`), `message`, `category`, `addressed`, `addressedAt`, `addressedInRevision`, `createdAt` |
| `transactions` | Offers, agreements, handovers | `listingId`, `buyerId`, `sellerId`, `amount`, `message`, `status` (`agreed` / `completed` / `cancelled`), `handoverCode` (random, shown to the seller only), `listingSnapshot`, `idempotencyKey`, `agreedAt`, `completedAt`, `cancelledAt` |
| `notifications` | In-app notifications | `userId`, `type`, `listingId`, `title`, `message`, `read`, `createdAt` (expire after 180 days) |
| `auditlogs` | Append-only record of every action | `type`, `listingId`, `actorId`, `actorType` (`user` / `moderator` / `system`), `revision`, `data`, `createdAt` |
| `imageassets` | Cloudinary references | `publicId`, `url` (secure URL), `ownerId`, `listingId`, `purpose` (`listing` / `avatar`), `format`, `bytes`, `width`, `height`, `status` (`pending` / `attached` / `detached` / `deleted`), `createdAt` (upload time), `attachedAt`, `detachedAt`, `deletedAt` |
| `labelledexamples` | Training data from human decisions | `listingId`, `revision`, `listing`, `label`, `adminDecision`, `violationCategory`, `reviewerNote`, `reviewerId`, `imageVerification`, `modelPrediction`, `override` |
| `ratelimits` | Rate-limit counters | `_id` (key + window), `count`, `expiresAt` (TTL) |

No `messages` or `reports` collections were created: BMS Loop has no messaging or user-reporting feature, and your brief asked not to add collections for features that don't exist. Offers notify the seller through `notifications`.

Schemas are strict (`strict: 'throw'`) with validation: lengths, enums, number ranges, at most 4 photos per listing, at most 200 saved items, image size at most 5 MB.

## Relationships

```
users 1──* listings (sellerId)
listings 1──* listingrevisions (listingId, unique per revision)
listings 1──* moderationresults (listingId); listings.moderation.resultId → latest result
listings 1──* moderatorfeedbacks (listingId); moderatorfeedbacks.moderatorId → users
listings 1──* imageassets (listingId); users 1──* imageassets (ownerId)
listings 1──* transactions (listingId); transactions.buyerId / sellerId → users
users 1──* notifications (userId)
users *──* listings via users.savedListingIds
auditlogs → listings (listingId), users (actorId)
```

Listings embed photo references (`images[]`) and a copy of the seller's name, so the marketplace renders from one query. Revisions, feedback, results and audit entries are separate collections because they grow without bound.

## Indexes

All defined in `server/db/models.js`. Create them with `npm run db:indexes` (production runs with `autoIndex` off).

| Collection | Index | Why |
| --- | --- | --- |
| users | `{email: 1}` unique | one account per college email |
| users | `{authProviderId: 1}` unique (partial: string) | one account per Clerk user; imported accounts may not have one yet |
| listings | `{sellerId: 1, createdAt: -1}` | My listings |
| listings | `{status: 1, createdAt: -1}` | status queries |
| listings | `{isPublished: 1, publishedAt: -1, _id: -1}`, `{isPublished: 1, category: 1, publishedAt: -1}`, `{isPublished: 1, price: 1, _id: 1}` | marketplace pages, category filter, price sorts |
| listings | `{status: 1, aiPriority: 1, updatedAt: -1}` | moderation queue ordering |
| listings | `{sellerId: 1, clientRequestId: 1}` unique (partial) | duplicate-submission protection |
| listings | `{createdAt: -1}`, `{productType: 1, status: 1, createdAt: -1}` | price/duplicate anomaly checks |
| listingrevisions | `{listingId: 1, revision: 1}` unique | one record per version |
| moderationresults | `{listingId: 1, createdAt: -1}`, `{verificationId: 1}` unique | results by listing |
| moderatorfeedbacks | `{listingId: 1, createdAt: -1}`, `{sellerId: 1, addressed: 1, createdAt: -1}` | feedback by listing and time |
| transactions | `{listingId: 1}` unique (partial: status `agreed`) | only one active agreement per listing |
| transactions | `{buyerId: 1, idempotencyKey: 1}` unique (partial), `{buyerId: 1, createdAt: -1}`, `{sellerId: 1, createdAt: -1}` | idempotent offers, user history |
| notifications | `{userId: 1, read: 1, createdAt: -1}`, TTL on `createdAt` | unread counts and lists |
| auditlogs | `{listingId: 1, createdAt: 1}`, `{createdAt: -1}`, `{actorId: 1, createdAt: -1}` | audit trail per listing / actor |
| imageassets | `{publicId: 1}` unique, `{ownerId: 1, status: 1, createdAt: -1}`, `{status: 1, updatedAt: 1}`, `{listingId: 1}` | ownership checks, cleanup |
| ratelimits | TTL on `expiresAt` | counters expire automatically |

## Consistency, idempotency and concurrency

- **Duplicate submissions.** New listings carry a `clientRequestId`; a repeat returns the original listing. Edits and resubmissions must send `expectedRevision`; a second identical submission gets 409. Moderator decisions carry an idempotency key and the expected revision. Offers carry an idempotency key, and the partial unique index stops two buyers reserving the same item.
- **Conditional updates.** Every status change is a single `findOneAndUpdate` conditioned on the listing's current revision and status, so a double click or two moderators acting at once cannot both succeed.
- **Analysis lease.** An automated check takes a lease on the revision it is analysing. A result for a revision that has since been edited is discarded, and a check that dies is retried after 3 minutes or by "Re-run analysis".
- **MongoDB transactions** wrap every multi-document change: listing + revision + feedback + image assets + audit + notification + labelled example. Atlas clusters are replica sets, so transactions are available on every tier.
- **Model calls never run inside a transaction.** The pipeline runs first (up to about a minute), then its result is applied in a short transaction.

## API

All endpoints are under `/api`. "User" means a valid Clerk session token (`Authorization: Bearer …`) for an active account with a verified `@bmsce.ac.in` email. "Admin" means `role: admin` in MongoDB. Roles are never taken from the request.

| Method and path | Access | Purpose |
| --- | --- | --- |
| `GET /api/health` | public | Database, sign-in, storage and AI configuration status (no secrets) |
| `GET /api/me` | user | The account (created on first sign-in) |
| `PATCH /api/me` | user | `{department, preferences: {showEmail, showSaved}, avatarAssetId}`. Role and email cannot be changed here. |
| `GET /api/me/saved`, `PUT /api/me/saved/:listingId`, `DELETE /api/me/saved/:listingId` | user | Saved items |
| `GET /api/listings?category&q&condition&maxPrice&sort&cursor&limit` | user | Marketplace (Approved only), paginated |
| `GET /api/listings/:id` | user | Public view; owner and admin views include feedback and history; pending/rejected listings are 404 for others |
| `POST /api/listings` | user | `{title, description, category, price, originalPrice, condition, location, images: [assetId], clientRequestId, note}`. Runs the full moderation pipeline and returns the outcome. |
| `PUT /api/listings/:id` | owner | Edit (same fields + `expectedRevision`). Creates a new revision, unpublishes, re-runs moderation. Any `status` field is ignored. |
| `POST /api/listings/:id/resubmit` | owner | `{note, expectedRevision}`; resubmission without edits always goes to a moderator |
| `GET /api/my/listings` | user | Own listings with feedback and revisions |
| `POST /api/uploads/sign` | user | `{purpose, contentType, bytes}` → signed Cloudinary upload fields |
| `POST /api/uploads/confirm` | user | `{publicId}` → verifies the upload with Cloudinary and records it |
| `POST /api/uploads/import` | user | `{url}` → Cloudinary imports an https image link |
| `DELETE /api/uploads/:assetId` | owner | Delete an unused upload (photos on a listing are removed by editing) |
| `GET /api/transactions`, `POST /api/transactions` | user | List / make an offer `{listingId, amount, message, idempotencyKey}` (reserves the item) |
| `PATCH /api/transactions/:id`, `POST /api/transactions/:id/cancel`, `POST /api/transactions/:id/complete` | buyer / party | Edit offer, cancel, confirm handover `{handoverCode}` (the per-agreement code only the seller sees; 5 attempts per hour) |
| `GET /api/notifications`, `POST /api/notifications/read` | user | Notifications and unread count; mark read |
| `GET /api/admin/listings?tab=pending\|waiting\|other&cursor` | admin | Moderation queue with full analysis and counts |
| `POST /api/admin/listings/:id/decision` | admin | `{decision: approve\|request_changes\|reject, note, category, expectedRevision, idempotencyKey}` |
| `POST /api/admin/listings/:id/reverify` | admin | Re-run the analysis (never undoes a human decision) |
| `GET /api/admin/audit?listingId=` | admin | Audit log for a listing |
| `GET /api/admin/users`, `PATCH /api/admin/users/:id` | admin | List accounts; set `role` (student/faculty/admin) or `status` (active/suspended). Not on your own account. |
| `GET /api/admin/policy`, `GET /api/admin/dataset/export` | admin | Moderation policy; labelled examples (NDJSON) |
| `POST /api/webhooks/clerk` | Clerk (signed) | `user.updated` keeps name/email in sync; `user.deleted` deactivates the account |
| `GET /api/cron/cleanup-images` | Vercel Cron (`CRON_SECRET`) | Deletes abandoned uploads (>24 h) and detached photos (>`IMAGE_RETENTION_DAYS`) |

Errors are JSON `{error, fields?}` with 400 (malformed), 401 (not signed in / bad token), 403 (not allowed), 404, 409 (conflict / duplicate), 413, 415 (not JSON), 422 (validation), 429 (rate limited), 503 (database unavailable, with `Retry-After`).

## Security summary

- Database access is server-side only. No MongoDB, Cloudinary, Clerk-secret or model credentials reach the browser; only `VITE_CLERK_PUBLISHABLE_KEY` and `VITE_ALLOWED_EMAIL_DOMAIN` are public.
- Session tokens are verified on every request (RS256 signature, expiry, not-before, authorised party). The account must exist in MongoDB, be active, and have a verified `@bmsce.ac.in` email from Clerk.
- Ownership is checked on every edit, resubmission, photo use and photo deletion; admin role on every moderation route; admins cannot moderate their own listings or change their own role.
- Rate limits (stored in MongoDB, so they hold across serverless instances): sign-in provisioning, listing writes, uploads, offers, handovers and moderation actions.
- Inputs are validated by type and length before reaching the repository; IDs must be 24-hex; search text is escaped and limited to 60 characters.
- Requests from other origins are rejected; the API uses bearer tokens, not cookies, so it is not exposed to CSRF.
- Photos are uploaded to a path containing the uploader's ID and signed by the server; size and format are re-checked with Cloudinary's Admin API before use.

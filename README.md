# BMS Loop — Campus Marketplace

A BMSCE-only campus marketplace. Frontend: React + Vite. API: Node, run as a Vercel Function. Data: MongoDB Atlas (via Mongoose). Photos: Cloudinary. Sign-in: Clerk, with a verified college email.

Every listing, and every edit, is checked automatically, including its photos. Depending on the result it is approved, rejected, or sent to a moderator. Sellers see moderator feedback and can edit and resubmit.

## Requirements

- Node.js 20.10+ and npm
- For a full setup: a MongoDB Atlas cluster, a Cloudinary account, a Clerk application, and optionally an Anthropic API key (used for photo recognition)

## Run locally

```bash
cp .env.example .env      # fill in the values (see docs/DEPLOYMENT.md)
npm install
npm run db:indexes        # once, using an Atlas user that may create indexes
npm run db:seed           # optional: sample listings
npm run dev:full          # API on :8787 and Vite on :5173
```

`npm run server` tells you if any configuration is missing. Without `ANTHROPIC_API_KEY` the app still works, but no listing that has a photo can be approved automatically; all of them go to a moderator.

## Tests

```bash
npm test              # starts a temporary local MongoDB (mongodb-memory-server)
npm run test:memory   # no MongoDB needed, uses the in-memory test repository
MONGODB_URI_TEST="mongodb+srv://…/?" npm test   # against a disposable Atlas database
```

Against your real accounts (use staging credentials in `.env`):

```bash
npm run verify:live                 # MongoDB Atlas, Clerk, Cloudinary, AI moderation, full end-to-end run
npm run db:backup-drill             # export → restore into a copy → compare (ops database user)
npm run smoke:staging -- https://<your-staging>.vercel.app
```

The tests use local stand-ins for Clerk, Cloudinary and the AI model. These stand-ins check real token signatures and real upload signatures, so no accounts or keys are needed to run them.

## Deploy

Follow [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). It covers:
- Atlas: database users, network access, indexes;
- Cloudinary;
- Clerk;
- Vercel environment variables;
- backups and the restore process.

The data model and the full API are described in [docs/DATABASE.md](docs/DATABASE.md). Moderation is described in [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Functionality

- **Sign-in:** a 6-digit code is emailed by Clerk, and only verified `@bmsce.ac.in` addresses are accepted. Roles are stored in MongoDB: Student, Faculty or Administrator.
- **Marketplace:** paginated, with search, filters, sorting and saved items. Saved items are stored on the account.
- **Listings:** sellers create and edit listings with up to 4 photos. Photos are uploaded directly to Cloudinary using a server signature, and sellers can delete or replace them.
- **Automated check** on every submission and edit, made up of:
  - campus policy rules;
  - completeness and price checks;
  - photo recognition compared against the listing (MATCH / MISMATCH / UNCERTAIN), with prohibited-item detection.

  Allowed listings are approved automatically and Not allowed listings are rejected automatically. Everything else goes to a moderator, as does any failure of the check itself.
- **Moderation desk:**
  - approve, request changes (with written feedback) or reject;
  - re-run the analysis;
  - see the version diff, feedback history and audit log.
- **Sellers:** an Action required view, notifications, and version history.
- **Offers and handovers:** an offer reserves the item and notifies the seller. Only one agreement per item is allowed at a time.
- **Account settings:** department and privacy settings are stored in MongoDB.

## Demo limitations

- No money is collected. Deposits and fees are illustrative. Handovers are confirmed with a 6-digit code that only the seller sees; the buyer enters it on receiving the item.
- Notifications are in-app only. There is no messaging between buyers and sellers.
- Roles and suspensions are managed through the admin API. There is no admin screen for them yet.
- The image and text analysis use general models zero-shot, so no accuracy is claimed. To train a model on your own data, see `docs/VERIFICATION.md`.
- Sample listing photos are remote Unsplash URLs.

## Structure

```text
api/index.js              Vercel Function entry (all /api routes)
frontend/                 React app (App.jsx, ListingForm, SellerListings, VerificationPanel, AuthScreen, NotificationBell, api.js)
server/
  app.js                  Router, authentication, role checks, error handling
  runtime.js              Builds the app once per instance (connection reuse)
  index.js                Local development server
  http.js                 Request parsing, input validation
  db/                     connection.js, models.js (Mongoose schemas + indexes), mongoRepo.js (all queries)
  services/               users, listings (moderation workflow), uploads (Cloudinary), transactions
  integrations/           clerk.js (token + webhook verification), cloudinary.js (signing, Admin API)
  pipeline/               AI moderation stages (policy rules, image verification, decision, automation)
  ml/                     train.js, evaluate.js, image-check.js
  models/                 Trained text model (optional, committed to deploy)
  tests/                  Pipeline, image, repository contract and API tests
scripts/db.js             indexes, seed, export (off-site backup), export-labels, import-files
docs/                     DATABASE.md, DEPLOYMENT.md, VERIFICATION.md
vercel.json               Build, function, rewrites, cron, security headers
```

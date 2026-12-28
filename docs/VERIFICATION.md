# BMS Loop listing verification

Every submitted listing is analysed by the server and given exactly one classification, which is acted on immediately:

| Classification | System action | Listing status | Dashboard indicator |
| --- | --- | --- | --- |
| **Allowed** (and photos MATCH) | Approved and published automatically | `Approved` | Green, shield-check icon |
| **Requires further verification** | Sent to the moderation dashboard | `Pending Review` | Amber, shield-question icon |
| **Not allowed** | Rejected automatically; the seller sees why | `Rejected` | Red, shield-alert icon |

Moderators can approve, request changes or reject any listing, including overriding an automatic action (with a reason). Sellers edit and resubmit; every edit goes through the whole pipeline again.

## What is and is not "AI" here

- **No model has been trained on BMS Loop data.** There is no labelled dataset yet, so no accuracy figures exist and none are claimed.
- **Image recognition and listing-text analysis use general vision/language models zero-shot** (Claude via the Anthropic API, key on the server only). They follow the campus policy in their prompts; they are not fitted to your data.
- **Without a model key** the server runs deterministic checks only (policy rules, completeness, price anomalies). Photos cannot be verified, so **no listing with a photo can be approved automatically**; they all wait for a moderator. Clearly prohibited text is still rejected automatically.
- **Trained text classifier**: you can train one from moderator decisions (`npm run ml:train`). It does not exist until you do.
- `confidence` is the system's estimate for one decision, uncalibrated until validated against labelled data.

## Architecture

```
Browser (React)  ──Clerk session token──▶  api/index.js (Vercel Function) / server/index.js (local)
                                       │
  services/users.js         Clerk sign-in, verified college email, roles
  services/listings.js      listings, status machine, ownership checks, feedback, revisions
  services/uploads.js       signed Cloudinary uploads, ownership, cleanup
  db/mongoRepo.js           MongoDB Atlas (Mongoose); see docs/DATABASE.md
                                       │
  pipeline/ (runs on every submission, edit and resubmission)
   1 normalize.js          listing fields only; seller identity dropped
   2 policyRules.js        campus policy rules on the text (block tier / review tier, with guards)
   3 scope.js              product type and how campus policy treats it
   4 completeness.js       missing photo/specs, vague text, contradictions
   5 anomaly.js            price checks, high-value items, duplicates
   6 imageVerification.js  blind recognition per photo -> comparison with listing -> MATCH/MISMATCH/UNCERTAIN
   7 llmAnalyzer.js        listing-text model (text only)                 } 6 and 7 run in parallel
   8 textModel.js          trained text classifier (optional)
   9 decision.js           fusion -> one classification + confidence + reason
  10 automation.js         classification + history -> auto_approve / auto_reject / manual_review
```

## Image recognition and product-image verification

`server/pipeline/imageVerification.js`. It runs inside the pipeline on every submission and cannot be skipped: when it is not possible (no key, no photo, a photo that fails to load) the result is UNCERTAIN, which blocks automatic approval.

1. **Blind recognition, one call per photo, in parallel.** A vision model (default `claude-sonnet-5-5`) is shown only the photo. It is not told the title, description or category, so a seller's wording cannot steer what it "sees". It reports the main object, other objects, legible text, photo type (real photo, stock image, screenshot), quality, and any prohibited items with a certainty of `clear` or `possible`. Filenames and metadata are never sent.
2. **Comparison** (text-only call, default `claude-haiku-5-5`). The recognised observations are compared with the title, description and category: MATCH, MISMATCH or UNCERTAIN per photo. Close-ups, the box or accessories of the same item count as MATCH.
3. **Deterministic aggregation in code.** Any MISMATCH makes the listing MISMATCH; all photos MATCH makes it MATCH; anything else is UNCERTAIN. Unusable or failed photos are always UNCERTAIN, whatever the model said. Every photo (up to 4) is assessed.
4. **Cross-check.** The recognised object names are also run through the campus policy word lists. A prohibited term the model did not flag sends the listing to a moderator.

How it feeds the decision:

| Photo result | Effect |
| --- | --- |
| MATCH | Required for Allowed. The listing still has to pass every other check. |
| MISMATCH | Requires further verification (never auto-approved). |
| UNCERTAIN, not performed, or no photo | Requires further verification. |
| Prohibited item seen with certainty `clear` in an auto-reject category (weapons, drugs, alcohol, tobacco/vapes, hazardous materials, sexual content, wildlife) | **Not allowed**, whatever the title says. The text model cannot overrule it, because it never sees the photo. |
| Prohibited item only `possible`, or in another category (for example an ID card) | Requires further verification. |
| Stock image, screenshot or render | Flagged for review (`flagNonOriginalPhotos`). |

Output (`image_verification` on every result):

```json
{
  "image_assessment": "MISMATCH",
  "detected_objects": ["a vape pen"],
  "expected_product": "Engineering Mathematics textbook",
  "matches_listing": false,
  "prohibited_item_detected": true,
  "reason": "Image 1 shows a vape pen, not the advertised \"Engineering Mathematics textbook\". Image 1 clearly shows a prohibited item: vape pen (Cigarettes, tobacco and vaping products).",
  "images": [{ "index": 1, "ref": "/api/images/<sha256>.jpg", "assessment": "MISMATCH", "primary_object": "a vape pen", "quality": "clear", "photo_type": "real_photo", "prohibited_items": [{ "category": "tobacco", "item": "vape pen", "certainty": "clear" }], "reason": "..." }]
}
```

Limits: a photo cannot prove ownership, authenticity or that an item works. Recognition quality depends on the model; check it on your own photos with `npm run check:images` before relying on it.

## Listing workflow, editing and moderator feedback

```
submit ──▶ Pending Review ──pipeline──▶ Approved | Pending Review (moderator queue) | Rejected
moderator: Approve ─▶ Approved     Request changes (feedback required) ─▶ Changes Requested     Reject (reason required) ─▶ Rejected
seller:   Edit listing ─▶ Pending Review ─pipeline─▶ ...      Resubmit for review (no edits) ─▶ Pending Review ─▶ moderator
buyer:    Approved ─▶ Under Agreement ─▶ Sold (handover code)
```

Safeguards, all enforced on the server (`server/services/listings.js`):

- Only the owner can edit or resubmit a listing (403 otherwise). Moderator actions need the moderator role; moderators cannot moderate their own listings.
- There is no way for a seller to set a status. Edits ignore any `status` field; only the pipeline, a moderator or a transaction step changes status.
- Any edit creates a new version, unpublishes the listing (it is hidden while being checked), and runs the full pipeline including image verification of every photo.
- A listing that was **Rejected** can never be approved automatically again: if the new version is rated Allowed, it goes to a moderator. Not allowed is still rejected automatically.
- A resubmission without changes always goes to a moderator.
- A result for a version that has since been edited again is discarded. Edits are refused while a check is running.
- Rejected and pending listings, and their photos, are invisible to other users (404).
- Photos kept in an edit must already belong to that listing; new photos must have been uploaded by the seller. Photo format and size are confirmed with Cloudinary (JPEG/PNG/WebP/GIF, at most 5 MB), not taken from the browser.
- Every result is saved in `moderationresults`; if the AI service fails, times out or returns invalid output, the listing stays pending for a moderator.

History: every version keeps its snapshot, changed fields, seller note and outcome; every piece of feedback is appended (never overwritten); every system and moderator decision is recorded. Sellers see their feedback (exact text and time, latest first, earlier feedback expandable) and their version history under **My activity → Action required**. Moderators see the full history, a diff against the previous version, and the audit trail (`auditlogs`, append-only for the app's database user).

## Data model and API

Everything is stored in MongoDB Atlas; photos are in Cloudinary. Collections, indexes, relationships and the full API are in [DATABASE.md](DATABASE.md). Deployment, keys and backups are in [DEPLOYMENT.md](DEPLOYMENT.md).

## Configuration (`server/policy.config.json`)

No code changes are needed to adjust policy:

- `campusRules`: set `electric_kettle`, `heating_cooking_appliances`, `motor_vehicles`, `drones`, `live_animals`, `blades_and_tools` to `allowed`, `review` or `prohibited`. They ship as `review` because the college's actual rules have not been confirmed.
- `blockRules` / `reviewRules`: terms, regex patterns and benign exceptions per policy category.
- `productTypes` / `groupPolicy`: what is in scope and which groups are higher-risk.
- `automation`: switches for automatic approval and rejection, and `autoApproveAfterChangesRequested` (default `true`: a corrected listing can be approved automatically if the new check passes; set `false` to require a moderator).
- `imageVerification`: `requireAllImagesMatch`, `flagNonOriginalPhotos`, `prohibitedCategories`, `autoRejectCategories`.
- `thresholds`: `allowMinConfidence`, `rejectMinConfidence`, `highValuePriceINR`, price-ratio and duplicate settings.

The `priceRangeINR` values are rough editable defaults, not market data. Once eight or more approved listings of a product type exist, the anomaly stage compares against those instead.

## Test examples

`npm test` runs 72 tests in three files:

- `pipeline.test.js`: 30 hand-written listings (8 Allowed, 12 Requires further verification, 10 Not allowed) with their photos scripted to MATCH, decision fusion, automatic-action rules, and the seller-identity guarantee.
- `images.test.js`: image scenarios: matching photo, the textbook-with-a-vape-photo example, shoes for a textbook, blurry and cluttered photos, multiple photos with one wrong, prohibited items the text model cannot overrule, possible vs clear sightings, stock photos, provider failures, and a check that the recogniser never receives the seller's text.
- `workflow.test.js`: the HTTP API end to end: sign-in, automatic approval/rejection, moderation queue, request changes, feedback history, owner-only edits, ignored `status` fields, unpublishing during re-checks, rejected listings never auto-approved, unchanged resubmission, own-listing moderation, overrides, transactions, validation, image privacy, training labels, and persistence across a server restart.

The model provider is replaced by a scripted stand-in (`server/tests/mockProvider.js`), so these tests check everything around the models (requests, parsing, aggregation, decisions, workflow) but not how well a real model recognises photos. Use `npm run check:images` with a key for that. Passing tests says the code behaves as designed; it says nothing about accuracy on real listings.

## Training and improving the model with real data

### 1. Collect labels

Every administrator decision in the moderation desk (manual reviews and overrides of automatic actions) stores one document in the `labelledexamples` collection, in the same transaction as the decision. Export them for training with `npm run db:export-labels` (writes `server/data/labelled.jsonl`, which is not committed) or from the admin API `GET /api/admin/dataset/export`. Each example looks like:

```json
{
  "example_id": "audit entry id",
  "recorded_at": "2026-11-16T06:29:41.000Z",
  "listing_id": "user-1794...",
  "listing": { "title": "", "description": "", "category": "", "price": 0, "originalPrice": null, "condition": "", "images": [{ "kind": "upload", "sha256": "", "mediaType": "image/jpeg" }] },
  "label": "Allowed | Requires further verification | Not allowed",
  "admin_decision": "approve | request_changes | reject",
  "revision": 2,
  "image_verification": { "image_assessment": "MISMATCH", "detected_objects": ["a pair of shoes"], "prohibited_item_detected": false },
  "violation_category": "Prohibited item | Counterfeit or fraud | ...",
  "reviewer_note": "",
  "reviewer": "admin@bmsce.ac.in",
  "model_prediction": { "classification": "", "confidence": 0, "risk_flags": [], "engine_mode": "", "policy_version": "" },
  "override": false,
  "label_source": "administrator"
}
```

Photos are referenced by their Cloudinary public ID and URL, so the dataset is ready for image models too.

What a usable dataset needs:

- At least a few hundred reviewed listings per class before trusting any metric. "Not allowed" is naturally rare, so expect to collect for a while, or add clearly marked red-team examples written by moderators.
- Written labelling guidelines, and a sample labelled independently by two administrators to measure agreement. If they disagree often, fix the policy wording before training.
- Audits of the automatic decisions. Auto-approved and auto-rejected listings never reach an administrator, so they produce no labels and their errors go unseen. Regularly review a random sample of both from the "Published & rejected" tab; correcting one records a label.
- Labels made on the merits. Because admins see the AI result first, labels are biased toward it.
- A time-based hold-out (train on older listings, test on newer ones) in addition to the random split, since listings change with the semester.

### 2. Evaluate the current system

```bash
npm run db:export-labels            # labels from MongoDB -> server/data/labelled.jsonl
npm run ml:evaluate                 # deterministic checks only (no model calls)
npm run ml:evaluate -- --with-llm   # full system incl. image recognition (uses the model API)
npm run check:images -- --title "Engineering Mathematics textbook" --image ./photo.jpg   # one-off photo check
npm run ml:evaluate -- --sweep      # effect of allowMinConfidence
```

Reports accuracy, per-class precision, recall and F1, the confusion matrix, and four rates to watch: false rejection (legitimate → Not allowed), legitimate held, false approval (prohibited → Allowed), and prohibited held. It also lists each disagreement with the administrator label; those are your best source of rule fixes.

### 3. Train the text classifier

```bash
npm run ml:train
```

Trains a hashed TF-IDF multinomial logistic regression (`server/pipeline/textModel.js`), refuses to run below `textModel.minExamplesPerClass` per class, holds out a stratified 20% test split and prints its metrics. The model is written to `server/models/text-model.json`; commit it to deploy it (Vercel bundles `server/**/*.json`), or restart the local server to load it. It contributes a review signal only and cannot reject a listing by itself; change that only after its false-rejection rate has been measured.

### 4. Tune thresholds

Change `thresholds` in `policy.config.json`, rerun `ml:evaluate`, and compare false-approval against false-rejection rates. Pick thresholds on a validation split and confirm once on the test split.

### 5. Upgrade the models

`imageVerification.js`, `llmAnalyzer.js` and `textModel.js` are the only model-specific files. Replace any of them with a stronger or self-hosted model (a fine-tuned transformer text classifier, CLIP-style image-text similarity, a fine-tuned vision-language model, an object detector for prohibited items) by returning the same shape; the decision stage and dashboard do not change. A Python training stack is a reasonable choice for that step: export with `GET /api/admin/dataset/export` or `npm run db:export-labels`.

## Known limitations

- Without a model key, photos are not verified and every listing with a photo goes to a moderator.
- A photo cannot prove ownership, authenticity or that an item works. High-value items are always held for supporting evidence.
- Recognition can be wrong. A clear prohibited sighting rejects automatically; moderators can reverse it, and the seller sees the reason.
- Keyword rules miss paraphrases and coded language; that is what the model stages and human review are for.
- Seller notifications are in-app (bell, Action required). There is no email or push notification, and offers do not open a chat.
- Listings created by the very first version of the app lived in browser storage and are not migrated; data from the file-based version can be imported with `npm run db:import-files`.

// Mongoose models for BMS Loop (MongoDB Atlas).
//
// Collections and relationships (all references are ObjectIds):
//
//   users ──< listings ──< listingrevisions
//               │  ├──< moderationresults      (one per automated check)
//               │  ├──< moderatorfeedbacks     (append-only history)
//               │  ├──< transactions >── users (buyer)
//               │  └──< imageassets            (Cloudinary references, no image bytes)
//   users ──< notifications
//   auditlogs          append-only record of every action (insert-only DB permission)
//   labelledexamples   one training example per human moderation decision
//   ratelimits         short-lived counters (TTL)

import mongoose from 'mongoose'
import { listingCategories, conditions, handoverLocations, MAX_LISTING_IMAGES } from '../../frontend/data.js'

const { Schema, model, models } = mongoose
const ObjectId = Schema.Types.ObjectId

export const LISTING_STATUSES = ['Pending Review', 'Approved', 'Rejected', 'Changes Requested', 'Under Agreement', 'Sold']
export const CLASSIFICATIONS = ['Allowed', 'Requires further verification', 'Not allowed']
export const IMAGE_ASSESSMENTS = ['MATCH', 'MISMATCH', 'UNCERTAIN']
export const ROLES = ['student', 'faculty', 'admin']
const reuse = (name, schema) => models[name] || model(name, schema)

// ---- users -------------------------------------------------------------------
const userSchema = new Schema({
  authProvider: { type: String, enum: ['clerk'], default: 'clerk' },
  // Sparse: accounts imported from the old file store have no Clerk ID until
  // their owner signs in with the same verified email.
  authProviderId: { type: String, trim: true, maxlength: 100 },
  email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254, match: /^[^\s@]+@[^\s@]+$/ },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  role: { type: String, enum: ROLES, default: 'student', required: true },
  department: { type: String, trim: true, maxlength: 80, default: '' },
  avatar: { type: new Schema({ assetId: { type: ObjectId, ref: 'ImageAsset' }, publicId: String, url: String }, { _id: false }), default: null },
  status: { type: String, enum: ['active', 'suspended', 'deactivated'], default: 'active', required: true },
  preferences: { showEmail: { type: Boolean, default: false }, showSaved: { type: Boolean, default: false } },
  savedListingIds: { type: [{ type: ObjectId, ref: 'Listing' }], validate: [v => v.length <= 200, 'At most 200 saved items.'] },
  lastLoginAt: Date,
}, { timestamps: true, strict: 'throw' })
userSchema.index({ email: 1 }, { unique: true })
userSchema.index({ authProviderId: 1 }, { unique: true, partialFilterExpression: { authProviderId: { $type: 'string' } } })
userSchema.index({ role: 1, createdAt: -1 })

// ---- image assets (Cloudinary) --------------------------------------------------
const imageAssetSchema = new Schema({
  publicId: { type: String, required: true, maxlength: 255 },
  url: { type: String, required: true, maxlength: 1000 },
  ownerId: { type: ObjectId, ref: 'User', required: true },
  listingId: { type: ObjectId, ref: 'Listing', default: null },
  purpose: { type: String, enum: ['listing', 'avatar'], required: true },
  format: { type: String, enum: ['jpg', 'jpeg', 'png', 'webp'], required: true },
  bytes: { type: Number, required: true, min: 1, max: 5 * 1024 * 1024 },
  width: Number,
  height: Number,
  // pending: uploaded, not yet on a listing (cleaned up after 24h)
  // attached: on a listing / profile; detached: removed by an edit (kept for history, then cleaned up)
  status: { type: String, enum: ['pending', 'attached', 'detached', 'deleted'], default: 'pending', required: true },
  attachedAt: Date,
  detachedAt: Date,
  deletedAt: Date,
}, { timestamps: true, strict: 'throw' })
imageAssetSchema.index({ publicId: 1 }, { unique: true })
imageAssetSchema.index({ ownerId: 1, status: 1, createdAt: -1 })
imageAssetSchema.index({ status: 1, updatedAt: 1 })
imageAssetSchema.index({ listingId: 1 })

// ---- listings ----------------------------------------------------------------------
const listingImageSchema = new Schema({
  assetId: { type: ObjectId, ref: 'ImageAsset', default: null }, // null only for seeded sample photos
  publicId: { type: String, default: null },
  url: { type: String, required: true, maxlength: 1000 },
  width: Number,
  height: Number,
}, { _id: false })

const snapshotFields = {
  title: { type: String, required: true, trim: true, minlength: 4, maxlength: 80 },
  description: { type: String, required: true, trim: true, minlength: 12, maxlength: 500 },
  category: { type: String, required: true, enum: listingCategories },
  price: { type: Number, required: true, min: 1, max: 1000000 },
  originalPrice: { type: Number, min: 0, max: 1000000, default: null },
  condition: { type: String, required: true, enum: conditions },
  location: { type: String, required: true, enum: handoverLocations },
  images: { type: [listingImageSchema], validate: [v => v.length <= MAX_LISTING_IMAGES, `At most ${MAX_LISTING_IMAGES} photos.`] },
}

const actionSchema = new Schema({
  action: String, note: String, revision: Number, at: Date,
  moderatorId: { type: ObjectId, ref: 'User' }, moderatorEmail: String, override: Boolean, idempotencyKey: String,
  classification: String, confidence: Number,
}, { _id: false })

const listingSchema = new Schema({
  sellerId: { type: ObjectId, ref: 'User', required: true },
  sellerName: { type: String, required: true, maxlength: 80 },
  sellerDepartment: { type: String, maxlength: 80, default: '' },
  ...snapshotFields,
  status: { type: String, enum: LISTING_STATUSES, required: true, default: 'Pending Review' },
  isPublished: { type: Boolean, required: true, default: false }, // publication status (derived from status, indexed)
  publishedAt: { type: Date, default: null },
  revision: { type: Number, required: true, default: 1, min: 1 },
  clientRequestId: { type: String, maxlength: 80 }, // idempotent creation
  // AI moderation status of the current revision
  moderation: {
    state: { type: String, enum: ['pending', 'analysing', 'completed', 'failed'], default: 'pending' },
    revision: Number,
    leaseId: String,
    startedAt: Date,
    finishedAt: Date,
    resultId: { type: ObjectId, ref: 'ModerationResult' },
    classification: { type: String, enum: [...CLASSIFICATIONS, null] },
    confidence: Number,
    imageAssessment: { type: String, enum: [...IMAGE_ASSESSMENTS, null] },
    error: String,
  },
  aiPriority: { type: Number, default: 2 }, // queue order: 0 Not allowed, 1 verify, 2 not analysed, 3 Allowed
  productType: { type: String, default: null },
  lastSystemAction: actionSchema,
  lastModeratorDecision: actionSchema,
  sample: { type: Boolean, default: false },
  rating: { type: Number, default: null },
  reviews: { type: Number, default: 0 },
}, { timestamps: true, strict: 'throw' })
listingSchema.index({ sellerId: 1, createdAt: -1 })
listingSchema.index({ status: 1, createdAt: -1 })
listingSchema.index({ isPublished: 1, publishedAt: -1, _id: -1 })
listingSchema.index({ isPublished: 1, category: 1, publishedAt: -1 })
listingSchema.index({ isPublished: 1, price: 1, _id: 1 })
listingSchema.index({ status: 1, aiPriority: 1, updatedAt: -1 })
listingSchema.index({ productType: 1, status: 1, createdAt: -1 })
listingSchema.index({ createdAt: -1 })
listingSchema.index({ sellerId: 1, clientRequestId: 1 }, { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } })

// ---- listing revisions -------------------------------------------------------------
const revisionSchema = new Schema({
  listingId: { type: ObjectId, ref: 'Listing', required: true },
  revision: { type: Number, required: true, min: 1 },
  kind: { type: String, enum: ['created', 'edited', 'resubmitted', 'imported'], required: true },
  snapshot: new Schema(snapshotFields, { _id: false }),
  changedFields: [String],
  sellerNote: { type: String, maxlength: 500, default: '' },
  previousStatus: { type: String, enum: [...LISTING_STATUSES, null], default: null },
  createdBy: { type: ObjectId, ref: 'User' },
  // Null until the check for this version finishes. A single-nested subdocument
  // (not a plain nested object) because Mongoose cannot set a nested object to null.
  outcome: {
    type: new Schema({
      at: Date, status: String, action: String, classification: String, confidence: Number,
      reason: String, riskFlags: [String], imageAssessment: String, note: String,
    }, { _id: false }),
    default: null,
  },
}, { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' })
revisionSchema.index({ listingId: 1, revision: 1 }, { unique: true })

// ---- moderation results ------------------------------------------------------------
const moderationResultSchema = new Schema({
  listingId: { type: ObjectId, ref: 'Listing', required: true },
  revision: { type: Number, required: true },
  verificationId: { type: String, required: true },
  trigger: { type: String, enum: ['created', 'edited', 'resubmitted', 'rerun'], required: true },
  classification: { type: String, enum: CLASSIFICATIONS, required: true },
  confidence: { type: Number, min: 0, max: 1, required: true },
  accuracyAssessment: String,
  reason: { type: String, maxlength: 4000 },
  riskFlags: [String],
  missingInformation: [String],
  textAnalysis: Schema.Types.Mixed,        // listing-text model output (or disabled/error)
  imageRecognition: {                       // image verification stage output
    type: new Schema({
    performed: Boolean,
    assessment: { type: String, enum: [...IMAGE_ASSESSMENTS, null] }, // image-to-description consistency
    detectedObjects: [String],
    expectedProduct: String,
    matchesListing: Boolean,
    prohibitedItemDetected: Boolean,
    prohibitedItems: Schema.Types.Mixed,
    reason: String,
    images: Schema.Types.Mixed,
    models: Schema.Types.Mixed,
    }, { _id: false }),
    default: null,
  },
  productType: String,
  signals: Schema.Types.Mixed,
  engine: Schema.Types.Mixed,
  systemAction: { type: new Schema({ action: String, automated: Boolean, why: String, statusAfter: String }, { _id: false }), default: null },
  analysedAt: Date,
  durationMs: Number,
}, { timestamps: { createdAt: true, updatedAt: false } })
moderationResultSchema.index({ listingId: 1, createdAt: -1 })
moderationResultSchema.index({ verificationId: 1 }, { unique: true })

// ---- moderator feedback ------------------------------------------------------------
const feedbackSchema = new Schema({
  listingId: { type: ObjectId, ref: 'Listing', required: true },
  sellerId: { type: ObjectId, ref: 'User', required: true },
  revision: { type: Number, required: true },
  moderatorId: { type: ObjectId, ref: 'User', default: null }, // null = automated check
  source: { type: String, enum: ['moderator', 'system'], required: true },
  type: { type: String, enum: ['changes_requested', 'rejected', 'auto_rejected'], required: true },
  message: { type: String, required: true, maxlength: 1000 },
  category: { type: String, maxlength: 60, default: null },
  addressed: { type: Boolean, default: false },
  addressedAt: { type: Date, default: null },
  addressedInRevision: { type: Number, default: null },
}, { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' })
feedbackSchema.index({ listingId: 1, createdAt: -1 })
feedbackSchema.index({ sellerId: 1, addressed: 1, createdAt: -1 })

// ---- transactions ------------------------------------------------------------------
const transactionSchema = new Schema({
  listingId: { type: ObjectId, ref: 'Listing', required: true },
  buyerId: { type: ObjectId, ref: 'User', required: true },
  sellerId: { type: ObjectId, ref: 'User', required: true },
  amount: { type: Number, required: true, min: 1, max: 1000000 },
  message: { type: String, maxlength: 240, default: '' },
  status: { type: String, enum: ['agreed', 'completed', 'cancelled'], required: true, default: 'agreed' },
  handoverCode: { type: String, match: /^\d{6}$/ }, // shown only to the seller
  listingSnapshot: { type: new Schema({ title: String, price: Number, image: String, location: String, sellerName: String }, { _id: false }), default: null },
  idempotencyKey: { type: String, maxlength: 80 },
  agreedAt: Date,
  completedAt: Date,
  cancelledAt: Date,
}, { timestamps: true, strict: 'throw' })
transactionSchema.index({ buyerId: 1, createdAt: -1 })
transactionSchema.index({ sellerId: 1, createdAt: -1 })
// At most one active agreement per listing (prevents double-selling).
transactionSchema.index({ listingId: 1 }, { unique: true, partialFilterExpression: { status: 'agreed' } })
transactionSchema.index({ buyerId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } })

// ---- notifications -----------------------------------------------------------------
const notificationSchema = new Schema({
  userId: { type: ObjectId, ref: 'User', required: true },
  type: { type: String, required: true, maxlength: 40 },
  listingId: { type: ObjectId, ref: 'Listing', default: null },
  title: { type: String, required: true, maxlength: 120 },
  message: { type: String, maxlength: 1000, default: '' },
  read: { type: Boolean, default: false },
}, { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' })
notificationSchema.index({ userId: 1, read: 1, createdAt: -1 })
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 })

// ---- audit log ---------------------------------------------------------------------
const auditSchema = new Schema({
  type: { type: String, required: true, maxlength: 40 },
  listingId: { type: ObjectId, ref: 'Listing', default: null },
  actorId: { type: ObjectId, ref: 'User', default: null },
  actorType: { type: String, enum: ['user', 'moderator', 'system'], required: true },
  revision: { type: Number, default: null },
  data: Schema.Types.Mixed,
}, { timestamps: { createdAt: true, updatedAt: false } })
auditSchema.index({ listingId: 1, createdAt: 1 })
auditSchema.index({ createdAt: -1 })
auditSchema.index({ actorId: 1, createdAt: -1 })

// ---- labelled examples (training data) --------------------------------------------
const labelSchema = new Schema({
  listingId: { type: ObjectId, ref: 'Listing', required: true },
  revision: Number,
  listing: Schema.Types.Mixed,
  label: { type: String, enum: CLASSIFICATIONS, required: true },
  adminDecision: { type: String, enum: ['approve', 'request_changes', 'reject'], required: true },
  violationCategory: String,
  reviewerNote: String,
  reviewerId: { type: ObjectId, ref: 'User' },
  imageVerification: Schema.Types.Mixed,
  modelPrediction: Schema.Types.Mixed,
  override: Boolean,
  labelSource: { type: String, default: 'administrator' },
}, { timestamps: { createdAt: true, updatedAt: false } })
labelSchema.index({ createdAt: 1 })
labelSchema.index({ listingId: 1, createdAt: -1 })

// ---- rate limits -------------------------------------------------------------------
const rateLimitSchema = new Schema({
  _id: { type: String },
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { versionKey: false })
rateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const User = reuse('User', userSchema)
export const ImageAsset = reuse('ImageAsset', imageAssetSchema)
export const Listing = reuse('Listing', listingSchema)
export const ListingRevision = reuse('ListingRevision', revisionSchema)
export const ModerationResult = reuse('ModerationResult', moderationResultSchema)
export const ModeratorFeedback = reuse('ModeratorFeedback', feedbackSchema)
export const Transaction = reuse('Transaction', transactionSchema)
export const Notification = reuse('Notification', notificationSchema)
export const AuditLog = reuse('AuditLog', auditSchema)
export const LabelledExample = reuse('LabelledExample', labelSchema)
export const RateLimit = reuse('RateLimit', rateLimitSchema)

export const ALL_MODELS = { User, ImageAsset, Listing, ListingRevision, ModerationResult, ModeratorFeedback, Transaction, Notification, AuditLog, LabelledExample, RateLimit }

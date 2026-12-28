// TEST USE ONLY. Wraps the in-memory repository so that every document it
// stores and every update it applies is first checked by the real Mongoose
// models (casting, strict: 'throw', required fields, enums, lengths, nested
// paths). The in-memory repository on its own accepts anything, so without
// this a schema mismatch only shows up against a real MongoDB.
//
// Used automatically by the test harness when it falls back to the in-memory
// repository and Mongoose is installed.

import mongoose from 'mongoose'
import {
  User, Listing, ListingRevision, ModerationResult, ModeratorFeedback, Transaction,
  Notification, AuditLog, ImageAsset, LabelledExample,
} from '../../db/models.js'

function checkDocument(Model, doc) {
  const d = new Model(doc) // throws for unknown fields (strict: 'throw') and objects set to primitives
  const error = d.validateSync()
  if (error) throw error
}

async function checkUpdate(Model, set) {
  const q = Model.findOneAndUpdate({}, { $set: set }, { runValidators: true })
  const casted = q._castUpdate(q._update) // throws for unknown paths and uncastable values
  if (casted) await q.validate(casted, { runValidators: true }, false)
}

const CREATE = {
  users: User, listings: Listing, revisions: ListingRevision, moderation: ModerationResult, feedback: ModeratorFeedback,
  transactions: Transaction, audit: AuditLog, assets: ImageAsset, labels: LabelledExample,
}

export function schemaChecked(repo) {
  const wrapped = { ...repo }
  for (const [ns, Model] of Object.entries(CREATE)) {
    wrapped[ns] = { ...repo[ns], async create(doc) { checkDocument(Model, doc); return repo[ns].create(doc) } }
  }
  wrapped.users.update = async (id, set) => { await checkUpdate(User, set); return repo.users.update(id, set) }
  wrapped.listings.updateWhere = async (id, cond, set) => { await checkUpdate(Listing, set); return repo.listings.updateWhere(id, cond, set) }
  wrapped.revisions.setOutcome = async (listingId, revision, outcome) => { await checkUpdate(ListingRevision, { outcome }); return repo.revisions.setOutcome(listingId, revision, outcome) }
  wrapped.transactions.updateWhere = async (id, cond, set) => { await checkUpdate(Transaction, set); return repo.transactions.updateWhere(id, cond, set) }
  wrapped.assets.setStatus = async (ids, from, set) => { await checkUpdate(ImageAsset, set); return repo.assets.setStatus(ids, from, set) }
  wrapped.feedback.markAddressed = async (listingId, revision, at) => {
    await checkUpdate(ModeratorFeedback, { addressed: true, addressedAt: new Date(at), addressedInRevision: revision })
    return repo.feedback.markAddressed(listingId, revision, at)
  }
  wrapped.notifications = { ...repo.notifications, async createMany(docs) { for (const d of docs) checkDocument(Notification, d); return repo.notifications.createMany(docs) } }
  wrapped.transaction = fn => repo.transaction(tx => fn(schemaChecked(tx)))
  return wrapped
}

export const mongooseVersion = mongoose.version

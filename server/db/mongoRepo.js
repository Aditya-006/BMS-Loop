// MongoDB repository (Mongoose). The only module that builds database queries.
//
// Services call these methods with already-validated primitive values and get
// back plain objects ({ id, ...fields }, ids as strings, dates as ISO strings).
// Filters are built here from a small fixed vocabulary, never from request
// objects, and every operator object is marked trusted explicitly because the
// connection runs with sanitizeFilter enabled.

import mongoose from 'mongoose'
import {
  User, ImageAsset, Listing, ListingRevision, ModerationResult, ModeratorFeedback,
  Transaction, Notification, AuditLog, LabelledExample, RateLimit,
} from './models.js'
import { connectMongo } from './connection.js'
import { DuplicateError, encodeCursor, decodeCursor, LISTING_SORTS } from './repoShared.js'

export { DuplicateError }

const op = value => mongoose.trusted(value)
const plain = doc => {
  if (!doc) return null
  const out = JSON.parse(JSON.stringify(doc))
  out.id = String(out._id)
  delete out._id
  delete out.__v
  return out
}
const many = docs => docs.map(plain)
const DATE_KEYS = new Set(['publishedAt', 'createdAt', 'updatedAt'])

async function guard(promise) {
  try {
    return await promise
  } catch (error) {
    if (error?.code === 11000) throw new DuplicateError(Object.keys(error.keyPattern || error.keyValue || {}).join(','))
    throw error
  }
}

function listingFilter(f = {}) {
  const q = {}
  if (f.status) q.status = Array.isArray(f.status) ? op({ $in: f.status }) : f.status
  if (f.isPublished !== undefined) q.isPublished = f.isPublished
  if (f.sellerId) q.sellerId = f.sellerId
  if (f.category) q.category = f.category
  if (f.condition) q.condition = f.condition
  if (f.maxPrice) q.price = op({ $lte: f.maxPrice })
  if (f.productType) q.productType = f.productType
  if (f.createdSince) q.createdAt = op({ $gte: new Date(f.createdSince) })
  if (f.minPrice) q.price = op({ ...(q.price || {}), $gte: f.minPrice })
  if (f.search) {
    // Escaped, length-limited substring search (the service validates length).
    const re = new RegExp(f.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    q.$or = [{ title: re }, { description: re }, { category: re }, { sellerName: re }]
  }
  return q
}

// Keyset pagination: "after this (sortValue, _id)" for any sort order.
function afterCursor(sortKeys, cursorValue) {
  const decoded = decodeCursor(cursorValue)
  if (!decoded) return null
  const values = decoded.v.map((v, i) => (DATE_KEYS.has(sortKeys[i][0]) && v ? new Date(v) : v))
  const id = new mongoose.Types.ObjectId(decoded.id)
  const keys = [...sortKeys, ['_id', sortKeys.at(-1)[1]]]
  const vals = [...values, id]
  const or = keys.map((_, i) => {
    const clause = {}
    for (let j = 0; j < i; j += 1) clause[keys[j][0]] = vals[j]
    clause[keys[i][0]] = op({ [keys[i][1] === 1 ? '$gt' : '$lt']: vals[i] })
    return clause
  })
  return { $or: or }
}

async function pageListings(filter, sort, cursorValue, limit, session) {
  const sortKeys = LISTING_SORTS[sort]
  const base = listingFilter(filter)
  const after = cursorValue ? afterCursor(sortKeys, cursorValue) : null
  const query = after ? { $and: [base, after] } : base
  const sortSpec = Object.fromEntries([...sortKeys, ['_id', sortKeys.at(-1)[1]]])
  const docs = await Listing.find(query).sort(sortSpec).limit(limit + 1).session(session || null).lean()
  const items = many(docs.slice(0, limit))
  const last = items.at(-1)
  return { items, nextCursor: docs.length > limit && last ? encodeCursor(sortKeys.map(([k]) => last[k] ?? null), last.id) : null }
}

function listingCondition(id, cond = {}) {
  const q = { _id: id }
  if (cond.revision !== undefined) q.revision = cond.revision
  if (cond.status) q.status = Array.isArray(cond.status) ? op({ $in: cond.status }) : cond.status
  if (cond.leaseId) q['moderation.leaseId'] = cond.leaseId
  if (cond.notAnalysingSince) {
    q.$or = [{ 'moderation.state': op({ $ne: 'analysing' }) }, { 'moderation.startedAt': op({ $lt: new Date(cond.notAnalysingSince) }) }]
  }
  return q
}

export function createMongoRepo({ env = process.env, session = null } = {}) {
  const s = { session }
  const ready = () => connectMongo(env)

  const repo = {
    kind: 'mongodb',

    async ping() {
      await ready()
      await mongoose.connection.db.admin().ping()
      return { ok: true, database: mongoose.connection.name }
    },

    async transaction(fn) {
      if (session) return fn(repo)
      await ready()
      let result
      await mongoose.connection.transaction(async txSession => {
        result = await fn(createMongoRepo({ env, session: txSession }))
      })
      return result
    },

    // Fixed-window counter in MongoDB, so limits hold across serverless instances.
    async rateLimit(key, limit, windowSeconds) {
      await ready()
      const windowStart = Math.floor(Date.now() / (windowSeconds * 1000))
      const doc = await RateLimit.findOneAndUpdate(
        { _id: `${key}:${windowStart}` },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((windowStart + 1) * windowSeconds * 1000 + 60000) } },
        { upsert: true, new: true, lean: true },
      )
      return { allowed: doc.count <= limit, count: doc.count }
    },

    users: {
      async findById(id) { await ready(); return plain(await User.findById(id).session(session).lean()) },
      async findByAuthId(authId) { await ready(); return plain(await User.findOne({ authProviderId: authId }).session(session).lean()) },
      async findByEmail(email) { await ready(); return plain(await User.findOne({ email }).session(session).lean()) },
      async findByIds(ids) { await ready(); return ids.length ? many(await User.find({ _id: op({ $in: ids }) }).select({ email: 1, name: 1, role: 1 }).session(session).lean()) : [] },
      async create(doc) { await ready(); const [created] = await guard(User.create([doc], s)); return plain(created.toObject()) },
      async update(id, set) {
        await ready()
        return plain(await guard(User.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true, ...s }).lean()))
      },
      async addSaved(id, listingId) {
        await ready()
        return plain(await User.findOneAndUpdate({ _id: id, 'savedListingIds.199': op({ $exists: false }) }, { $addToSet: { savedListingIds: listingId } }, { new: true, ...s }).lean())
      },
      async removeSaved(id, listingId) {
        await ready()
        return plain(await User.findByIdAndUpdate(id, { $pull: { savedListingIds: listingId } }, { new: true, ...s }).lean())
      },
      async page({ cursor: c, limit = 50 } = {}) {
        await ready()
        const decoded = decodeCursor(c)
        const q = decoded ? { _id: op({ $lt: new mongoose.Types.ObjectId(decoded.id) }) } : {}
        const docs = await User.find(q).sort({ _id: -1 }).limit(limit + 1).lean()
        const items = many(docs.slice(0, limit))
        return { items, nextCursor: docs.length > limit ? encodeCursor([], items.at(-1).id) : null }
      },
    },

    listings: {
      async create(doc) { await ready(); const [created] = await guard(Listing.create([doc], s)); return plain(created.toObject()) },
      async findById(id) { await ready(); return plain(await Listing.findById(id).session(session).lean()) },
      async findByIds(ids) { await ready(); return many(await Listing.find({ _id: op({ $in: ids }) }).session(session).lean()) },
      async findByClientRequestId(sellerId, key) { await ready(); return plain(await Listing.findOne({ sellerId, clientRequestId: key }).session(session).lean()) },
      // Atomic conditional update: returns the updated listing, or null if the
      // conditions no longer hold (another request got there first).
      async updateWhere(id, cond, set) {
        await ready()
        return plain(await guard(Listing.findOneAndUpdate(listingCondition(id, cond), { $set: set }, { new: true, runValidators: true, ...s }).lean()))
      },
      async page({ filter, sort, cursor: c, limit }) { await ready(); return pageListings(filter, sort, c, limit, session) },
      async count(filter) { await ready(); return Listing.countDocuments(listingFilter(filter)).session(session) },
      async countByStatus() {
        await ready()
        const rows = await Listing.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]).session(session)
        return Object.fromEntries(rows.map(r => [r._id, r.n]))
      },
      // Recent listings (small projection) for price and duplicate checks.
      async anomalyHistory({ since, limit = 1000 }) {
        await ready()
        return many(await Listing.find({ createdAt: op({ $gte: new Date(since) }) }).select({ title: 1, price: 1, productType: 1, status: 1, createdAt: 1 }).sort({ createdAt: -1 }).limit(limit).lean())
      },
    },

    revisions: {
      async create(doc) { await ready(); const [created] = await guard(ListingRevision.create([doc], s)); return plain(created.toObject()) },
      async listByListing(listingId) { await ready(); return many(await ListingRevision.find({ listingId }).sort({ revision: 1 }).session(session).lean()) },
      async listByListings(listingIds) { await ready(); return many(await ListingRevision.find({ listingId: op({ $in: listingIds }) }).sort({ listingId: 1, revision: 1 }).session(session).lean()) },
      async get(listingId, revision) { await ready(); return plain(await ListingRevision.findOne({ listingId, revision }).session(session).lean()) },
      async setOutcome(listingId, revision, outcome) {
        await ready()
        return plain(await ListingRevision.findOneAndUpdate({ listingId, revision }, { $set: { outcome } }, { new: true, ...s }).lean())
      },
    },

    moderation: {
      async create(doc) { await ready(); const [created] = await guard(ModerationResult.create([doc], s)); return plain(created.toObject()) },
      async findById(id) { await ready(); return plain(await ModerationResult.findById(id).session(session).lean()) },
      async listByListing(listingId, limit = 20) { await ready(); return many(await ModerationResult.find({ listingId }).sort({ createdAt: -1 }).limit(limit).session(session).lean()) },
      async findByIds(ids) { await ready(); return many(await ModerationResult.find({ _id: op({ $in: ids }) }).session(session).lean()) },
    },

    feedback: {
      async create(doc) { await ready(); const [created] = await guard(ModeratorFeedback.create([doc], s)); return plain(created.toObject()) },
      async listByListing(listingId) { await ready(); return many(await ModeratorFeedback.find({ listingId }).sort({ createdAt: 1 }).session(session).lean()) },
      async listByListings(listingIds) { await ready(); return many(await ModeratorFeedback.find({ listingId: op({ $in: listingIds }) }).sort({ createdAt: 1 }).session(session).lean()) },
      async markAddressed(listingId, revision, at) {
        await ready()
        const r = await ModeratorFeedback.updateMany({ listingId, addressed: false }, { $set: { addressed: true, addressedAt: new Date(at), addressedInRevision: revision } }, s)
        return r.modifiedCount
      },
    },

    notifications: {
      async createMany(docs) { await ready(); if (docs.length) await Notification.insertMany(docs, s) },
      async page(userId, { cursor: c, limit = 20 } = {}) {
        await ready()
        const decoded = decodeCursor(c)
        const q = { userId, ...(decoded ? { _id: op({ $lt: new mongoose.Types.ObjectId(decoded.id) }) } : {}) }
        const docs = await Notification.find(q).sort({ _id: -1 }).limit(limit + 1).lean()
        const items = many(docs.slice(0, limit))
        return { items, nextCursor: docs.length > limit ? encodeCursor([], items.at(-1).id) : null }
      },
      async unreadCount(userId) { await ready(); return Notification.countDocuments({ userId, read: false }) },
      async markRead(userId, ids) {
        await ready()
        const q = { userId, read: false, ...(ids ? { _id: op({ $in: ids }) } : {}) }
        return (await Notification.updateMany(q, { $set: { read: true } })).modifiedCount
      },
    },

    transactions: {
      async create(doc) { await ready(); const [created] = await guard(Transaction.create([doc], s)); return plain(created.toObject()) },
      async findById(id) { await ready(); return plain(await Transaction.findById(id).session(session).lean()) },
      async findByIdempotencyKey(buyerId, key) { await ready(); return plain(await Transaction.findOne({ buyerId, idempotencyKey: key }).session(session).lean()) },
      async updateWhere(id, cond, set) {
        await ready()
        const q = { _id: id, ...(cond.status ? { status: cond.status } : {}), ...(cond.buyerId ? { buyerId: cond.buyerId } : {}) }
        return plain(await Transaction.findOneAndUpdate(q, { $set: set }, { new: true, runValidators: true, ...s }).lean())
      },
      async listForUser(userId, limit = 50) {
        await ready()
        return many(await Transaction.find({ $or: [{ buyerId: userId }, { sellerId: userId }] }).sort({ createdAt: -1 }).limit(limit).lean())
      },
    },

    audit: {
      async create(doc) { await ready(); await AuditLog.create([doc], s) },
      async listByListing(listingId, limit = 200) { await ready(); return many(await AuditLog.find({ listingId }).sort({ createdAt: 1, _id: 1 }).limit(limit).lean()) },
    },

    assets: {
      async create(doc) { await ready(); const [created] = await guard(ImageAsset.create([doc], s)); return plain(created.toObject()) },
      async findById(id) { await ready(); return plain(await ImageAsset.findById(id).session(session).lean()) },
      async findByIds(ids) { await ready(); return many(await ImageAsset.find({ _id: op({ $in: ids }) }).session(session).lean()) },
      async findByPublicId(publicId) { await ready(); return plain(await ImageAsset.findOne({ publicId }).session(session).lean()) },
      async setStatus(ids, fromStatuses, set) {
        await ready()
        if (!ids.length) return 0
        return (await ImageAsset.updateMany({ _id: op({ $in: ids }), status: op({ $in: fromStatuses }) }, { $set: set }, s)).modifiedCount
      },
      async findForCleanup({ pendingBefore, detachedBefore, limit = 100 }) {
        await ready()
        return many(await ImageAsset.find({ $or: [
          { status: 'pending', createdAt: op({ $lt: new Date(pendingBefore) }) },
          { status: 'detached', detachedAt: op({ $lt: new Date(detachedBefore) }) },
        ] }).limit(limit).lean())
      },
    },

    labels: {
      async create(doc) { await ready(); await LabelledExample.create([doc], s) },
      async count() { await ready(); return LabelledExample.estimatedDocumentCount() },
      async all() { await ready(); return many(await LabelledExample.find({}).sort({ createdAt: 1 }).lean()) },
    },
  }
  return repo
}

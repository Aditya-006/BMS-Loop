// In-memory implementation of the repository interface in server/db/mongoRepo.js.
//
// TEST USE ONLY. It lets the service and API tests run where no MongoDB server
// is available. It mirrors the real repository's contract: unique keys,
// conditional (atomic) updates, keyset pagination and all-or-nothing
// transactions. server/tests/repo.contract.test.js runs the same assertions
// against both implementations, so differences show up as failing tests.

import { DuplicateError, encodeCursor, decodeCursor, LISTING_SORTS } from '../../db/repoShared.js'

let counter = 0
const newId = () => (Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + (counter++).toString(16).padStart(16, '0')).slice(0, 24)
const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const now = () => new Date().toISOString()

function setPath(obj, path, value) {
  const parts = path.split('.')
  let target = obj
  for (const part of parts.slice(0, -1)) {
    if (target[part] === null || typeof target[part] !== 'object') target[part] = {}
    target = target[part]
  }
  target[parts.at(-1)] = value
}
const toIso = v => (v instanceof Date ? v.toISOString() : v)
const normalize = doc => JSON.parse(JSON.stringify(doc, (k, v) => (v instanceof Date ? v.toISOString() : v)))

function compare(a, b) {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  return a < b ? -1 : 1
}

export function createMemoryRepo({ failWith = null } = {}) {
  let db = { users: [], assets: [], listings: [], revisions: [], moderation: [], feedback: [], transactions: [], notifications: [], audit: [], labels: [], rate: new Map() }
  const state = { failWith } // set to an Error to simulate a database outage
  const check = () => { if (state.failWith) throw state.failWith }

  const unique = {
    users: [d => d.email, d => d.authProviderId || null],
    assets: [d => d.publicId],
    listings: [d => (d.clientRequestId ? `${d.sellerId}:${d.clientRequestId}` : null)],
    revisions: [d => `${d.listingId}:${d.revision}`],
    moderation: [d => d.verificationId],
    transactions: [d => (d.status === 'agreed' ? d.listingId : null), d => (d.idempotencyKey ? `${d.buyerId}:${d.idempotencyKey}` : null)],
  }
  function enforceUnique(name, candidate) {
    for (const keyOf of unique[name] || []) {
      const key = keyOf(candidate)
      if (key === null || key === undefined) continue
      if (db[name].some(d => d.id !== candidate.id && keyOf(d) === key)) throw new DuplicateError(name)
    }
  }
  const timestamps = new Set(['users', 'assets', 'listings', 'transactions'])
  function insert(name, doc) {
    check()
    const at = now()
    const row = normalize({ ...doc, id: newId(), createdAt: at, ...(timestamps.has(name) ? { updatedAt: at } : {}) })
    enforceUnique(name, row)
    db[name].push(row)
    return clone(row)
  }
  function update(name, row, set) {
    const next = clone(row)
    for (const [path, value] of Object.entries(set)) setPath(next, path, toIso(value))
    if (timestamps.has(name)) next.updatedAt = now()
    const normalized = normalize(next)
    enforceUnique(name, normalized)
    Object.assign(row, normalized)
    return clone(row)
  }
  const find = (name, fn) => clone(db[name].find(fn) || null)
  const filterRows = (name, fn) => clone(db[name].filter(fn))

  function listingMatches(l, f = {}) {
    if (f.status && !(Array.isArray(f.status) ? f.status.includes(l.status) : l.status === f.status)) return false
    if (f.isPublished !== undefined && l.isPublished !== f.isPublished) return false
    if (f.sellerId && l.sellerId !== f.sellerId) return false
    if (f.category && l.category !== f.category) return false
    if (f.condition && l.condition !== f.condition) return false
    if (f.maxPrice && !(l.price <= f.maxPrice)) return false
    if (f.productType && l.productType !== f.productType) return false
    if (f.search) {
      const needle = f.search.toLowerCase()
      if (![l.title, l.description, l.category, l.sellerName].some(v => String(v || '').toLowerCase().includes(needle))) return false
    }
    return true
  }
  function pageRows(rows, sortKeys, cursorValue, limit) {
    const keys = [...sortKeys, ['id', sortKeys.at(-1)[1]]]
    const cmp = (a, b) => { for (const [k, dir] of keys) { const c = compare(a[k], b[k]); if (c) return c * dir } return 0 }
    const sorted = [...rows].sort(cmp)
    const decoded = decodeCursor(cursorValue)
    let start = 0
    if (decoded) {
      const marker = Object.fromEntries([...sortKeys.map(([k], i) => [k, decoded.v[i]]), ['id', decoded.id]])
      start = sorted.findIndex(r => cmp(r, marker) > 0)
      if (start < 0) start = sorted.length
    }
    const items = sorted.slice(start, start + limit)
    const last = items.at(-1)
    return { items: clone(items), nextCursor: start + limit < sorted.length && last ? encodeCursor(sortKeys.map(([k]) => last[k] ?? null), last.id) : null }
  }
  function listingCond(l, cond = {}) {
    if (cond.revision !== undefined && l.revision !== cond.revision) return false
    if (cond.status && !(Array.isArray(cond.status) ? cond.status.includes(l.status) : l.status === cond.status)) return false
    if (cond.leaseId && l.moderation?.leaseId !== cond.leaseId) return false
    if (cond.notAnalysingSince && l.moderation?.state === 'analysing' && !(l.moderation.startedAt < cond.notAnalysingSince)) return false
    return true
  }

  const repo = {
    kind: 'memory',
    state,
    async ping() { check(); return { ok: true, database: 'memory' } },
    async transaction(fn) {
      check()
      const snapshot = clone({ ...db, rate: [...db.rate] })
      try {
        return await fn(repo)
      } catch (error) {
        db = { ...snapshot, rate: new Map(snapshot.rate) }
        throw error
      }
    },
    async rateLimit(key, limit, windowSeconds) {
      check()
      const k = `${key}:${Math.floor(Date.now() / (windowSeconds * 1000))}`
      db.rate.set(k, (db.rate.get(k) || 0) + 1)
      return { allowed: db.rate.get(k) <= limit, count: db.rate.get(k) }
    },
    users: {
      async findById(id) { check(); return find('users', u => u.id === id) },
      async findByAuthId(authId) { check(); return find('users', u => u.authProviderId === authId) },
      async findByEmail(email) { check(); return find('users', u => u.email === email) },
      async findByIds(ids) { check(); return filterRows('users', u => ids.includes(u.id)).map(u => ({ id: u.id, email: u.email, name: u.name, role: u.role })) },
      async create(doc) { return insert('users', { savedListingIds: [], ...doc }) },
      async update(id, set) { check(); const row = db.users.find(u => u.id === id); return row ? update('users', row, set) : null },
      async addSaved(id, listingId) {
        check()
        const row = db.users.find(u => u.id === id)
        if (!row || row.savedListingIds.length >= 200) return null
        return update('users', row, { savedListingIds: [...new Set([...row.savedListingIds, listingId])] })
      },
      async removeSaved(id, listingId) { check(); const row = db.users.find(u => u.id === id); return row ? update('users', row, { savedListingIds: row.savedListingIds.filter(x => x !== listingId) }) : null },
      async page({ cursor: c, limit = 50 } = {}) { check(); return pageRows(db.users, [['createdAt', -1]], c, limit) },
    },
    listings: {
      async create(doc) { return insert('listings', doc) },
      async findById(id) { check(); return find('listings', l => l.id === id) },
      async findByIds(ids) { check(); return filterRows('listings', l => ids.includes(l.id)) },
      async findByClientRequestId(sellerId, key) { check(); return find('listings', l => l.sellerId === sellerId && l.clientRequestId === key) },
      async updateWhere(id, cond, set) { check(); const row = db.listings.find(l => l.id === id && listingCond(l, cond)); return row ? update('listings', row, set) : null },
      async page({ filter, sort, cursor: c, limit }) { check(); return pageRows(db.listings.filter(l => listingMatches(l, filter)), LISTING_SORTS[sort], c, limit) },
      async count(filter) { check(); return db.listings.filter(l => listingMatches(l, filter)).length },
      async countByStatus() { check(); const out = {}; for (const l of db.listings) out[l.status] = (out[l.status] || 0) + 1; return out },
      async anomalyHistory({ since, limit = 1000 }) {
        check()
        return filterRows('listings', l => l.createdAt >= since).reverse().slice(0, limit)
      },
    },
    revisions: {
      async create(doc) { return insert('revisions', doc) },
      async listByListing(listingId) { check(); return filterRows('revisions', r => r.listingId === listingId).sort((a, b) => a.revision - b.revision) },
      async listByListings(ids) { check(); return filterRows('revisions', r => ids.includes(r.listingId)).sort((a, b) => a.revision - b.revision) },
      async get(listingId, revision) { check(); return find('revisions', r => r.listingId === listingId && r.revision === revision) },
      async setOutcome(listingId, revision, outcome) { check(); const row = db.revisions.find(r => r.listingId === listingId && r.revision === revision); return row ? update('revisions', row, { outcome }) : null },
    },
    moderation: {
      async create(doc) { return insert('moderation', doc) },
      async findById(id) { check(); return find('moderation', m => m.id === id) },
      async findByIds(ids) { check(); return filterRows('moderation', m => ids.includes(m.id)) },
      async listByListing(listingId, limit = 20) { check(); return filterRows('moderation', m => m.listingId === listingId).reverse().slice(0, limit) },
    },
    feedback: {
      async create(doc) { return insert('feedback', doc) },
      async listByListing(listingId) { check(); return filterRows('feedback', f => f.listingId === listingId) },
      async listByListings(ids) { check(); return filterRows('feedback', f => ids.includes(f.listingId)) },
      async markAddressed(listingId, revision, at) {
        check()
        const rows = db.feedback.filter(f => f.listingId === listingId && !f.addressed)
        for (const row of rows) update('feedback', row, { addressed: true, addressedAt: at, addressedInRevision: revision })
        return rows.length
      },
    },
    notifications: {
      async createMany(docs) { for (const d of docs) insert('notifications', d) },
      async page(userId, { cursor: c, limit = 20 } = {}) { check(); return pageRows(db.notifications.filter(n => n.userId === userId), [['createdAt', -1]], c, limit) },
      async unreadCount(userId) { check(); return db.notifications.filter(n => n.userId === userId && !n.read).length },
      async markRead(userId, ids) {
        check()
        const rows = db.notifications.filter(n => n.userId === userId && !n.read && (!ids || ids.includes(n.id)))
        for (const row of rows) row.read = true
        return rows.length
      },
    },
    transactions: {
      async create(doc) { return insert('transactions', doc) },
      async findById(id) { check(); return find('transactions', t => t.id === id) },
      async findByIdempotencyKey(buyerId, key) { check(); return find('transactions', t => t.buyerId === buyerId && t.idempotencyKey === key) },
      async updateWhere(id, cond, set) {
        check()
        const row = db.transactions.find(t => t.id === id && (!cond.status || t.status === cond.status) && (!cond.buyerId || t.buyerId === cond.buyerId))
        return row ? update('transactions', row, set) : null
      },
      async listForUser(userId, limit = 50) { check(); return filterRows('transactions', t => t.buyerId === userId || t.sellerId === userId).reverse().slice(0, limit) },
    },
    audit: {
      async create(doc) { insert('audit', doc) },
      async listByListing(listingId, limit = 200) { check(); return filterRows('audit', a => a.listingId === listingId).slice(0, limit) },
    },
    assets: {
      async create(doc) { return insert('assets', doc) },
      async findById(id) { check(); return find('assets', a => a.id === id) },
      async findByIds(ids) { check(); return filterRows('assets', a => ids.includes(a.id)) },
      async findByPublicId(publicId) { check(); return find('assets', a => a.publicId === publicId) },
      async setStatus(ids, fromStatuses, set) {
        check()
        const rows = db.assets.filter(a => ids.includes(a.id) && fromStatuses.includes(a.status))
        for (const row of rows) update('assets', row, set)
        return rows.length
      },
      async findForCleanup({ pendingBefore, detachedBefore, limit = 100 }) {
        check()
        return filterRows('assets', a => (a.status === 'pending' && a.createdAt < pendingBefore) || (a.status === 'detached' && a.detachedAt < detachedBefore)).slice(0, limit)
      },
    },
    labels: {
      async create(doc) { insert('labels', doc) },
      async count() { check(); return db.labels.length },
      async all() { check(); return clone(db.labels) },
    },
    // test helper: backdate rows
    _raw: () => db,
  }
  return repo
}

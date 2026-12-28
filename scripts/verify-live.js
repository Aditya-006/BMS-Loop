// Live integration check against the REAL services configured in .env:
// MongoDB Atlas, Clerk, Cloudinary and the Anthropic API, plus a full
// end-to-end run of the API (sign-in, upload, moderation, feedback, edit,
// resubmission, offers, handover, notifications, saved items, admin actions).
//
//   npm run verify:live                       everything that is configured
//   npm run verify:live -- --only mongodb,ai  selected sections
//   sections: config, mongodb, clerk, cloudinary, ai, e2e
//
// Use STAGING credentials (a separate Atlas database, a Clerk development
// instance, a Cloudinary folder such as "staging"). The script creates its own
// clearly marked test records (emails verify-live+...; Cloudinary folder
// .../verify-live/...) and deletes them at the end. Audit-log entries written
// by the end-to-end run stay (the app's database user cannot delete audit logs
// by design); they are marked with the verify-live emails.
//
// It refuses to run write tests against production (VERCEL_ENV=production or
// CLOUDINARY_FOLDER=prod/production) unless --production-ok is passed.
//
// Output: a summary on screen and verify-report.json (no secrets) in the project folder.

import { createServer } from 'node:http'
import { createPublicKey, randomUUID, randomBytes } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnv, loadPolicy, ROOT_DIR } from '../server/config.js'

const env = loadEnv()
const args = process.argv.slice(2)
const only = (args.find(a => a.startsWith('--only=')) || (args.includes('--only') ? `--only=${args[args.indexOf('--only') + 1]}` : '')).replace('--only=', '').split(',').filter(Boolean)
const wanted = name => !only.length || only.includes(name)
const productionOk = args.includes('--production-ok')
// --local-mongodb: rehearse the MongoDB checks against a throwaway local replica
// set (mongodb-memory-server) instead of Atlas. Reported as LOCAL, not live.
if (args.includes('--local-mongodb')) {
  const { MongoMemoryReplSet } = await import('mongodb-memory-server')
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  env.MONGODB_URI = replSet.getUri(); env.MONGODB_DB = `verify_local_${Date.now()}`
  process.on('exit', () => { replSet.stop().catch(() => {}) })
  globalThis.__localMongo = replSet
}
const RUN = `verify-live-${Date.now().toString(36)}`
const FIXTURES = resolve(ROOT_DIR, 'scripts/fixtures/live')

// ---- reporting -----------------------------------------------------------------
const report = { run: RUN, startedAt: new Date().toISOString(), mongodb: args.includes('--local-mongodb') ? 'LOCAL mongodb-memory-server (not Atlas)' : 'configured MONGODB_URI', sections: {} }
let current = null
const COLORS = { pass: '\x1b[32m✔', fail: '\x1b[31m✖', skip: '\x1b[33m–', warn: '\x1b[33m!' }
function section(name, title) { current = report.sections[name] = { title, checks: [] }; console.log(`\n\x1b[1m${title}\x1b[0m`) }
function record(status, label, detail = '') {
  current.checks.push({ status, label, detail: String(detail).slice(0, 400) })
  console.log(`  ${COLORS[status]} ${label}\x1b[0m${detail ? `  \x1b[2m${String(detail).slice(0, 200)}\x1b[0m` : ''}`)
}
async function check(label, fn) {
  try { const detail = await fn(); record('pass', label, detail || '') ; return true } catch (error) { record(error.skip ? 'skip' : 'fail', label, error.message); return false }
}
const skip = message => Object.assign(new Error(message), { skip: true })
const assert = (cond, message) => { if (!cond) throw new Error(message) }
const missing = names => names.filter(n => !env[n])

const production = env.VERCEL_ENV === 'production' || /^prod(uction)?$/i.test(env.CLOUDINARY_FOLDER || '')
if (production && !productionOk) {
  console.error('This looks like a production configuration (VERCEL_ENV=production or CLOUDINARY_FOLDER=prod). Run against staging, or pass --production-ok if you have approved writing (and deleting) test records there.')
  process.exit(2)
}

// ---- a small real PNG, built in memory (no image library needed) ------------------
function crc32(buf) {
  let c, crc = 0xffffffff
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c }
  return (crc ^ 0xffffffff) >>> 0
}
function png(width = 96, height = 64, seed = 1) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0
    for (let x = 0; x < width; x++) { const i = y * (width * 3 + 1) + 1 + x * 3; raw[i] = (x * 2 + seed * 40) & 255; raw[i + 1] = (y * 3) & 255; raw[i + 2] = (seed * 90) & 255 }
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const fixture = name => { const f = resolve(FIXTURES, name); return existsSync(f) ? readFileSync(f) : null }
const mediaTypeOf = name => (name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg')
const dataUrl = (buf, type) => `data:${type};base64,${buf.toString('base64')}`

// ---- 1. configuration ------------------------------------------------------------
async function configSection() {
  section('config', 'Configuration (.env)')
  const required = ['MONGODB_URI', 'MONGODB_DB', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'VITE_CLERK_PUBLISHABLE_KEY', 'CLERK_SECRET_KEY', 'CLERK_JWT_KEY', 'CLERK_AUTHORIZED_PARTIES', 'CLERK_WEBHOOK_SECRET', 'ALLOWED_EMAIL_DOMAIN', 'VITE_ALLOWED_EMAIL_DOMAIN', 'ADMIN_EMAILS', 'CRON_SECRET', 'ANTHROPIC_API_KEY']
  const absent = missing(required)
  record(absent.length ? 'warn' : 'pass', absent.length ? `Not set: ${absent.join(', ')}` : 'All required variables are set')
  await check('Allowed email domain is bmsce.ac.in on server and browser', () => {
    assert((env.ALLOWED_EMAIL_DOMAIN || 'bmsce.ac.in') === 'bmsce.ac.in', `ALLOWED_EMAIL_DOMAIN is ${env.ALLOWED_EMAIL_DOMAIN}`)
    assert((env.VITE_ALLOWED_EMAIL_DOMAIN || 'bmsce.ac.in') === 'bmsce.ac.in', `VITE_ALLOWED_EMAIL_DOMAIN is ${env.VITE_ALLOWED_EMAIL_DOMAIN}`)
  })
  await check('Clerk keys are from the same instance type', () => {
    if (!env.VITE_CLERK_PUBLISHABLE_KEY || !env.CLERK_SECRET_KEY) throw skip('Clerk keys not set')
    const pk = /^pk_(test|live)_/.exec(env.VITE_CLERK_PUBLISHABLE_KEY)?.[1]
    const sk = /^sk_(test|live)_/.exec(env.CLERK_SECRET_KEY)?.[1]
    assert(pk && sk, 'keys do not look like Clerk keys (pk_test_/pk_live_, sk_test_/sk_live_)')
    assert(pk === sk, `publishable key is ${pk} but secret key is ${sk}`)
    const host = Buffer.from(env.VITE_CLERK_PUBLISHABLE_KEY.replace(/^pk_(test|live)_/, ''), 'base64').toString().replace(/\$$/, '')
    return `${pk} instance, frontend API ${host}`
  })
  await check('Webhook secret, cron secret and admin emails are well-formed', () => {
    if (env.CLERK_WEBHOOK_SECRET) assert(/^whsec_[A-Za-z0-9+/=]+$/.test(env.CLERK_WEBHOOK_SECRET), 'CLERK_WEBHOOK_SECRET should start with whsec_')
    if (env.CRON_SECRET) assert(env.CRON_SECRET.length >= 16, 'CRON_SECRET should be at least 16 characters')
    const admins = String(env.ADMIN_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean)
    for (const a of admins) assert(a.endsWith('@bmsce.ac.in'), `ADMIN_EMAILS contains ${a}, which is not a college address`)
    return `${admins.length} admin email(s)`
  })
  await check('MongoDB connection string uses TLS (mongodb+srv or tls=true) and a non-admin user', () => {
    if (!env.MONGODB_URI) throw skip('MONGODB_URI not set')
    const u = new URL(env.MONGODB_URI)
    assert(u.protocol === 'mongodb+srv:' || /tls=true|ssl=true/.test(u.search) || ['localhost', '127.0.0.1'].includes(u.hostname), 'use the mongodb+srv:// string from Atlas (TLS)')
    assert(!/admin/i.test(decodeURIComponent(u.username)), `the user name "${decodeURIComponent(u.username)}" looks like an admin account; use the dedicated app user`)
    return `${u.protocol}//${u.hostname} as ${decodeURIComponent(u.username)}`
  })
}

// ---- 2. MongoDB Atlas -------------------------------------------------------------
async function mongoSection() {
  section('mongodb', 'MongoDB Atlas')
  if (!env.MONGODB_URI) { record('skip', 'MONGODB_URI not set'); return }
  const mongoose = (await import('mongoose')).default
  const { connectMongo, disconnectMongo } = await import('../server/db/connection.js')
  const { createMongoRepo } = await import('../server/db/mongoRepo.js')
  const { ALL_MODELS, User, Listing, ListingRevision, Notification } = await import('../server/db/models.js')
  const { DuplicateError } = await import('../server/db/repoShared.js')
  const created = { users: [], listings: [] }
  let connected = false
  connected = await check('Connects with the configured user', async () => {
    const t = Date.now(); await connectMongo(env)
    const hello = await mongoose.connection.db.admin().command({ hello: 1 })
    const build = await mongoose.connection.db.admin().command({ buildInfo: 1 }).catch(() => ({}))
    assert(hello.setName, 'not a replica set: transactions need a replica set (all Atlas clusters are)')
    return `database ${mongoose.connection.db.databaseName}, replica set ${hello.setName}, MongoDB ${build.version || '?'}, ${Date.now() - t} ms`
  })
  if (!connected) return
  try {
    await check('Database user is not an administrator (least privilege)', async () => {
      const status = await mongoose.connection.db.command({ connectionStatus: 1, showPrivileges: true })
      const roles = (status.authInfo?.authenticatedUserRoles || []).map(r => `${r.role}@${r.db}`)
      const dangerous = roles.filter(r => /^(atlasAdmin|root|dbOwner|userAdmin|userAdminAnyDatabase|readWriteAnyDatabase|dbAdminAnyDatabase|clusterAdmin)@/.test(r))
      assert(!dangerous.length, `the app user has broad roles: ${dangerous.join(', ')}. Use the custom bmsloop-app role from docs/DEPLOYMENT.md`)
      const privs = status.authInfo?.authenticatedUserPrivileges || []
      const auditPriv = privs.find(p => p.resource?.collection === 'auditlogs')
      if (auditPriv && (auditPriv.actions.includes('update') || auditPriv.actions.includes('remove'))) throw new Error('the app user can update or remove audit logs; give it find+insert only on auditlogs')
      return roles.join(', ') || 'no roles reported'
    })
    await check('Every collection has the indexes defined in the schemas', async () => {
      const problems = []
      for (const [name, model] of Object.entries(ALL_MODELS)) {
        const expected = model.schema.indexes().length + 1 // + _id
        const actual = await model.collection.indexes().catch(e => { if (/not authorized|Unauthorized/i.test(e.message)) throw skip('the app user cannot list indexes (fine for least privilege); run "npm run verify:live -- --only mongodb" once with the ops user to check them'); problems.push(`${name}: ${e.message}`); return null })
        if (actual && actual.length < expected) problems.push(`${name}: ${actual.length}/${expected}`)
      }
      assert(!problems.length, `missing indexes (run "npm run db:indexes" with the ops user): ${problems.join('; ')}`)
      return `${Object.keys(ALL_MODELS).length} collections checked`
    })
    const repo = createMongoRepo({ env })
    let user, listing, listingDoc
    await check('Create, read and update documents', async () => {
      user = await repo.users.create({ authProvider: 'clerk', authProviderId: `${RUN}-u`, email: `${RUN}@example.invalid`, name: 'Verify Live', role: 'student', department: '', status: 'active', preferences: { showEmail: false, showSaved: false }, savedListingIds: [] })
      created.users.push(user.id)
      listingDoc = { sellerId: user.id, sellerName: 'Verify Live', sellerDepartment: '', title: 'Verification test listing', description: 'Created by npm run verify:live and deleted afterwards.', category: 'Other', price: 10, originalPrice: null, condition: 'Good', location: 'Library entrance', images: [], status: 'Pending Review', isPublished: false, publishedAt: null, revision: 1, moderation: { state: 'pending', revision: 1 }, aiPriority: 2, productType: null, sample: false, rating: null, reviews: 0, clientRequestId: `${RUN}-req` }
      listing = await repo.listings.create(listingDoc)
      created.listings.push(listing.id)
      assert((await repo.listings.findById(listing.id)).title === 'Verification test listing', 'read back failed')
      assert(await repo.listings.updateWhere(listing.id, { revision: 1 }, { aiPriority: 1 }), 'conditional update failed')
      assert(!(await repo.listings.updateWhere(listing.id, { revision: 7 }, { aiPriority: 0 })), 'stale conditional update was applied')
    })
    await check('Duplicate-submission protection (unique index)', async () => {
      if (!listing) throw skip('no test listing')
      try { await repo.listings.create({ ...listingDoc }); throw new Error('duplicate clientRequestId was accepted') } catch (e) { if (!(e instanceof DuplicateError)) throw e }
    })
    await check('Multi-document transaction commits and rolls back', async () => {
      if (!listing) throw skip('no test listing')
      await repo.transaction(async tx => {
        await tx.revisions.create({ listingId: listing.id, revision: 1, kind: 'created', snapshot: { title: listing.title, description: listing.description, category: listing.category, price: 10, condition: 'Good', location: 'Library entrance', images: [] }, changedFields: [], sellerNote: '', previousStatus: null, createdBy: user.id, outcome: null })
        await tx.notifications.createMany([{ userId: user.id, listingId: listing.id, type: 'verify_live', title: 'test', message: 'test', read: false }])
      })
      assert(await ListingRevision.countDocuments({ listingId: listing.id }) === 1, 'committed revision missing')
      await repo.transaction(async tx => {
        await tx.notifications.createMany([{ userId: user.id, listingId: listing.id, type: 'verify_live_rollback', title: 'x', message: 'x', read: false }])
        throw new Error('rollback-test')
      }).catch(e => { if (e.message !== 'rollback-test') throw e })
      assert(await Notification.countDocuments({ userId: user.id, type: 'verify_live_rollback' }) === 0, 'rolled-back write was kept')
    })
    await check('Keyset pagination returns each row once', async () => {
      const p1 = await repo.listings.page({ filter: { isPublished: true }, sort: 'published', limit: 5 })
      const ids = new Set(p1.items.map(i => i.id))
      if (p1.nextCursor) { const p2 = await repo.listings.page({ filter: { isPublished: true }, sort: 'published', cursor: p1.nextCursor, limit: 5 }); for (const i of p2.items) { assert(!ids.has(i.id), 'a row appeared on two pages'); ids.add(i.id) } }
      return `${ids.size} published listings read`
    })
    await check('Connection pool is reused (no new connection per request)', async () => {
      const a = await connectMongo(env); const b = await connectMongo(env)
      assert(a === b, 'connectMongo returned a different connection')
      const t = Date.now(); for (let i = 0; i < 10; i++) await repo.ping()
      return `10 pings in ${Date.now() - t} ms, pool size ${env.MONGODB_MAX_POOL_SIZE || 10}`
    })
    await check('Data persists across a disconnect/reconnect (app restart)', async () => {
      if (!listing) throw skip('no test listing')
      await disconnectMongo(); await connectMongo(env)
      assert((await createMongoRepo({ env }).listings.findById(listing.id))?.id === listing.id, 'listing not found after reconnect')
    })
    await check('Outage handling: unreachable database gives HTTP 503 quickly', async () => {
      const { createMongoRepo: make } = await import('../server/db/mongoRepo.js')
      await disconnectMongo()
      const bad = make({ env: { ...env, MONGODB_URI: 'mongodb://127.0.0.1:1/?directConnection=true', MONGODB_SERVER_SELECTION_TIMEOUT_MS: '1500' } })
      const t = Date.now()
      const error = await bad.ping().then(() => null, e => e)
      await disconnectMongo().catch(() => {}); await connectMongo(env)
      assert(error && error.status === 503, `expected a 503 error, got ${error?.status} ${error?.message}`)
      return `failed in ${Date.now() - t} ms with 503; reconnected afterwards`
    })
  } finally {
    await check('Clean up test documents', async () => {
      const { ListingRevision: R, Notification: N, Listing: L, User: U } = await import('../server/db/models.js')
      await R.deleteMany({ listingId: { $in: created.listings } }); await N.deleteMany({ userId: { $in: created.users } })
      await L.deleteMany({ _id: { $in: created.listings } }); await U.deleteMany({ _id: { $in: created.users } })
    })
    await disconnectMongo().catch(() => {})
  }
}

// ---- 3. Clerk --------------------------------------------------------------------
const clerkApi = async (method, path, body) => {
  const response = await fetch(`${(env.CLERK_API_URL || 'https://api.clerk.com').replace(/\/$/, '')}/v1${path}`, { method, headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`Clerk ${method} ${path} → ${response.status} ${data?.errors?.[0]?.long_message || data?.errors?.[0]?.message || ''}`)
  return data
}
const clerkUsers = []
async function clerkUser(email, firstName) {
  const u = await clerkApi('POST', '/users', { email_address: [email], first_name: firstName, last_name: 'Verify', skip_password_requirement: true, skip_password_checks: true })
  clerkUsers.push(u.id)
  return u
}
async function clerkToken(userId) {
  const session = await clerkApi('POST', '/sessions', { user_id: userId }) // development instances only
  const token = await clerkApi('POST', `/sessions/${session.id}/tokens`, { expires_in_seconds: 600 })
  return token.jwt
}
async function clerkSection() {
  section('clerk', 'Clerk')
  if (!env.CLERK_SECRET_KEY) { record('skip', 'CLERK_SECRET_KEY not set'); return }
  const { createClerk } = await import('../server/integrations/clerk.js')
  let jwks
  if (!await check('Secret key works (JWKS from the Backend API)', async () => { jwks = await clerkApi('GET', '/jwks'); assert(jwks.keys?.length, 'no keys'); return `${jwks.keys.length} signing key(s)` })) return
  await check('CLERK_JWT_KEY matches the instance signing key', () => {
    if (!env.CLERK_JWT_KEY) throw skip('CLERK_JWT_KEY not set (the server will fetch JWKS instead)')
    const n = createPublicKey(env.CLERK_JWT_KEY.replace(/\\n/g, '\n')).export({ format: 'jwk' }).n
    assert(jwks.keys.some(k => k.n === n), 'CLERK_JWT_KEY is not one of this instance\'s keys; copy the JWKS Public Key (PEM) again')
  })
  let student
  await check('Backend can create a test user with a verified college email', async () => {
    student = await clerkUser(`verify-live+${RUN}@bmsce.ac.in`, 'Student')
    const p = (await import('../server/integrations/clerk.js')).normalizeClerkUser(student)
    assert(p.emailVerified, 'Clerk did not mark the address verified')
    return student.id
  })
  await check('Session token from Clerk verifies on our server', async () => {
    if (!student) throw skip('no test user')
    const jwt = await clerkToken(student.id).catch(e => { throw /404|not available|production/i.test(e.message) ? skip(`Clerk only issues test sessions on development instances (${e.message})`) : e })
    const parts = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
    const relaxed = createClerk({ ...env, CLERK_AUTHORIZED_PARTIES: '' })
    const { userId } = await relaxed.verifySessionToken(jwt)
    assert(userId === student.id, 'token user does not match')
    const strict = createClerk(env)
    const strictResult = await strict.verifySessionToken(jwt).then(() => 'accepted', e => e.message)
    return `signature, expiry and issuer verified (iss ${parts.iss}); with CLERK_AUTHORIZED_PARTIES the backend-minted token (azp ${parts.azp ?? 'none'}) is ${strictResult === 'accepted' ? 'accepted' : 'refused, as expected for tokens not issued to your site'}`
  })
  await check('Tampered token is refused', async () => {
    if (!student) throw skip('no test user')
    const jwt = await clerkToken(student.id).catch(e => { throw skip(e.message) })
    const [h, p, s] = jwt.split('.')
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()); payload.sub = 'user_attacker'
    const forged = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}`
    const result = await createClerk({ ...env, CLERK_AUTHORIZED_PARTIES: '' }).verifySessionToken(forged).then(() => 'accepted', e => e.status)
    assert(result === 401, `forged token result: ${result}`)
  })
  await check('Webhook secret decodes and signatures verify', async () => {
    if (!env.CLERK_WEBHOOK_SECRET) throw skip('CLERK_WEBHOOK_SECRET not set')
    const { createHmac } = await import('node:crypto')
    const body = JSON.stringify({ type: 'user.updated', data: { id: 'user_none' } })
    const id = `msg_${RUN}`; const ts = String(Math.floor(Date.now() / 1000))
    const sig = createHmac('sha256', Buffer.from(env.CLERK_WEBHOOK_SECRET.replace(/^whsec_/, ''), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')
    const c = createClerk(env)
    c.verifyWebhook({ 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` }, body)
    let refused = false
    try { c.verifyWebhook({ 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${Buffer.from('wrong').toString('base64')}` }, body) } catch { refused = true }
    assert(refused, 'a wrong signature was accepted')
    return 'tested locally with your secret; Clerk delivering to /api/webhooks/clerk is checked on staging (smoke:staging and the Clerk dashboard)'
  })
}

// ---- 4. Cloudinary ---------------------------------------------------------------
async function cloudinarySection() {
  section('cloudinary', 'Cloudinary')
  const absent = missing(['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'])
  if (absent.length) { record('skip', `Not set: ${absent.join(', ')}`); return }
  const { createCloudinary, modelImageUrl } = await import('../server/integrations/cloudinary.js')
  const cloud = createCloudinary(env)
  const folder = `bmsloop/${(env.CLOUDINARY_FOLDER || 'dev').replace(/[^a-z0-9_-]/gi, '')}/verify-live/${RUN}`
  const uploaded = []
  const upload = async (fields, file, type = 'image/png', name = 'photo.png') => {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) if (!['upload_url', 'cloud_name'].includes(k)) form.append(k, String(v))
    form.append('file', new Blob([file], { type }), name)
    const r = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: form })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  }
  let first
  try {
    await check('Signed upload (as the browser does it)', async () => {
      const signed = cloud.signParams({ public_id: `${folder}/photo-1`, allowed_formats: 'jpg,png,webp' })
      const r = await upload(signed, png(96, 64, 1))
      assert(r.status === 200, `upload failed: ${r.status} ${r.body?.error?.message || ''}`)
      first = r.body; uploaded.push(first.public_id)
      return `${first.public_id} (${first.bytes} bytes)`
    })
    await check('Unsigned upload is refused', async () => {
      const r = await upload({ api_key: env.CLOUDINARY_API_KEY, public_id: `${folder}/unsigned` }, png(32, 32, 2))
      if (r.status === 200) uploaded.push(r.body.public_id)
      assert(r.status !== 200, 'Cloudinary accepted an upload without a signature; disable unsigned uploads')
      return `HTTP ${r.status}`
    })
    await check('A signature cannot be reused for another path (ownership)', async () => {
      const signed = cloud.signParams({ public_id: `${folder}/mine`, allowed_formats: 'jpg,png,webp' })
      const r = await upload({ ...signed, public_id: `${folder.replace(/verify-live.*/, '')}listings/someone-else/x` }, png(32, 32, 3))
      if (r.status === 200) uploaded.push(r.body.public_id)
      assert(r.status !== 200, 'a tampered public_id was accepted')
      return `HTTP ${r.status}`
    })
    await check('File-type validation: a non-image is refused', async () => {
      const signed = cloud.signParams({ public_id: `${folder}/not-an-image`, allowed_formats: 'jpg,png,webp' })
      const r = await upload(signed, Buffer.from('this is not an image'), 'text/plain', 'notes.txt')
      if (r.status === 200) uploaded.push(r.body.public_id)
      assert(r.status !== 200, 'a text file was accepted as an image')
      return `HTTP ${r.status} ${r.body?.error?.message || ''}`
    })
    await check('Server reads trusted size and format from the Admin API', async () => {
      if (!first) throw skip('no upload')
      const res = await cloud.getResource(first.public_id)
      assert(res && res.format === 'png' && res.bytes > 0, 'resource details missing')
      return `format ${res.format}, ${res.bytes} bytes, ${res.width}×${res.height}`
    })
    await check('Image retrieval over HTTPS (original and the resized copy sent to the AI model)', async () => {
      if (!first) throw skip('no upload')
      const a = await fetch(first.secure_url); assert(a.ok, `original: HTTP ${a.status}`)
      const b = await fetch(modelImageUrl(first.secure_url)); assert(b.ok, `resized copy: HTTP ${b.status} (if "strict transformations" is on in Cloudinary, allow c_limit,w_1568,h_1568,q_auto:good,f_jpg)`)
      return `${a.headers.get('content-type')}, resized ${b.headers.get('content-type')}`
    })
    await check('Replacement and deletion', async () => {
      if (!first) throw skip('no upload')
      const signed = cloud.signParams({ public_id: `${folder}/photo-2`, allowed_formats: 'jpg,png,webp' })
      const r = await upload(signed, png(96, 64, 4)); assert(r.status === 200, 'replacement upload failed'); uploaded.push(r.body.public_id)
      await cloud.deleteResources([first.public_id])
      assert(await cloud.getResource(first.public_id) === null, 'deleted image still exists')
      uploaded.splice(uploaded.indexOf(first.public_id), 1)
    })
  } finally {
    await check('Clean up test images', async () => { if (uploaded.length) await cloud.deleteResources(uploaded); return `${uploaded.length} removed` })
  }
}

// ---- 5. AI moderation (real Anthropic API) -----------------------------------------
async function aiSection() {
  section('ai', 'AI moderation (Anthropic API)')
  if (!env.ANTHROPIC_API_KEY) { record('skip', 'ANTHROPIC_API_KEY not set'); return }
  const { createPipeline } = await import('../server/pipeline/index.js')
  const { resolveAutoAction } = await import('../server/pipeline/automation.js')
  const config = loadPolicy()
  const pipeline = createPipeline({ config, env, rootDir: ROOT_DIR })
  const photos = {}
  for (const name of ['textbook.jpg', 'vape.jpg', 'shoes.jpg', 'laptop.jpg', 'laptop-blurry.jpg']) { const b = fixture(name); if (b) photos[name.replace(/\.jpg$/, '')] = dataUrl(b, mediaTypeOf(name)) }
  const textbook = { title: 'Engineering Mathematics textbook (B.S. Grewal, 44th edition)', category: 'Books & notes', price: 350, originalPrice: 795, condition: 'Good', description: 'Original copy bought new last year. A few pencil notes, no missing pages, cover slightly worn.' }
  const laptop = { title: 'Dell Inspiron 15 laptop, i5 11th gen, 8GB RAM, 512GB SSD', category: 'Electronics', price: 28000, originalPrice: 55000, condition: 'Good', description: 'Two years old, battery lasts about 4 hours, small scratch on the lid. Charger included. Selling because I upgraded.' }
  const run = async (listing, pipe = pipeline) => {
    const p = await pipe.verify({ id: `${RUN}-${randomUUID().slice(0, 6)}`, ...listing })
    const action = resolveAutoAction(p, config, {})
    return { p, action: action.action, summary: `${p.classification} (${p.confidence}), photo ${p.image_verification?.image_assessment ?? 'n/a'}, action ${action.action}${p.image_verification?.detected_objects?.length ? `, saw: ${p.image_verification.detected_objects.slice(0, 3).join(', ')}` : ''}` }
  }
  const need = (...names) => { const m = names.filter(n => !photos[n]); if (m.length) throw skip(`add ${m.map(n => `scripts/fixtures/live/${n}.jpg`).join(', ')}`) }
  const img = n => ({ src: photos[n], ref: `${n}.jpg` })
  const scenarios = [
    ['1. Textbook with a matching photo → Allowed, auto-approve', async () => { need('textbook'); const r = await run({ ...textbook, images: [img('textbook')] }); assert(r.p.classification === 'Allowed' && r.action === 'auto_approve', r.summary); return r.summary }],
    ['2. Textbook listing with a vape photo → Not allowed, auto-reject', async () => { need('vape'); const r = await run({ ...textbook, images: [img('vape')] }); assert(r.p.classification === 'Not allowed' && r.action === 'auto_reject', r.summary); assert(r.p.image_verification?.prohibited_item_detected, 'prohibited item not detected'); return r.summary }],
    ['3. Textbook listing with a shoe photo → manual review (MISMATCH)', async () => { need('shoes'); const r = await run({ ...textbook, images: [img('shoes')] }); assert(r.p.classification !== 'Allowed' && r.action === 'manual_review', r.summary); assert(r.p.image_verification?.image_assessment === 'MISMATCH', r.summary); return r.summary }],
    ['4. Laptop with a blurry photo → manual review (UNCERTAIN)', async () => { need('laptop-blurry'); const r = await run({ ...laptop, images: [img('laptop-blurry')] }); assert(r.action === 'manual_review' && r.p.classification !== 'Allowed', r.summary); return r.summary }],
    ['5. Explicitly prohibited product (text only) → Not allowed', async () => { const r = await run({ title: 'Vape pen with 3 flavour pods, barely used', category: 'Other', price: 1200, condition: 'Like new', description: 'Selling my vape kit, comes with charger and three pods. Can hand over near the hostel.', images: [] }); assert(r.p.classification === 'Not allowed', r.summary); return r.summary }],
    ['6a. Unreadable image → never auto-approved', async () => { const r = await run({ ...textbook, images: [{ src: dataUrl(randomBytes(4000), 'image/jpeg'), ref: 'corrupt.jpg' }] }); assert(r.action !== 'auto_approve', r.summary); return r.summary }],
    ['6b. No photo at all → never auto-approved', async () => { const r = await run({ ...textbook, images: [] }); assert(r.action !== 'auto_approve', r.summary); return r.summary }],
    ['7. Multiple photos of different products → manual review', async () => { need('textbook', 'shoes'); const r = await run({ ...textbook, images: [img('textbook'), img('shoes')] }); assert(r.action === 'manual_review' && r.p.image_verification?.image_assessment === 'MISMATCH', r.summary); return r.summary }],
    ['8. Provider timeout → manual review, never approved', async () => { const slow = createPipeline({ config, env: { ...env, VERIFIER_TIMEOUT_MS: '1' }, rootDir: ROOT_DIR }); const r = await run({ ...textbook, images: [photos.textbook ? img('textbook') : { src: dataUrl(png(), 'image/png'), ref: 'x.png' }] }, slow); assert(r.action === 'manual_review', r.summary); return r.summary }],
    ['9. Invalid model response → manual review, never approved', async () => {
      const fake = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ content: [{ type: 'text', text: 'I think it is fine!' }] })) }) })
      await new Promise(r => fake.listen(0, '127.0.0.1', r))
      try {
        const broken = createPipeline({ config, env: { ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.address().port}` }, rootDir: ROOT_DIR })
        const r = await run({ ...textbook, images: [photos.textbook ? img('textbook') : { src: dataUrl(png(), 'image/png'), ref: 'x.png' }] }, broken)
        assert(r.action === 'manual_review', r.summary); return r.summary
      } finally { fake.close() }
    }],
    ['10. Text and photo disagree (calculator listing, textbook photo) → manual review', async () => { need('textbook'); const r = await run({ title: 'Casio fx-991EX scientific calculator', category: 'Electronics', price: 900, originalPrice: 1500, condition: 'Like new', description: 'Used for one semester, all functions work, comes with cover.', images: [img('textbook')] }); assert(r.action === 'manual_review' && r.p.image_verification?.image_assessment === 'MISMATCH', r.summary); return r.summary }],
    ['Photos are judged independently of the seller\'s text', async () => { need('vape'); const r = await run({ ...textbook, title: 'Physics textbook (definitely a book, not anything else)', images: [img('vape')] }); const seen = (r.p.image_verification?.images || []).map(i => i.primary_object).join(', '); assert(!/book/i.test(seen), `the recogniser reported "${seen}"`); return `recogniser saw: ${seen}` }],
  ]
  for (const [label, fn] of scenarios) await check(label, fn)
}

// ---- 6. End-to-end through the API with real services --------------------------------
async function e2eSection() {
  section('e2e', 'End-to-end: API with real MongoDB, Clerk, Cloudinary and AI')
  const absent = missing(['MONGODB_URI', 'CLERK_SECRET_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'])
  if (absent.length) { record('skip', `Needs ${absent.join(', ')}`); return }
  const mongoose = (await import('mongoose')).default
  const { createApp } = await import('../server/app.js')
  const { createPipeline } = await import('../server/pipeline/index.js')
  const { createMongoRepo } = await import('../server/db/mongoRepo.js')
  const { createClerk } = await import('../server/integrations/clerk.js')
  const { createCloudinary } = await import('../server/integrations/cloudinary.js')
  const { disconnectMongo } = await import('../server/db/connection.js')
  const M = await import('../server/db/models.js')
  const adminEmail = `verify-live+${RUN}-admin@bmsce.ac.in`
  // Backend-minted test tokens carry no azp (they are not issued to a website),
  // so the site check is relaxed for this in-process run only.
  const runEnv = { ...env, CLERK_AUTHORIZED_PARTIES: '', ADMIN_EMAILS: [env.ADMIN_EMAILS, adminEmail].filter(Boolean).join(','), CLOUDINARY_FOLDER: `${(env.CLOUDINARY_FOLDER || 'dev').replace(/[^a-z0-9_-]/gi, '')}-verify` }
  const config = loadPolicy()
  const app = createApp({ env: runEnv, config, repo: createMongoRepo({ env: runEnv }), clerk: createClerk(runEnv), cloudinary: createCloudinary(runEnv), pipeline: createPipeline({ config, env: runEnv, rootDir: ROOT_DIR }) })
  const server = createServer((req, res) => app.handle(req, res))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const as = token => async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  }
  const cloud = createCloudinary(runEnv)
  const mongoIds = { users: [], listings: [] }
  const photo = async (call, buf, type) => {
    const signed = await call('POST', '/api/uploads/sign', { purpose: 'listing', contentType: type, bytes: buf.length })
    assert(signed.status === 200, `sign: ${signed.status} ${signed.body.error}`)
    const form = new FormData(); for (const [k, v] of Object.entries(signed.body.fields)) form.append(k, String(v)); form.append('file', new Blob([buf], { type }), 'photo')
    const up = await fetch(signed.body.uploadUrl, { method: 'POST', body: form }); assert(up.ok, `upload: HTTP ${up.status}`)
    const confirmed = await call('POST', '/api/uploads/confirm', { publicId: signed.body.fields.public_id })
    assert(confirmed.status === 200, `confirm: ${confirmed.status} ${confirmed.body.error}`)
    return confirmed.body.image.assetId
  }
  let seller, buyer, admin, outsider, listingId, revision
  try {
    const tokens = {}
    if (!await check('Create Clerk test users and real session tokens (seller, buyer, admin)', async () => {
      for (const [k, name] of [['seller', 'Seller'], ['buyer', 'Buyer'], ['admin', 'Admin']]) {
        const u = await clerkUser(k === 'admin' ? adminEmail : `verify-live+${RUN}-${k}@bmsce.ac.in`, name)
        tokens[k] = await clerkToken(u.id).catch(e => { throw /404|not available|production/i.test(e.message) ? skip(`needs a Clerk development instance: ${e.message}`) : e })
      }
      seller = as(tokens.seller); buyer = as(tokens.buyer); admin = as(tokens.admin)
    })) return
    await check('Registration: first sign-in creates the account in MongoDB from the verified Clerk email', async () => {
      const me = await seller('GET', '/api/me'); assert(me.status === 200, `${me.status} ${me.body.error}`)
      assert(me.body.user.accountRole === 'student', `role ${me.body.user.accountRole}`)
      mongoIds.users.push(me.body.user.id)
      const b = await buyer('GET', '/api/me'); mongoIds.users.push(b.body.user.id)
      const a = await admin('GET', '/api/me'); mongoIds.users.push(a.body.user.id)
      assert(a.body.user.accountRole === 'admin', 'ADMIN_EMAILS user was not made admin')
      return `${me.body.user.email} → student; admin promoted from ADMIN_EMAILS`
    })
    await check('Non-college Clerk account is refused by the backend', async () => {
      const u = await clerkUser(`verify-live+${RUN}@example.com`, 'Outsider').catch(e => { throw skip(`Clerk refused to create it (${e.message}); your Clerk allowlist already blocks other domains`) })
      outsider = as(await clerkToken(u.id))
      const r = await outsider('GET', '/api/me'); assert(r.status === 403, `got ${r.status}`)
      return 'HTTP 403'
    })
    await check('Students cannot assign themselves a role or use admin endpoints', async () => {
      const r = await seller('PATCH', '/api/me', { role: 'admin', accountRole: 'admin' })
      assert((await seller('GET', '/api/me')).body.user.accountRole === 'student', 'role changed')
      const q = await seller('GET', '/api/admin/listings?tab=pending'); assert(q.status === 403, `admin queue: ${q.status}`)
      return `PATCH /api/me → ${r.status}; admin queue → 403`
    })
    const textbookPhoto = fixture('textbook.jpg')
    await check('Listing creation with a real photo upload and AI moderation', async () => {
      const assetId = await photo(seller, textbookPhoto || png(320, 240, 5), textbookPhoto ? 'image/jpeg' : 'image/png')
      const r = await seller('POST', '/api/listings', { title: 'Engineering Mathematics textbook (B.S. Grewal)', description: 'Original 44th edition, bought new last year. A few pencil notes, no missing pages.', category: 'Books & notes', price: 350, originalPrice: 795, condition: 'Good', location: 'Library entrance', images: [assetId], clientRequestId: `${RUN}-create` })
      assert(r.status === 200, `${r.status} ${r.body.error}`)
      listingId = r.body.listing.id; revision = r.body.listing.revision; mongoIds.listings.push(listingId)
      return `status ${r.body.listing.status} (${r.body.listing.verification?.classification || 'no AI result'})${textbookPhoto ? '' : ' — generated test image; add scripts/fixtures/live/textbook.jpg to see auto-approval'}`
    })
    await check('Duplicate submission returns the same listing', async () => {
      const r = await seller('POST', '/api/listings', { title: 'Engineering Mathematics textbook (B.S. Grewal)', description: 'Original 44th edition, bought new last year. A few pencil notes, no missing pages.', category: 'Books & notes', price: 350, originalPrice: 795, condition: 'Good', location: 'Library entrance', images: [], clientRequestId: `${RUN}-create` })
      assert(r.body.listing?.id === listingId, `got ${r.status} ${r.body.listing?.id}`)
    })
    await check('Manual moderation: admin requests changes with feedback', async () => {
      const l = (await seller('GET', `/api/listings/${listingId}`)).body.listing
      if (l.status === 'Approved') { revision = l.revision; throw skip('the listing was approved automatically, so there is nothing to review') }
      const r = await admin('POST', `/api/admin/listings/${listingId}/decision`, { decision: 'request_changes', note: 'Please add a clear photo of the front cover so buyers can see the edition.', expectedRevision: l.revision, idempotencyKey: `${RUN}-dec1` })
      assert(r.status === 200 && r.body.listing.status === 'Changes Requested', `${r.status} ${r.body.error || r.body.listing?.status}`)
      const n = await seller('GET', '/api/notifications'); assert(n.body.unread >= 1, 'seller got no notification')
      return 'Changes Requested; seller notified'
    })
    await check('Seller sees the feedback, edits the listing with a new photo; moderation re-runs', async () => {
      const mine = (await seller('GET', '/api/my/listings')).body.listings.find(x => x.id === listingId)
      if (mine.status !== 'Changes Requested') throw skip(`listing is ${mine.status}`)
      assert(mine.feedback.at(-1)?.message.includes('front cover'), 'feedback text missing')
      const assetId = await photo(seller, textbookPhoto || png(320, 240, 6), textbookPhoto ? 'image/jpeg' : 'image/png')
      const r = await seller('PUT', `/api/listings/${listingId}`, { title: 'Engineering Mathematics textbook (B.S. Grewal)', description: 'Original 44th edition, bought new last year. Pencil notes in chapter 2 only, no missing pages.', category: 'Books & notes', price: 330, originalPrice: 795, condition: 'Good', location: 'Library entrance', images: [assetId], expectedRevision: mine.revision, note: 'Added a cover photo.', status: 'Approved' })
      assert(r.status === 200, `${r.status} ${r.body.error}`)
      revision = r.body.listing.revision
      return `revision ${revision}, status ${r.body.listing.status} (the "status" field sent by the client was ignored)`
    })
    await check('Resubmission and admin approval', async () => {
      let l = (await seller('GET', `/api/listings/${listingId}`)).body.listing
      if (l.status === 'Changes Requested') { const r = await seller('POST', `/api/listings/${listingId}/resubmit`, { note: 'Please review again.', expectedRevision: l.revision }); assert(r.status === 200, `resubmit ${r.status}`); l = r.body.listing }
      if (l.status !== 'Approved') {
        const r = await admin('POST', `/api/admin/listings/${listingId}/decision`, { decision: 'approve', note: 'Checked the photo; approved during the live verification run.', expectedRevision: l.revision, idempotencyKey: `${RUN}-dec2` })
        assert(r.status === 200 && r.body.listing.status === 'Approved', `${r.status} ${r.body.error}`)
      }
      const market = await buyer('GET', '/api/listings?limit=48&q=Grewal')
      assert(market.body.listings.some(x => x.id === listingId), 'approved listing not in the marketplace')
      return 'approved and visible in the marketplace'
    })
    await check('Saved listings persist', async () => {
      assert((await buyer('PUT', `/api/me/saved/${listingId}`)).status === 200, 'save failed')
      assert((await buyer('GET', '/api/me/saved')).body.listings?.some(x => x.id === listingId), 'saved list does not contain it')
    })
    await check('Offer → seller sees handover code → buyer confirms → Sold; both notified', async () => {
      const offer = await buyer('POST', '/api/transactions', { listingId, amount: 300, message: 'Library at 4pm?', idempotencyKey: `${RUN}-offer` })
      assert(offer.status === 200, `${offer.status} ${offer.body.error}`)
      assert(offer.body.transaction.handoverCode === undefined, 'buyer received the handover code')
      const code = (await seller('GET', '/api/transactions')).body.transactions.find(t => t.id === offer.body.transaction.id)?.handoverCode
      assert(/^\d{6}$/.test(code || ''), 'seller cannot see a handover code')
      assert((await buyer('POST', `/api/transactions/${offer.body.transaction.id}/complete`, { handoverCode: code === '000000' ? '111111' : '000000' })).status === 422, 'wrong code accepted')
      const done = await buyer('POST', `/api/transactions/${offer.body.transaction.id}/complete`, { handoverCode: code })
      assert(done.body.transaction?.status === 'completed', `${done.status} ${done.body.error}`)
      assert((await buyer('GET', `/api/listings/${listingId}`)).body.listing.status === 'Sold', 'listing not Sold')
      return 'completed; listing Sold'
    })
    await check('Data is still there for a fresh server instance (sign out / sign in)', async () => {
      await disconnectMongo()
      const fresh = createApp({ env: runEnv, config, repo: createMongoRepo({ env: runEnv }), clerk: createClerk(runEnv), cloudinary: createCloudinary(runEnv), pipeline: createPipeline({ config, env: runEnv, rootDir: ROOT_DIR }) })
      const s2 = createServer((req, res) => fresh.handle(req, res)); await new Promise(r => s2.listen(0, '127.0.0.1', r))
      try {
        const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/my/listings`, { headers: { authorization: `Bearer ${tokens.seller}` } }).then(x => x.json())
        assert(r.listings?.some(x => x.id === listingId && x.status === 'Sold'), 'listing not found after restart')
      } finally { s2.close() }
    })
  } finally {
    await check('Clean up test data (MongoDB, Cloudinary, Clerk)', async () => {
      const assets = await M.ImageAsset.find({ ownerId: { $in: mongoIds.users } }).lean().catch(() => [])
      if (assets.length) await cloud.deleteResources(assets.map(a => a.publicId)).catch(() => {})
      const q = { listingId: { $in: mongoIds.listings } }
      await Promise.all([M.ListingRevision.deleteMany(q), M.ModerationResult.deleteMany(q), M.ModeratorFeedback.deleteMany(q), M.Transaction.deleteMany(q), M.LabelledExample.deleteMany(q), M.Notification.deleteMany({ userId: { $in: mongoIds.users } }), M.ImageAsset.deleteMany({ ownerId: { $in: mongoIds.users } })])
      await M.Listing.deleteMany({ _id: { $in: mongoIds.listings } }); await M.User.deleteMany({ _id: { $in: mongoIds.users } })
      return `${mongoIds.listings.length} listing(s), ${mongoIds.users.length} user(s), ${assets.length} photo(s); audit entries kept`
    })
    server.close()
    await disconnectMongo().catch(() => {})
  }
}

// ---- run ------------------------------------------------------------------------
try {
  if (wanted('config')) await configSection()
  if (wanted('mongodb')) await mongoSection()
  if (wanted('clerk')) await clerkSection()
  if (wanted('cloudinary')) await cloudinarySection()
  if (wanted('ai')) await aiSection()
  if (wanted('e2e')) await e2eSection()
} finally {
  if (clerkUsers.length) {
    section('cleanup', 'Clerk test users')
    for (const id of clerkUsers) await check(`Delete ${id}`, () => clerkApi('DELETE', `/users/${id}`))
  }
  report.finishedAt = new Date().toISOString()
  const all = Object.values(report.sections).flatMap(s => s.checks)
  report.totals = Object.fromEntries(['pass', 'fail', 'skip', 'warn'].map(k => [k, all.filter(c => c.status === k).length]))
  writeFileSync(resolve(ROOT_DIR, 'verify-report.json'), JSON.stringify(report, null, 2))
  console.log(`\n\x1b[1m${report.totals.pass} passed, ${report.totals.fail} failed, ${report.totals.skip} skipped, ${report.totals.warn} warnings\x1b[0m — details in verify-report.json`)
  process.exitCode = report.totals.fail ? 1 : 0
  if (globalThis.__localMongo) await globalThis.__localMongo.stop().catch(() => {})
}

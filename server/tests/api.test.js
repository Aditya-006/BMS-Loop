// End-to-end API tests covering the scenarios in the migration brief.
//
// Real code paths throughout: the HTTP router, Clerk RS256 session-token
// verification (tokens signed with a test key), the Clerk Backend API call,
// Cloudinary signed uploads (signatures checked the way Cloudinary does),
// the moderation pipeline, and the repository (MongoDB when available, see
// support/harness.js). Only the outside services are local stand-ins.

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { loadPolicy, ROOT_DIR } from '../config.js'
import { createApp } from '../app.js'
import { createPipeline } from '../pipeline/index.js'
import { createClerk } from '../integrations/clerk.js'
import { createCloudinary } from '../integrations/cloudinary.js'
import { createTestDatabase, startFakeClerk, startFakeCloudinary } from './support/harness.js'
import { startMockProvider } from './mockProvider.js'

const SCENES = {
  book: { primary_object: 'a hardcover textbook', verdict: 'MATCH' },
  book2: { primary_object: 'an open textbook showing pages', verdict: 'MATCH' },
  vape: { primary_object: 'a vape pen', verdict: 'MISMATCH', prohibited_items: [{ category: 'tobacco', item: 'vape pen', certainty: 'clear' }] },
  shoes: { primary_object: 'a pair of shoes', verdict: 'MISMATCH' },
  lamp: { primary_object: 'a desk lamp', verdict: 'MATCH' },
  slow: { primary_object: 'a paperback textbook', verdict: 'MATCH', delayMs: 400 },
}
const provider = await startMockProvider({ resolveImage: url => SCENES[/^https:\/\/img\.test\/([a-z0-9]+)\//.exec(url)?.[1]] })
const clerkFake = await startFakeClerk()
const cloud = await startFakeCloudinary()
const db = await createTestDatabase()
console.log(`API tests running against: ${db.kind}${db.schemaCheckedWrites ? " (writes checked by Mongoose schemas)" : ""}`)

const config = loadPolicy()
config.textModel.enabled = false
const env = {
  ...db.env, ...clerkFake.env, ...cloud.env, ...provider.env(),
  ADMIN_EMAILS: 'admin@bmsce.ac.in', CRON_SECRET: 'cron-secret-123456', CLERK_WEBHOOK_SECRET: `whsec_${Buffer.from('webhook-secret').toString('base64')}`,
}
const build = repo => createApp({ env, config, repo, clerk: createClerk(env), cloudinary: createCloudinary(env), pipeline: createPipeline({ config, env, rootDir: ROOT_DIR }) })
let app = build(db.repo)
const server = createServer((req, res) => app.handle(req, res))
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
after(async () => { server.close(); await provider.close(); await clerkFake.close(); await cloud.close(); await db.cleanup() })

function as(token) {
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
    const type = res.headers.get('content-type') || ''
    return { status: res.status, headers: res.headers, body: type.startsWith('application/json') ? await res.json() : await res.text() }
  }
  return { get: p => call('GET', p), post: (p, b = {}, h) => call('POST', p, b, h), put: (p, b) => call('PUT', p, b), patch: (p, b) => call('PATCH', p, b), del: p => call('DELETE', p) }
}
const signIn = (email, extra = {}) => { const id = clerkFake.addUser({ email, ...extra }); return { id, api: as(clerkFake.token(id)) } }

let n = 0
async function photo(api, scene, { format = 'jpg', bytes = 150000 } = {}) {
  const signed = await api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/jpeg', bytes })
  assert.equal(signed.status, 200, JSON.stringify(signed.body))
  cloud.browserUpload(signed.body.fields, { format, bytes, url: `https://img.test/${scene}/${++n}.${format}` })
  const confirmed = await api.post('/api/uploads/confirm', { publicId: signed.body.fields.public_id })
  return confirmed
}
const textbook = (images, extra = {}) => ({ title: 'Engineering Mathematics textbook', category: 'Books & notes', price: 350, originalPrice: 795, condition: 'Good', location: 'Library entrance', description: 'Original 44th edition B.S. Grewal, bought new last year. A few pencil annotations, no missing pages.', images, clientRequestId: `req-${randomUUID()}`, ...extra })
const marketIds = async api => (await api.get('/api/listings?limit=48')).body.listings.map(l => l.id)

let seller, buyer, admin, other
test('1-2. registration and college email verification', async () => {
  assert.equal((await as(null).get('/api/me')).status, 401)
  const outsider = signIn('someone@gmail.com')
  assert.equal((await outsider.api.get('/api/me')).status, 403)
  const unverified = signIn('pending@bmsce.ac.in', { verified: false })
  assert.match((await unverified.api.get('/api/me')).body.error, /Verify your college email/)
  seller = signIn('asha@bmsce.ac.in', { firstName: 'Asha', lastName: 'Rao' })
  const me = await seller.api.get('/api/me')
  assert.equal(me.status, 200)
  assert.deepEqual([me.body.user.email, me.body.user.name, me.body.user.accountRole, me.body.user.roleLabel], ['asha@bmsce.ac.in', 'Asha Rao', 'student', 'Student'])
  buyer = signIn('buyer@bmsce.ac.in')
  other = signIn('other@bmsce.ac.in')
  admin = signIn('admin@bmsce.ac.in')
  assert.equal((await admin.api.get('/api/me')).body.user.role, 'admin')
})

test('session tokens are verified: forged, expired and wrong-site tokens are refused', async () => {
  assert.equal((await as(clerkFake.token(seller.id, { key: clerkFake.otherKey })).get('/api/me')).status, 401)
  assert.equal((await as(clerkFake.token(seller.id, { expiresIn: -60 })).get('/api/me')).status, 401)
  assert.equal((await as(clerkFake.token(seller.id, { azp: 'https://evil.example' })).get('/api/me')).status, 401)
  assert.equal((await as(clerkFake.token(seller.id, { azp: null })).get('/api/me')).status, 401, 'a token without azp is refused when sites are configured')
  assert.equal((await as('not.a.token').get('/api/me')).status, 401)
})

test('3. profile is stored and persists; role cannot be self-assigned', async () => {
  const r = await seller.api.patch('/api/me', { department: 'Computer Science', preferences: { showEmail: true }, role: 'admin' })
  assert.equal(r.status, 200)
  const again = await as(clerkFake.token(seller.id)).get('/api/me') // a new session for the same account
  assert.equal(again.body.user.department, 'Computer Science')
  assert.equal(again.body.user.preferences.showEmail, true)
  assert.equal(again.body.user.accountRole, 'student')
})

let approvedId, rejectedId, heldId
test('4-5, 7. listing with an uploaded matching photo is approved and published', async () => {
  const p = await photo(seller.api, 'book')
  assert.equal(p.status, 200, JSON.stringify(p.body))
  assert.match(p.body.image.url, /^https:\/\//)
  const r = await seller.api.post('/api/listings', textbook([p.body.image.assetId]))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  approvedId = r.body.listing.id
  assert.equal(r.body.listing.status, 'Approved')
  assert.ok((await marketIds(buyer.api)).includes(approvedId))
  const pub = await buyer.api.get(`/api/listings/${approvedId}`)
  assert.ok(!('feedback' in pub.body.listing) && !('ownerEmail' in pub.body.listing))
  const mod = (await admin.api.get('/api/admin/listings?tab=other')).body.listings.find(l => l.id === approvedId)
  assert.equal(mod.verification.result.image_verification.image_assessment, 'MATCH')
  assert.equal(mod.lastSystemAction.action, 'auto_approve')
})

test('5. upload validation: type, size, ownership, deletion', async () => {
  assert.equal((await seller.api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/gif', bytes: 1000 })).status, 422)
  assert.equal((await seller.api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/jpeg', bytes: 9 * 1024 * 1024 })).status, 422)
  // A file larger than declared is caught on confirm and removed from Cloudinary.
  const signed = (await seller.api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/jpeg', bytes: 1000 })).body
  cloud.browserUpload(signed.fields, { bytes: 8 * 1024 * 1024, url: 'https://img.test/book/big.jpg' })
  assert.equal((await seller.api.post('/api/uploads/confirm', { publicId: signed.fields.public_id })).status, 422)
  assert.ok(cloud.deleted.includes(signed.fields.public_id))
  // A tampered signature is rejected by Cloudinary itself.
  assert.throws(() => cloud.browserUpload({ ...signed.fields, public_id: 'bmsloop/test/listings/someone-else/x' }, { url: 'https://img.test/book/x.jpg' }))
  // Someone else's upload cannot be claimed.
  const mine = (await seller.api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/jpeg', bytes: 1000 })).body
  cloud.browserUpload(mine.fields, { url: 'https://img.test/book/m.jpg' })
  assert.equal((await buyer.api.post('/api/uploads/confirm', { publicId: mine.fields.public_id })).status, 403)
  const ok = await seller.api.post('/api/uploads/confirm', { publicId: mine.fields.public_id })
  assert.equal((await seller.api.post('/api/uploads/confirm', { publicId: mine.fields.public_id })).body.image.assetId, ok.body.image.assetId, 'confirm is idempotent')
  assert.equal((await buyer.api.del(`/api/uploads/${ok.body.image.assetId}`)).status, 404, 'cannot delete another user\'s photo')
  assert.equal((await seller.api.del(`/api/uploads/${ok.body.image.assetId}`)).status, 200)
  // Photos on a listing cannot be deleted directly.
  const listing = (await seller.api.get('/api/my/listings')).body.listings.find(l => l.id === approvedId)
  assert.equal((await seller.api.del(`/api/uploads/${listing.imageRefs[0].assetId}`)).status, 409)
  // Image links are imported into Cloudinary (the server never fetches them itself).
  cloud.addRemote('https://example.com/lamp.jpg', { servedAs: 'https://img.test/lamp/imported.jpg' })
  const imported = await seller.api.post('/api/uploads/import', { url: 'https://example.com/lamp.jpg' })
  assert.equal(imported.status, 200, JSON.stringify(imported.body))
  assert.equal((await seller.api.post('/api/uploads/import', { url: 'http://example.com/a.jpg' })).status, 422)
  // A photo must belong to the person creating the listing.
  assert.equal((await buyer.api.post('/api/listings', textbook([imported.body.image.assetId]))).status, 422)
})

test('6, 8. textbook with a vape photo is rejected automatically; result stored', async () => {
  const p = await photo(seller.api, 'vape')
  const r = await seller.api.post('/api/listings', textbook([p.body.image.assetId]))
  rejectedId = r.body.listing.id
  assert.equal(r.body.listing.status, 'Rejected')
  const fb = r.body.listing.feedback.at(-1)
  assert.equal(fb.type, 'auto_rejected')
  assert.match(fb.message, /vape/i)
  assert.ok(!(await marketIds(buyer.api)).includes(rejectedId))
  assert.equal((await buyer.api.get(`/api/listings/${rejectedId}`)).status, 404)
  const mod = (await admin.api.get('/api/admin/listings?tab=other')).body.listings.find(l => l.id === rejectedId)
  const iv = mod.verification.result.image_verification
  assert.deepEqual([iv.image_assessment, iv.prohibited_item_detected, iv.detected_objects[0]], ['MISMATCH', true, 'a vape pen'])
})

test('9. mismatched photo goes to manual review; students cannot use admin endpoints', async () => {
  const p = await photo(seller.api, 'shoes')
  const r = await seller.api.post('/api/listings', textbook([p.body.image.assetId]))
  heldId = r.body.listing.id
  assert.equal(r.body.listing.status, 'Pending Review')
  for (const call of [seller.api.get('/api/admin/listings'), seller.api.post(`/api/admin/listings/${heldId}/decision`, { decision: 'approve' }), seller.api.get('/api/admin/users'), seller.api.get(`/api/admin/audit?listingId=${heldId}`)]) {
    assert.equal((await call).status, 403)
  }
  const queue = (await admin.api.get('/api/admin/listings?tab=pending')).body
  assert.ok(queue.listings.some(l => l.id === heldId && l.ownerEmail === 'asha@bmsce.ac.in'))
  assert.equal(typeof queue.counts['Pending Review'], 'number')
})

test('10, 12. moderator feedback is stored and its history kept', async () => {
  assert.equal((await admin.api.post(`/api/admin/listings/${heldId}/decision`, { decision: 'request_changes', note: 'fix' })).status, 422)
  const message = 'The uploaded image does not match the listed product. Please upload an actual photograph of the textbook.'
  const key = `dec-${randomUUID()}`
  const r = await admin.api.post(`/api/admin/listings/${heldId}/decision`, { decision: 'request_changes', note: message, idempotencyKey: key, expectedRevision: 1 })
  assert.equal(r.body.listing.status, 'Changes Requested')
  // 16. the same click again is recognised, not applied twice
  const again = await admin.api.post(`/api/admin/listings/${heldId}/decision`, { decision: 'request_changes', note: message, idempotencyKey: key, expectedRevision: 1 })
  assert.equal(again.status, 200)
  const mine = (await seller.api.get('/api/my/listings')).body.listings.find(l => l.id === heldId)
  assert.equal(mine.feedback.filter(f => f.type === 'changes_requested').length, 1)
  assert.equal(mine.feedback.at(-1).message, message)
  assert.equal(mine.feedback.at(-1).addressed, false)
  assert.ok(mine.feedback.at(-1).at)
  const notes = (await seller.api.get('/api/notifications')).body
  assert.ok(notes.unread >= 1 && notes.notifications.some(x => x.type === 'moderator_request_changes'))
})

test('13. only the owner can edit; status in the body is ignored; stale revisions refused', async () => {
  const p = await photo(other.api, 'book')
  assert.equal((await other.api.put(`/api/listings/${heldId}`, { ...textbook([p.body.image.assetId]), expectedRevision: 1 })).status, 403)
  assert.equal((await as(null).put(`/api/listings/${heldId}`, { ...textbook([]), expectedRevision: 1 })).status, 401)
  const shoes = (await seller.api.get('/api/my/listings')).body.listings.find(l => l.id === heldId).imageRefs[0].assetId
  const r = await seller.api.put(`/api/listings/${heldId}`, { ...textbook([shoes], { description: 'Original 44th edition B.S. Grewal. Clean copy, no missing pages, some highlighting.' }), expectedRevision: 1, status: 'Approved' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.listing.status, 'Pending Review', 'photo still mismatched, so it goes back to review')
  // 16. a duplicate submission of the same edit is refused
  assert.equal((await seller.api.put(`/api/listings/${heldId}`, { ...textbook([shoes], { description: 'Another description that is long enough.' }), expectedRevision: 1 })).status, 409)
  await admin.api.post(`/api/admin/listings/${heldId}/decision`, { decision: 'request_changes', note: 'The photo still shows shoes. Please upload a photo of the textbook itself.' })
})

test('11. editing with a correct photo re-runs moderation and publishes; history recorded', async () => {
  const p = await photo(seller.api, 'book2')
  const r = await seller.api.put(`/api/listings/${heldId}`, { ...textbook([p.body.image.assetId]), expectedRevision: 2, note: 'Replaced the photo.' })
  assert.equal(r.body.listing.status, 'Approved')
  const l = r.body.listing
  assert.deepEqual(l.revisions.map(x => x.kind), ['created', 'edited', 'edited'])
  assert.equal(l.revisions.at(-1).outcome.action, 'auto_approve')
  assert.equal(l.feedback.length, 2)
  assert.ok(l.feedback.every(f => f.addressed), 'feedback marked as addressed by the new version')
  assert.ok((await marketIds(buyer.api)).includes(heldId))
  const audit = (await admin.api.get(`/api/admin/audit?listingId=${heldId}`)).body.entries
  assert.ok(audit.filter(e => e.type === 'prediction').length >= 3)
  assert.ok(audit.some(e => e.type === 'admin_decision'))
})

test('an approved listing is hidden while a significant edit is being checked', async () => {
  const p = await photo(seller.api, 'slow')
  const listing = (await seller.api.get('/api/my/listings')).body.listings.find(l => l.id === approvedId)
  const pending = seller.api.put(`/api/listings/${approvedId}`, { ...textbook([p.body.image.assetId]), expectedRevision: listing.revision })
  await new Promise(r => setTimeout(r, 150))
  assert.ok(!(await marketIds(buyer.api)).includes(approvedId), 'not public while re-checked')
  assert.equal((await seller.api.put(`/api/listings/${approvedId}`, { ...textbook([p.body.image.assetId], { price: 300 }), expectedRevision: listing.revision + 1 })).status, 409, 'cannot edit while checking')
  assert.equal((await pending).body.listing.status, 'Approved')
})

test('a rejected listing never becomes approved just by editing', async () => {
  const l = (await seller.api.get('/api/my/listings')).body.listings.find(x => x.id === rejectedId)
  const textOnly = await seller.api.put(`/api/listings/${rejectedId}`, { ...textbook([l.imageRefs[0].assetId], { description: 'Clean copy of the 44th edition, binding intact, no markings anywhere.' }), expectedRevision: l.revision })
  assert.equal(textOnly.body.listing.status, 'Rejected', 'the vape photo is still there')
  const p = await photo(seller.api, 'book')
  const fixed = await seller.api.put(`/api/listings/${rejectedId}`, { ...textbook([p.body.image.assetId]), expectedRevision: textOnly.body.listing.revision })
  assert.equal(fixed.body.listing.status, 'Pending Review')
  assert.equal(fixed.body.listing.revisions.at(-1).outcome.action, 'manual_review')
})

test('14. admin rules: no self-moderation, no self role change, overrides need a reason', async () => {
  const p = await photo(admin.api, 'shoes')
  const own = await admin.api.post('/api/listings', textbook([p.body.image.assetId]))
  assert.equal((await admin.api.post(`/api/admin/listings/${own.body.listing.id}/decision`, { decision: 'approve', note: 'mine' })).status, 403)
  const adminUser = (await admin.api.get('/api/me')).body.user
  assert.equal((await admin.api.patch(`/api/admin/users/${adminUser.id}`, { role: 'student' })).status, 403)
  const sellerUser = (await seller.api.get('/api/me')).body.user
  assert.equal((await admin.api.patch(`/api/admin/users/${sellerUser.id}`, { role: 'faculty' })).body.user.accountRole, 'faculty')
  assert.equal((await seller.api.get('/api/me')).body.user.roleLabel, 'Faculty')
  // approving a listing the model held is an override
  const held = (await admin.api.get('/api/admin/listings?tab=pending')).body.listings.find(l => l.id === rejectedId)
  assert.equal(held.verification.result.classification, 'Allowed')
  const ok = await admin.api.post(`/api/admin/listings/${rejectedId}/decision`, { decision: 'approve' })
  assert.equal(ok.body.listing.status, 'Approved', 'agreeing with the model needs no note')
})

test('16. offers: idempotent, one agreement per listing, owner cannot buy, handover code checked', async () => {
  const key = `offer-${randomUUID()}`
  const first = await buyer.api.post('/api/transactions', { listingId: heldId, amount: 320, message: 'Library at 4pm?', idempotencyKey: key })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal((await buyer.api.post('/api/transactions', { listingId: heldId, amount: 320, idempotencyKey: key })).body.transaction.id, first.body.transaction.id)
  assert.equal((await other.api.post('/api/transactions', { listingId: heldId, amount: 330 })).status, 409)
  assert.equal((await seller.api.post('/api/transactions', { listingId: approvedId, amount: 300 })).status, 403)
  assert.equal((await buyer.api.get(`/api/listings/${heldId}`)).body.listing.status, 'Under Agreement')
  // The handover code is per agreement and only the seller can see it.
  assert.equal(first.body.transaction.handoverCode, undefined, 'the buyer never receives the code')
  assert.ok(!(await buyer.api.get('/api/transactions')).body.transactions.some(t => t.handoverCode), 'not even in the buyer list')
  const code = (await seller.api.get('/api/transactions')).body.transactions.find(t => t.id === first.body.transaction.id).handoverCode
  assert.match(code, /^\d{6}$/)
  assert.equal((await seller.api.post(`/api/transactions/${first.body.transaction.id}/complete`, { handoverCode: code })).status, 403, 'only the buyer confirms')
  const wrong = code === '000000' ? '111111' : '000000'
  assert.equal((await buyer.api.post(`/api/transactions/${first.body.transaction.id}/complete`, { handoverCode: wrong })).status, 422)
  assert.equal((await buyer.api.post(`/api/transactions/${first.body.transaction.id}/complete`, { handoverCode: '135790' === code ? '135791' : '135790' })).status, 422, 'the old demo code no longer works')
  assert.equal((await buyer.api.post(`/api/transactions/${first.body.transaction.id}/complete`, { handoverCode: code })).body.transaction.status, 'completed')
  assert.equal((await seller.api.get('/api/transactions')).body.transactions.find(t => t.id === first.body.transaction.id).handoverCode, undefined, 'code hidden once completed')
  assert.equal((await buyer.api.get(`/api/listings/${heldId}`)).body.listing.status, 'Sold')
  assert.ok((await seller.api.get('/api/transactions')).body.transactions.some(t => t.role === 'seller'))
})

test('16. duplicate listing submission returns the original instead of a copy', async () => {
  const p = await photo(buyer.api, 'lamp')
  const body = textbook([p.body.image.assetId], { title: 'Study desk lamp', category: 'Hostel essentials', price: 300, originalPrice: 700, description: 'LED desk lamp with adjustable neck and two brightness settings, used for a year.' })
  const [a, b] = await Promise.all([buyer.api.post('/api/listings', body), buyer.api.post('/api/listings', body)])
  assert.equal(a.body.listing.id, b.body.listing.id)
  assert.equal((await buyer.api.get('/api/my/listings')).body.listings.filter(l => l.title === 'Study desk lamp').length, 1)
})

test('saved items and privacy settings live in the database', async () => {
  assert.equal((await buyer.api.put(`/api/me/saved/${approvedId}`)).status, 200)
  assert.deepEqual((await buyer.api.get('/api/me/saved')).body.listings.map(l => l.id), [approvedId])
  await buyer.api.del(`/api/me/saved/${approvedId}`)
  assert.deepEqual((await buyer.api.get('/api/me')).body.user.savedListingIds, [])
})

test('requests are validated: bad ids, operators in bodies, non-JSON', async () => {
  assert.equal((await seller.api.get('/api/listings/not-an-id')).status, 404)
  assert.equal((await seller.api.put(`/api/listings/${heldId}`, { title: { $ne: null }, expectedRevision: 1 })).status, 409)
  const injected = await seller.api.post('/api/listings', { ...textbook([]), title: { $gt: '' } })
  assert.equal(injected.status, 422)
  assert.equal((await seller.api.get('/api/listings?category=%7B%22%24ne%22%3A1%7D')).status, 422)
  const form = await fetch(`${base}/api/listings`, { method: 'POST', headers: { authorization: `Bearer ${clerkFake.token(seller.id)}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=b' })
  assert.equal(form.status, 415)
  const cross = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${clerkFake.token(seller.id)}`, origin: 'https://evil.example' } })
  assert.equal(cross.status, 403)
})

test('rate limits apply to uploads', async () => {
  const spammer = signIn('spam@bmsce.ac.in')
  let last
  for (let i = 0; i < 42; i += 1) last = await spammer.api.post('/api/uploads/sign', { purpose: 'listing', contentType: 'image/jpeg', bytes: 1000 })
  assert.equal(last.status, 429)
})

test('webhook: signature verified; deleted Clerk user is deactivated', async () => {
  const { createHmac } = await import('node:crypto')
  const victim = signIn('leaver@bmsce.ac.in')
  await victim.api.get('/api/me')
  const payload = JSON.stringify({ type: 'user.deleted', data: { id: victim.id } })
  const id = 'msg_1'
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', Buffer.from('webhook-secret')).update(`${id}.${ts}.${payload}`).digest('base64')
  const bad = await fetch(`${base}/api/webhooks/clerk`, { method: 'POST', headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': 'v1,AAAA' }, body: payload })
  assert.equal(bad.status, 401)
  const good = await fetch(`${base}/api/webhooks/clerk`, { method: 'POST', headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` }, body: payload })
  assert.equal(good.status, 200)
  assert.equal((await victim.api.get('/api/me')).status, 403)
})

test('image cleanup job: secret required; abandoned uploads deleted', async () => {
  assert.equal((await as(null).get('/api/cron/cleanup-images')).status, 401)
  const p = await photo(other.api, 'book')
  if (db.kind === 'memory') db.repo._raw().assets.find(a => a.id === p.body.image.assetId).createdAt = new Date(Date.now() - 48 * 3600000).toISOString()
  else {
    const { ImageAsset } = await import('../db/models.js')
    await ImageAsset.collection.updateOne({ _id: new (await import('mongoose')).default.Types.ObjectId(p.body.image.assetId) }, { $set: { createdAt: new Date(Date.now() - 48 * 3600000) } })
  }
  const r = await fetch(`${base}/api/cron/cleanup-images`, { headers: { authorization: 'Bearer cron-secret-123456' } })
  const body = await r.json()
  assert.equal(r.status, 200)
  assert.ok(body.deleted >= 1)
  assert.equal((await other.api.post('/api/listings', textbook([p.body.image.assetId]))).status, 422, 'deleted photos cannot be used')
})

test('15. database outage returns 503 and the API recovers', async () => {
  if (db.kind === 'memory') {
    db.repo.state.failWith = Object.assign(new Error('connection refused'), { name: 'MongoNetworkError' })
    const down = await seller.api.get('/api/me')
    assert.equal(down.status, 503)
    assert.equal(down.headers.get('retry-after'), '5')
    const health = await as(null).get('/api/health')
    assert.equal(health.body.database.ok, false)
    db.repo.state.failWith = null
  } else {
    await db.reconnectTest() // drop the connection; the next request must reconnect
  }
  assert.equal((await seller.api.get('/api/me')).status, 200)
  assert.equal((await as(null).get('/api/health')).body.database.ok, true)
})

test('17. data persists across sign-out/sign-in and a fresh server instance', async () => {
  app = build(db.repo) // new process-level app (like a cold start or redeploy)
  const fresh = as(clerkFake.token(seller.id))
  const mine = (await fresh.get('/api/my/listings')).body.listings
  assert.equal(mine.length, 3)
  const held = mine.find(l => l.id === heldId)
  assert.equal(held.feedback.length, 2)
  assert.equal(held.status, 'Sold')
  assert.equal((await fresh.get('/api/me')).body.user.department, 'Computer Science')
})

test('only human decisions become training labels', async () => {
  const exported = await admin.api.get('/api/admin/dataset/export')
  const rows = exported.body.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(rows.length >= 3)
  assert.ok(rows.every(r => r.labelSource === 'administrator'))
})

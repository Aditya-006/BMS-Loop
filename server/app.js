// BMS Loop API. One request handler shared by the Vercel Function
// (api/index.js) and the local development server (server/index.js).
//
// Every route declares who may call it: 'public', 'user' (signed in, active)
// or 'admin' (role stored in MongoDB). Roles are never read from the request.

import { HttpError, readJson, cursor as validCursor } from './http.js'
import { DuplicateError } from './db/repoShared.js'
import { isDatabaseError } from './db/dbErrors.js'
import { createListingService } from './services/listings.js'
import { createUserService } from './services/users.js'
import { createUploadService } from './services/uploads.js'
import { createTransactionService } from './services/transactions.js'

export function createApp({ env = process.env, config, repo, clerk, cloudinary, pipeline }) {
  const limit = async (key, max, windowSeconds) => {
    const { allowed } = await repo.rateLimit(key, max, windowSeconds)
    if (!allowed) throw new HttpError(429, 'Too many requests. Please wait a little and try again.')
  }
  const users = createUserService({ repo, clerk, env, limit })
  const listings = createListingService({ repo, pipeline, config, env, limit })
  const uploads = createUploadService({ repo, cloudinary, env, limit })
  const transactions = createTransactionService({ repo, env, limit })
  const allowedOrigins = new Set(String(env.APP_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173').split(',').map(s => s.trim()).filter(Boolean))

  const json = async ctx => readJson(ctx.req)
  const routes = [
    // ---- public ----
    ['GET', '/api/health', 'public', async () => {
      let database
      try { database = await repo.ping() } catch { database = { ok: false } }
      return { ok: database.ok, database: { ok: database.ok }, engine: pipeline.describeEngine(), automation: config.automation, auth: { configured: clerk.configured, authorizedParties: Boolean(env.CLERK_AUTHORIZED_PARTIES), webhook: Boolean(env.CLERK_WEBHOOK_SECRET) }, storage: { configured: cloudinary.configured }, ai: { configured: Boolean(env.ANTHROPIC_API_KEY) }, cron: { configured: Boolean(env.CRON_SECRET) } }
    }],
    ['POST', '/api/webhooks/clerk', 'public', async ctx => {
      const raw = await readJson(ctx.req, { raw: true })
      return users.applyWebhook(clerk.verifyWebhook(ctx.req.headers, raw))
    }],
    ['GET', '/api/cron/cleanup-images', 'public', async ctx => {
      const secret = env.CRON_SECRET
      if (!secret || ctx.req.headers.authorization !== `Bearer ${secret}`) throw new HttpError(401, 'Unauthorized')
      return uploads.cleanup()
    }],

    // ---- account ----
    ['GET', '/api/me', 'user', ctx => ({ user: users.me(ctx.user) })],
    ['PATCH', '/api/me', 'user', async ctx => ({ user: users.me(await users.updateMe(ctx.user, await json(ctx))) })],
    ['GET', '/api/me/saved', 'user', async ctx => ({ listings: await listings.byIds(ctx.user, ctx.user.savedListingIds || []) })],
    ['PUT', /^\/api\/me\/saved\/([a-f0-9]{24})$/, 'user', async ctx => ({ user: users.me(await users.setSaved(ctx.user, ctx.params[0], true)) })],
    ['DELETE', /^\/api\/me\/saved\/([a-f0-9]{24})$/, 'user', async ctx => ({ user: users.me(await users.setSaved(ctx.user, ctx.params[0], false)) })],

    // ---- listings ----
    ['GET', '/api/listings', 'user', ctx => listings.publicPage(ctx.user, { ...Object.fromEntries(ctx.url.searchParams), cursor: validCursor(ctx.url.searchParams.get('cursor')) })],
    ['GET', '/api/my/listings', 'user', ctx => listings.mine(ctx.user, { cursor: validCursor(ctx.url.searchParams.get('cursor')), limit: ctx.url.searchParams.get('limit') })],
    ['POST', '/api/listings', 'user', async ctx => ({ listing: await listings.getFor(ctx.user, await listings.create(ctx.user, await json(ctx))) })],
    ['GET', /^\/api\/listings\/([a-f0-9]{24})$/, 'user', async ctx => ({ listing: await listings.getFor(ctx.user, ctx.params[0]) })],
    // Edits never accept a status: only moderation can change it.
    ['PUT', /^\/api\/listings\/([a-f0-9]{24})$/, 'user', async ctx => ({ listing: await listings.getFor(ctx.user, await listings.edit(ctx.user, ctx.params[0], await json(ctx))) })],
    ['POST', /^\/api\/listings\/([a-f0-9]{24})\/resubmit$/, 'user', async ctx => ({ listing: await listings.getFor(ctx.user, await listings.resubmit(ctx.user, ctx.params[0], await json(ctx))) })],

    // ---- photos ----
    ['POST', '/api/uploads/sign', 'user', async ctx => uploads.sign(ctx.user, await json(ctx))],
    ['POST', '/api/uploads/confirm', 'user', async ctx => ({ image: await uploads.confirm(ctx.user, await json(ctx)) })],
    ['POST', '/api/uploads/import', 'user', async ctx => ({ image: await uploads.importFromUrl(ctx.user, await json(ctx)) })],
    ['DELETE', /^\/api\/uploads\/([a-f0-9]{24})$/, 'user', ctx => uploads.remove(ctx.user, ctx.params[0])],

    // ---- transactions ----
    ['GET', '/api/transactions', 'user', async ctx => ({ transactions: await transactions.list(ctx.user) })],
    ['POST', '/api/transactions', 'user', async ctx => ({ transaction: await transactions.create(ctx.user, await json(ctx)) })],
    ['PATCH', /^\/api\/transactions\/([a-f0-9]{24})$/, 'user', async ctx => ({ transaction: await transactions.update(ctx.user, ctx.params[0], await json(ctx)) })],
    ['POST', /^\/api\/transactions\/([a-f0-9]{24})\/cancel$/, 'user', async ctx => ({ transaction: await transactions.cancel(ctx.user, ctx.params[0]) })],
    ['POST', /^\/api\/transactions\/([a-f0-9]{24})\/complete$/, 'user', async ctx => ({ transaction: await transactions.complete(ctx.user, ctx.params[0], await json(ctx)) })],

    // ---- notifications ----
    ['GET', '/api/notifications', 'user', async ctx => {
      const page = await repo.notifications.page(ctx.user.id, { cursor: validCursor(ctx.url.searchParams.get('cursor')), limit: 20 })
      return { notifications: page.items.map(n => ({ id: n.id, type: n.type, title: n.title, message: n.message, listingId: n.listingId, read: n.read, at: n.createdAt })), nextCursor: page.nextCursor, unread: await repo.notifications.unreadCount(ctx.user.id) }
    }],
    ['POST', '/api/notifications/read', 'user', async ctx => {
      const body = await json(ctx)
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 100).map(v => String(v)).filter(v => /^[a-f0-9]{24}$/.test(v)) : null
      return { updated: await repo.notifications.markRead(ctx.user.id, ids) }
    }],

    // ---- moderation (administrators only) ----
    ['GET', '/api/admin/listings', 'admin', ctx => listings.adminPage(ctx.user, { tab: ctx.url.searchParams.get('tab') || 'pending', cursor: validCursor(ctx.url.searchParams.get('cursor')) })],
    ['POST', /^\/api\/admin\/listings\/([a-f0-9]{24})\/decision$/, 'admin', async ctx => ({ listing: await listings.getFor(ctx.user, await listings.decide(ctx.user, ctx.params[0], await json(ctx))) })],
    ['POST', /^\/api\/admin\/listings\/([a-f0-9]{24})\/reverify$/, 'admin', async ctx => ({ listing: await listings.getFor(ctx.user, await listings.rerun(ctx.user, ctx.params[0])) })],
    ['GET', '/api/admin/audit', 'admin', async ctx => {
      const listingId = String(ctx.url.searchParams.get('listingId') || '')
      if (!/^[a-f0-9]{24}$/.test(listingId)) throw new HttpError(400, 'listingId is required.')
      return { entries: await repo.audit.listByListing(listingId) }
    }],
    ['GET', '/api/admin/users', 'admin', async ctx => {
      const page = await repo.users.page({ cursor: validCursor(ctx.url.searchParams.get('cursor')), limit: 50 })
      return { users: page.items.map(u => ({ id: u.id, email: u.email, name: u.name, role: u.role, status: u.status, department: u.department, createdAt: u.createdAt })), nextCursor: page.nextCursor }
    }],
    ['PATCH', /^\/api\/admin\/users\/([a-f0-9]{24})$/, 'admin', async ctx => ({ user: users.me(await users.adminUpdate(ctx.user, ctx.params[0], await json(ctx))) })],
    ['GET', '/api/admin/policy', 'admin', () => ({ policy_version: config.policyVersion, thresholds: config.thresholds, automation: config.automation, image_verification: config.imageVerification, campus_rules: config.campusRules })],
    ['GET', '/api/admin/dataset/export', 'admin', async () => ({ __raw: (await repo.labels.all()).map(l => JSON.stringify(l)).join('\n') + '\n', contentType: 'application/x-ndjson' })],
  ]

  function sameHost(req, origin) {
    try { return new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host) } catch { return false }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const headers = {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin', 'x-frame-options': 'DENY',
    }
    try {
      const origin = req.headers.origin
      if (origin && !allowedOrigins.has(origin) && !sameHost(req, origin)) throw new HttpError(403, 'Origin not allowed.')
      let params = []
      const route = routes.find(([method, path]) => {
        if (method !== req.method) return false
        if (typeof path === 'string') return path === url.pathname
        const match = path.exec(url.pathname)
        if (match) params = match.slice(1)
        return Boolean(match)
      })
      if (!route) throw new HttpError(404, 'Not found')
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim()
      const ctx = { req, url, params, ip, user: null }
      if (route[2] !== 'public') {
        ctx.user = await users.resolve(req, ip)
        if (!ctx.user) throw new HttpError(401, 'Sign in to continue.')
        if (route[2] === 'admin' && ctx.user.role !== 'admin') throw new HttpError(403, 'Only administrators can do this.')
      }
      const result = await route[3](ctx)
      if (result?.__raw !== undefined) {
        res.writeHead(200, { ...headers, 'content-type': result.contentType })
        res.end(result.__raw)
        return
      }
      res.writeHead(200, headers)
      res.end(JSON.stringify(result))
    } catch (error) {
      let status = error.status || 500
      let message = error.message
      if (error instanceof DuplicateError) { status = 409; message = 'That was already submitted.' }
      else if (!error.status && isDatabaseError(error)) { status = 503; message = 'The database is temporarily unavailable. Please try again shortly.' }
      if (status === 503) headers['retry-after'] = '5'
      if (status >= 500 && status !== 503) console.error('[api]', error)
      res.writeHead(status, headers)
      res.end(JSON.stringify({ error: status === 500 ? 'Internal server error.' : message, ...(error.details || {}) }))
    }
  }

  return { handle, services: { users, listings, uploads, transactions }, repo }
}

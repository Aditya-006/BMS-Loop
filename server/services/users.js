// Accounts: resolve the Clerk session to a MongoDB user, keep the profile in
// sync, enforce college-email rules, and manage roles.
//
// Roles are decided here, never by the browser:
//   * ADMIN_EMAILS (server env) are promoted to admin when they sign in
//   * everyone else starts as student; only an admin can set faculty/admin
//   * an admin cannot change their own role or status

import { HttpError, id as validId, str, oneOf } from '../http.js'
import { DuplicateError } from '../db/repoShared.js'
import { ROLE_LABELS } from './roles.js'

export function createUserService({ repo, clerk, env = {}, limit }) {
  const domain = (env.ALLOWED_EMAIL_DOMAIN || 'bmsce.ac.in').toLowerCase()
  const admins = new Set(String(env.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean))
  const allowedEmail = email => typeof email === 'string' && email.endsWith(`@${domain}`) && /^[^\s@]+@[^\s@]+$/.test(email)
  const nameFromEmail = email => email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

  function tokenFrom(req) {
    const header = String(req.headers.authorization || '')
    return header.startsWith('Bearer ') ? header.slice(7).trim() : null
  }

  // First sign-in creates the MongoDB user; later requests are one indexed lookup.
  async function provision(authId, ip) {
    await limit(`signin:${ip}`, 30, 600)
    const profile = await clerk.fetchClerkUser(authId)
    if (profile.banned) throw new HttpError(403, 'This account is locked.')
    if (!profile.email || !profile.emailVerified) throw new HttpError(403, 'Verify your college email address to continue.')
    if (!allowedEmail(profile.email)) throw new HttpError(403, `Only @${domain} email addresses can use BMS Loop.`)
    const now = new Date().toISOString()
    const existing = await repo.users.findByEmail(profile.email)
    if (existing) {
      if (existing.authProviderId && existing.authProviderId !== authId) throw new HttpError(409, 'This email is already linked to a different sign-in account.')
      // Imported account (no provider ID yet) claimed by its verified owner.
      const linked = await repo.users.update(existing.id, { authProviderId: authId, lastLoginAt: now, ...(admins.has(profile.email) && existing.role !== 'admin' ? { role: 'admin' } : {}) })
      await repo.audit.create({ type: 'user_linked', actorId: linked.id, actorType: 'user', data: { email: profile.email } })
      return linked
    }
    try {
      const created = await repo.users.create({
        authProvider: 'clerk', authProviderId: authId, email: profile.email,
        name: (profile.name || nameFromEmail(profile.email)).slice(0, 80),
        role: admins.has(profile.email) ? 'admin' : 'student', department: '', status: 'active',
        preferences: { showEmail: false, showSaved: false }, savedListingIds: [], lastLoginAt: now,
      })
      await repo.audit.create({ type: 'user_created', actorId: created.id, actorType: 'user', data: { email: created.email, role: created.role } })
      return created
    } catch (error) {
      if (error instanceof DuplicateError) return repo.users.findByAuthId(authId) // two first requests raced
      throw error
    }
  }

  async function resolve(req, ip) {
    const token = tokenFrom(req)
    if (!token) return null
    const { userId } = await clerk.verifySessionToken(token)
    let user = await repo.users.findByAuthId(userId)
    if (!user) user = await provision(userId, ip)
    if (user.status !== 'active') throw new HttpError(403, user.status === 'suspended' ? 'This account is suspended. Contact a moderator.' : 'This account is no longer active.')
    // Bootstrap admins listed in the server configuration.
    if (admins.has(user.email) && user.role !== 'admin') {
      user = await repo.users.update(user.id, { role: 'admin' })
      await repo.audit.create({ type: 'role_changed', actorId: user.id, actorType: 'system', data: { role: 'admin', reason: 'ADMIN_EMAILS' } })
    }
    return user
  }

  const me = user => ({
    id: user.id, email: user.email, name: user.name, role: user.role === 'admin' ? 'admin' : 'member', roleLabel: ROLE_LABELS[user.role],
    accountRole: user.role, department: user.department || '', avatarUrl: user.avatar?.url || null, status: user.status,
    preferences: { showEmail: Boolean(user.preferences?.showEmail), showSaved: Boolean(user.preferences?.showSaved) },
    savedListingIds: user.savedListingIds || [], createdAt: user.createdAt,
  })

  async function updateMe(user, input = {}) {
    const set = {}
    if (input.department !== undefined) set.department = str(input.department, { name: 'Department', max: 80, optional: true })
    if (input.preferences !== undefined) {
      const p = input.preferences || {}
      set.preferences = { showEmail: p.showEmail === true, showSaved: p.showSaved === true }
    }
    if (input.avatarAssetId !== undefined) {
      if (input.avatarAssetId === null) set.avatar = null
      else {
        const asset = await repo.assets.findById(validId(input.avatarAssetId, 'photo'))
        if (!asset || asset.ownerId !== user.id || asset.purpose !== 'avatar' || !['pending', 'attached'].includes(asset.status)) throw new HttpError(422, 'That photo is not available. Upload it again.')
        await repo.transaction(async tx => {
          if (user.avatar?.assetId && user.avatar.assetId !== asset.id) await tx.assets.setStatus([user.avatar.assetId], ['attached'], { status: 'detached', detachedAt: new Date().toISOString() })
          await tx.assets.setStatus([asset.id], ['pending', 'attached'], { status: 'attached', attachedAt: new Date().toISOString() })
        })
        set.avatar = { assetId: asset.id, publicId: asset.publicId, url: asset.url }
      }
    }
    if (!Object.keys(set).length) throw new HttpError(422, 'Nothing to update.')
    if (set.avatar === null && user.avatar?.assetId) await repo.assets.setStatus([user.avatar.assetId], ['attached'], { status: 'detached', detachedAt: new Date().toISOString() })
    if (set.department !== undefined) {
      // Department is shown on the seller's listings (kept in step for new ones).
      set.department = set.department.slice(0, 80)
    }
    return repo.users.update(user.id, set)
  }

  async function setSaved(user, listingId, saved) {
    const lid = validId(listingId, 'listing id')
    if (saved) {
      const listing = await repo.listings.findById(lid)
      if (!listing) throw new HttpError(404, 'Listing not found.')
      const updated = await repo.users.addSaved(user.id, lid)
      if (!updated) throw new HttpError(422, 'You can save at most 200 items.')
      return updated
    }
    return repo.users.removeSaved(user.id, lid)
  }

  async function adminUpdate(admin, userId, input = {}) {
    if (admin.role !== 'admin') throw new HttpError(403, 'Only administrators can change accounts.')
    const target = await repo.users.findById(validId(userId, 'user id'))
    if (!target) throw new HttpError(404, 'User not found.')
    if (target.id === admin.id) throw new HttpError(403, 'You cannot change your own role or status.')
    const set = {}
    if (input.role !== undefined) set.role = oneOf(input.role, ['student', 'faculty', 'admin'], 'role')
    if (input.status !== undefined) set.status = oneOf(input.status, ['active', 'suspended'], 'status')
    if (!Object.keys(set).length) throw new HttpError(422, 'Nothing to update.')
    const updated = await repo.users.update(target.id, set)
    await repo.audit.create({ type: 'user_updated_by_admin', actorId: admin.id, actorType: 'moderator', data: { userId: target.id, ...set } })
    return updated
  }

  // Clerk webhooks keep email/name in sync and deactivate deleted accounts.
  async function applyWebhook(event) {
    const data = event?.data || {}
    const user = data.id ? await repo.users.findByAuthId(String(data.id)) : null
    if (!user) return { ignored: true }
    if (event.type === 'user.deleted') {
      await repo.users.update(user.id, { status: 'deactivated' })
      await repo.audit.create({ type: 'user_deactivated', actorId: user.id, actorType: 'system', data: { reason: 'deleted at sign-in provider' } })
      return { deactivated: true }
    }
    if (event.type === 'user.updated') {
      const primary = (data.email_addresses || []).find(e => e.id === data.primary_email_address_id)
      const email = primary?.email_address?.toLowerCase()
      const verified = primary?.verification?.status === 'verified'
      const name = [data.first_name, data.last_name].filter(Boolean).join(' ').trim()
      const set = {}
      if (name) set.name = name.slice(0, 80)
      if ((data.banned || data.locked) && user.status === 'active') set.status = 'suspended' // banned or locked in Clerk
      if (email && email !== user.email) {
        if (!verified || !allowedEmail(email)) set.status = 'suspended' // no longer a verified college address
        else set.email = email
      }
      if (Object.keys(set).length) await repo.users.update(user.id, set)
      return { updated: true }
    }
    return { ignored: true }
  }

  return { resolve, me, updateMe, setSaved, adminUpdate, applyWebhook, allowedEmail }
}

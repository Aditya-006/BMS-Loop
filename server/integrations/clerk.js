// Clerk integration without the Clerk SDK (node:crypto only).
//
//   verifySessionToken()  RS256 session JWT from the Authorization header,
//                         checked against CLERK_JWT_KEY (PEM, no network call)
//                         or Clerk's JWKS; exp/nbf/azp/iss enforced.
//   fetchClerkUser()      Backend API lookup of the user's verified emails/name.
//   verifyWebhook()       Svix signature check for Clerk webhooks.
//
// Docs: https://clerk.com/docs/backend-requests/manual-jwt

import { createPublicKey, createVerify, createHmac, timingSafeEqual } from 'node:crypto'
import { HttpError } from '../http.js'

const b64urlJson = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
const jwksCache = { keys: null, fetchedAt: 0 }

export function createClerk(env = process.env) {
  const secretKey = env.CLERK_SECRET_KEY
  const apiBase = (env.CLERK_API_URL || 'https://api.clerk.com').replace(/\/$/, '')
  const authorizedParties = String(env.CLERK_AUTHORIZED_PARTIES || '').split(',').map(s => s.trim()).filter(Boolean)
  const issuer = env.CLERK_ISSUER || null
  const pemKey = env.CLERK_JWT_KEY ? createPublicKey(env.CLERK_JWT_KEY.replace(/\\n/g, '\n')) : null
  const configured = Boolean(pemKey || secretKey)

  async function keyFor(kid) {
    if (pemKey) return pemKey
    if (!secretKey) throw new HttpError(503, 'Sign-in is not configured on the server.')
    if (!jwksCache.keys || Date.now() - jwksCache.fetchedAt > 3600000 || !jwksCache.keys.some(k => k.kid === kid)) {
      const response = await fetch(`${apiBase}/v1/jwks`, { headers: { authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(5000) })
        .catch(() => { throw new HttpError(503, 'The sign-in service could not be reached. Try again shortly.') })
      if (!response.ok) throw new HttpError(503, 'Could not load sign-in keys.')
      jwksCache.keys = (await response.json()).keys || []
      jwksCache.fetchedAt = Date.now()
    }
    const jwk = jwksCache.keys.find(k => k.kid === kid)
    if (!jwk) throw new HttpError(401, 'Session token signed with an unknown key.')
    return createPublicKey({ key: jwk, format: 'jwk' })
  }

  async function verifySessionToken(token) {
    const parts = String(token || '').split('.')
    if (parts.length !== 3) throw new HttpError(401, 'Invalid session token.')
    let header
    let claims
    try { header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]) } catch { throw new HttpError(401, 'Invalid session token.') }
    if (header.alg !== 'RS256') throw new HttpError(401, 'Unexpected session token algorithm.')
    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${parts[0]}.${parts[1]}`)
    if (!verifier.verify(await keyFor(header.kid), Buffer.from(parts[2], 'base64url'))) throw new HttpError(401, 'Invalid session token signature.')
    const nowSec = Math.floor(Date.now() / 1000)
    const skew = 5
    if (typeof claims.exp !== 'number' || claims.exp < nowSec - skew) throw new HttpError(401, 'Session expired. Sign in again.')
    if (typeof claims.nbf === 'number' && claims.nbf > nowSec + skew) throw new HttpError(401, 'Session token not yet valid.')
    // azp is the site the token was issued for. Production must list its sites in
    // CLERK_AUTHORIZED_PARTIES; then a token without azp, or for another site, is refused.
    if (!authorizedParties.length && env.VERCEL_ENV === 'production') throw new HttpError(503, 'Sign-in is not fully configured on the server (CLERK_AUTHORIZED_PARTIES).')
    if (authorizedParties.length && (!claims.azp || !authorizedParties.includes(claims.azp))) throw new HttpError(401, 'Session token issued for another site.')
    if (issuer && claims.iss !== issuer) throw new HttpError(401, 'Session token from an unexpected issuer.')
    if (claims.sts === 'pending') throw new HttpError(401, 'Session is not active yet.')
    if (!claims.sub) throw new HttpError(401, 'Session token has no user.')
    return { userId: claims.sub, sessionId: claims.sid || null }
  }

  // Returns the profile Clerk holds, including whether the primary email is verified.
  async function fetchClerkUser(userId) {
    if (!secretKey) throw new HttpError(503, 'CLERK_SECRET_KEY is not configured.')
    const response = await fetch(`${apiBase}/v1/users/${encodeURIComponent(userId)}`, { headers: { authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(8000) })
      .catch(() => { throw new HttpError(503, 'The sign-in service could not be reached. Try again shortly.') })
    if (response.status === 404) throw new HttpError(401, 'Account not found.')
    if (!response.ok) throw new HttpError(502, 'Could not load the account from the sign-in provider.')
    return normalizeClerkUser(await response.json())
  }

  // Svix-signed webhooks: https://docs.svix.com/receiving/verifying-payloads/how-manual
  function verifyWebhook(headers, rawBody) {
    const secret = env.CLERK_WEBHOOK_SECRET
    if (!secret) throw new HttpError(503, 'Webhook secret is not configured.')
    const id = headers['svix-id']
    const timestamp = headers['svix-timestamp']
    const signatures = String(headers['svix-signature'] || '')
    if (!id || !timestamp || !signatures) throw new HttpError(400, 'Missing webhook signature headers.')
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new HttpError(400, 'Webhook timestamp is too old.')
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
    const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest()
    const ok = signatures.split(' ').some(entry => {
      const [version, value] = entry.split(',')
      if (version !== 'v1' || !value) return false
      const given = Buffer.from(value, 'base64')
      return given.length === expected.length && timingSafeEqual(given, expected)
    })
    if (!ok) throw new HttpError(401, 'Invalid webhook signature.')
    return JSON.parse(rawBody)
  }

  return { configured, verifySessionToken, fetchClerkUser, verifyWebhook }
}

export function normalizeClerkUser(u) {
  const primary = (u.email_addresses || []).find(e => e.id === u.primary_email_address_id)
  return {
    authId: u.id,
    email: primary?.email_address?.toLowerCase() || null,
    emailVerified: primary?.verification?.status === 'verified',
    name: [u.first_name, u.last_name].filter(Boolean).join(' ').trim(),
    imageUrl: u.image_url || null,
    banned: Boolean(u.banned || u.locked),
  }
}

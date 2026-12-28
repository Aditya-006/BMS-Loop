// Smoke test for a deployed BMS Loop (staging or production), from the outside.
// Read-only apart from the cleanup cron call (which only deletes abandoned uploads).
//
//   npm run smoke:staging -- https://your-staging.vercel.app
//   VERCEL_BYPASS=<token> npm run smoke:staging -- <url>   if Deployment Protection is on
//   CRON_SECRET from .env (if set) is used to call the cleanup job once.
//
// Checks: SPA routing, /api routing, health and configuration flags, security
// headers, authentication required, origin check, webhook signature required,
// cron secret required, error format, and that no server secret from .env
// appears in the JavaScript sent to browsers.

import { loadEnv } from '../server/config.js'

const env = loadEnv()
const base = (process.argv[2] || process.env.STAGING_URL || '').replace(/\/$/, '')
if (!/^https?:\/\//.test(base)) { console.error('Usage: npm run smoke:staging -- https://your-deployment.vercel.app'); process.exit(2) }
const bypass = process.env.VERCEL_BYPASS ? { 'x-vercel-protection-bypass': process.env.VERCEL_BYPASS } : {}
let pass = 0, fail = 0
const ok = (label, detail = '') => { pass += 1; console.log(`  \x1b[32m✔\x1b[0m ${label}${detail ? `  \x1b[2m${detail}\x1b[0m` : ''}`) }
const bad = (label, detail = '') => { fail += 1; console.log(`  \x1b[31m✖ ${label}\x1b[0m  ${detail}`) }
const get = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init, headers: { ...bypass, ...(init.headers || {}) } })
async function expect(label, path, init, test) {
  try { const r = await get(path, init); const body = await r.text(); const why = test(r, body); why === true ? ok(label, `HTTP ${r.status}`) : bad(label, `HTTP ${r.status} ${why || ''} ${body.slice(0, 120)}`) } catch (e) { bad(label, e.message) }
}
const json = body => { try { return JSON.parse(body) } catch { return null } }

console.log(`\nSmoke test: ${base}\n`)
const first = await get('/')
if (first.status === 401 && /vercel/i.test(first.headers.get('server') || '')) {
  console.error('Vercel Deployment Protection is on. Create a "Protection Bypass for Automation" secret in Vercel and run with VERCEL_BYPASS=<secret>.')
  process.exit(2)
}
await expect('Home page is served', '/', {}, (r, b) => r.status === 200 && /<div id="root">/.test(b) || 'not the app page')
await expect('Client-side routes fall back to the app (SPA)', '/dashboard/some/page', {}, (r, b) => r.status === 200 && /<div id="root">/.test(b) || 'no SPA fallback')
await expect('Security headers are set', '/', {}, r => ['x-content-type-options', 'x-frame-options', 'referrer-policy'].every(h => r.headers.get(h)) || 'missing nosniff / frame / referrer headers')
await expect('Health check: database connected and services configured', '/api/health', {}, (r, b) => {
  const h = json(b); if (r.status !== 200 || !h) return 'no JSON'
  const off = [!h.database?.ok && 'database', !h.auth?.configured && 'Clerk', !h.auth?.authorizedParties && 'CLERK_AUTHORIZED_PARTIES', !h.auth?.webhook && 'CLERK_WEBHOOK_SECRET', !h.storage?.configured && 'Cloudinary', !h.ai?.configured && 'ANTHROPIC_API_KEY', !h.cron?.configured && 'CRON_SECRET'].filter(Boolean)
  return off.length ? `not ready: ${off.join(', ')}` : true
})
await expect('API requires sign-in', '/api/me', {}, (r, b) => r.status === 401 && json(b)?.error ? true : 'expected 401 JSON')
await expect('A forged session token is refused', '/api/me', { headers: { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyX3gifQ.c2ln' } }, r => r.status === 401 || 'expected 401')
await expect('Admin API requires sign-in', '/api/admin/listings?tab=pending', {}, r => r.status === 401 || 'expected 401')
await expect('Requests from another site are refused', '/api/listings', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' }, r => r.status === 403 || 'expected 403 (origin check)')
await expect('Clerk webhook requires a valid signature', '/api/webhooks/clerk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"type":"user.deleted","data":{"id":"user_x"}}' }, r => r.status === 400 || 'expected 400')
await expect('Cleanup job requires the cron secret', '/api/cron/cleanup-images', {}, r => r.status === 401 || 'expected 401')
if (env.CRON_SECRET) await expect('Cleanup job runs with the cron secret', '/api/cron/cleanup-images', { headers: { authorization: `Bearer ${env.CRON_SECRET}` } }, (r, b) => r.status === 200 && json(b) ? true : 'expected 200 JSON')
await expect('Unknown API routes return a JSON 404', '/api/does-not-exist', {}, (r, b) => r.status === 404 && json(b)?.error ? true : 'expected 404 JSON')

// No server secret may reach the browser.
try {
  const html = await (await get('/')).text()
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1])
  const code = (await Promise.all(scripts.map(s => get(s.startsWith('http') ? new URL(s).pathname : s).then(r => r.text())))).join('\n')
  const secrets = ['MONGODB_URI', 'CLERK_SECRET_KEY', 'CLERK_WEBHOOK_SECRET', 'CLOUDINARY_API_SECRET', 'ANTHROPIC_API_KEY', 'CRON_SECRET'].filter(k => env[k] && env[k].length >= 8 && code.includes(env[k]))
  const patterns = [/sk_(live|test)_[A-Za-z0-9]{10,}/, /mongodb(\+srv)?:\/\/[^\s"']+:[^\s"']+@/, /whsec_[A-Za-z0-9+/=]{10,}/, /sk-ant-[A-Za-z0-9_-]{10,}/].filter(p => p.test(code))
  if (secrets.length || patterns.length) bad('No server secrets in the browser bundle', `found: ${[...secrets, ...patterns.map(String)].join(', ')}`)
  else ok('No server secrets in the browser bundle', `${scripts.length} script(s), ${(code.length / 1024).toFixed(0)} KB checked${Object.keys(env).length ? ' against your .env values' : ''}`)
  if (env.VITE_CLERK_PUBLISHABLE_KEY && !code.includes(env.VITE_CLERK_PUBLISHABLE_KEY)) bad('Bundle uses this Clerk publishable key', 'the deployed site was built with a different VITE_CLERK_PUBLISHABLE_KEY (set it in Vercel and redeploy)')
} catch (e) { bad('No server secrets in the browser bundle', e.message) }

console.log(`\n${pass} passed, ${fail} failed`)
console.log('Next: sign in on the site with a college email, create a listing with a photo, and moderate it with an admin account (docs/DEPLOYMENT.md, "Staging test").')
process.exitCode = fail ? 1 : 0

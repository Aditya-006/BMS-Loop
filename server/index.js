// Local development server: the same handler as the Vercel Function.
//   npm run server   (reads .env; needs MONGODB_URI, Clerk and Cloudinary keys)
import { createServer } from 'node:http'
import { loadEnv } from './config.js'
import { getApp } from './runtime.js'

const env = loadEnv()
const port = Number(env.API_PORT || env.VERIFIER_PORT) || 8787
const app = getApp()
createServer((req, res) => app.handle(req, res)).listen(port, '127.0.0.1', async () => {
  console.log(`BMS Loop API on http://127.0.0.1:${port}`)
  const missing = ['MONGODB_URI', 'CLERK_SECRET_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'].filter(k => !env[k])
  if (missing.length) console.log(`Missing configuration: ${missing.join(', ')} (see .env.example)`)
  try { await app.repo.ping(); console.log('MongoDB: connected') } catch (error) { console.log(`MongoDB: not reachable (${error.message})`) }
})

// Vercel Function: every /api/* request is rewritten here (see vercel.json).
import { getApp } from '../server/runtime.js'

export default async function handler(req, res) {
  await getApp().handle(req, res)
}

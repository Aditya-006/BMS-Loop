// Runs the real image verification stage on photos you choose, so you can see
// how the configured vision model performs before relying on it.
//
//   npm run check:images -- --title "Engineering Mathematics textbook" --image ./photo.jpg --image https://.../x.jpg
//   npm run check:images -- --title "..." --description "..." --category "Books & notes" --image ...
//
// Needs ANTHROPIC_API_KEY in .env. Each photo costs one vision call plus one
// comparison call.

import { readFileSync } from 'node:fs'
import { loadEnv, loadPolicy } from '../config.js'
import { createAnthropicClient } from '../pipeline/anthropicClient.js'
import { createImageVerifier } from '../pipeline/imageVerification.js'
import { normalizeListing } from '../pipeline/normalize.js'
const sniffImageType = b => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.subarray(1, 4).toString() === 'PNG' ? 'image/png' : b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null)

const args = process.argv.slice(2)
const values = flag => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []))
const env = loadEnv()
if (!env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY in .env first.'); process.exit(1) }
const title = values('--title')[0]
const images = values('--image')
if (!title || !images.length) { console.error('Usage: npm run check:images -- --title "..." --image <file-or-https-url> [--image ...]'); process.exit(1) }

const inputs = images.map(ref => {
  if (/^https:\/\//.test(ref)) return ref
  const bytes = readFileSync(ref)
  const type = sniffImageType(bytes)
  if (!type) throw new Error(`${ref} is not a JPEG/PNG/WebP/GIF image`)
  return { src: `data:${type};base64,${bytes.toString('base64')}`, ref }
})
const { listing } = normalizeListing({ title, description: values('--description')[0] || '', category: values('--category')[0] || '', images: inputs })
const verifier = createImageVerifier(env, loadPolicy(), { client: createAnthropicClient(env) })
const result = await verifier.verify(listing)
console.log(JSON.stringify({ image_assessment: result.image_assessment, detected_objects: result.detected_objects, expected_product: result.expected_product, matches_listing: result.matches_listing, prohibited_item_detected: result.prohibited_item_detected, reason: result.reason, images: result.images.map(i => ({ index: i.index, ref: i.ref, assessment: i.assessment, primary_object: i.primary_object, quality: i.quality, photo_type: i.photo_type, prohibited_items: i.prohibited_items, reason: i.reason })) }, null, 2))

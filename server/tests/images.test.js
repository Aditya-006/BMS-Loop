// Image verification scenarios. The model provider is a scripted mock, so these
// tests check the stage's request handling, aggregation and decision rules,
// not the recognition quality of a real vision model.

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { loadPolicy, ROOT_DIR } from '../config.js'
import { createPipeline } from '../pipeline/index.js'
import { startMockProvider } from './mockProvider.js'

const config = loadPolicy()
config.textModel.enabled = false
const U = name => `https://img.test/${name}.jpg`
const mock = await startMockProvider({
  images: {
    [U('book')]: { primary_object: 'a hardcover mathematics textbook', verdict: 'MATCH' },
    [U('book-back')]: { primary_object: 'the back cover of a textbook', verdict: 'MATCH' },
    [U('vape')]: { primary_object: 'a vape pen', detected_objects: ['charging cable'], verdict: 'MISMATCH', prohibited_items: [{ category: 'tobacco', item: 'vape pen', certainty: 'clear' }] },
    [U('shoes')]: { primary_object: 'a pair of running shoes', verdict: 'MISMATCH' },
    [U('blurry')]: { primary_object: 'unclear', usable: false, quality: 'blurry', verdict: 'UNCERTAIN' },
    [U('clutter')]: { primary_object: 'a desk with many objects', quality: 'cluttered', verdict: 'UNCERTAIN' },
    [U('maybe-vape')]: { primary_object: 'a small black device', verdict: 'MATCH', prohibited_items: [{ category: 'tobacco', item: 'possibly a vape', certainty: 'possible' }] },
    [U('id-card')]: { primary_object: 'a college identity card', verdict: 'MISMATCH', prohibited_items: [{ category: 'privacy_and_security', item: 'student ID card', certainty: 'clear' }] },
    [U('stock')]: { primary_object: 'a hardcover mathematics textbook (catalogue image)', photo_type: 'stock_or_catalogue', verdict: 'MATCH' },
    [U('fail')]: { primary_object: 'n/a', fail: true },
    [U('ecig-unflagged')]: { primary_object: 'an e-cigarette', verdict: 'MISMATCH' },
    [U('whisky')]: { primary_object: 'a bottle of whisky', verdict: 'MISMATCH', prohibited_items: [{ category: 'alcohol', item: 'whisky bottle', certainty: 'clear' }] },
  },
})
after(() => mock.close())

const textbook = { title: 'Engineering Mathematics textbook - B.S. Grewal', category: 'Books & notes', price: 350, originalPrice: 795, condition: 'Good', description: 'Original 44th edition, bought new last year. A few pencil annotations in the first three chapters, no missing pages.' }
const pipeline = createPipeline({ config, env: mock.env(), rootDir: ROOT_DIR })
const run = (photos, listing = textbook, p = pipeline) => p.verify({ ...listing, images: photos.map(U) })

test('MATCH: textbook photo for a textbook listing is Allowed', async () => {
  const r = await run(['book'])
  assert.equal(r.image_verification.image_assessment, 'MATCH')
  assert.equal(r.image_verification.matches_listing, true)
  assert.equal(r.classification, 'Allowed')
})

test('spec example: textbook listing with a vape photo is Not allowed and flagged MISMATCH', async () => {
  const r = await run(['vape'])
  const iv = r.image_verification
  assert.equal(iv.image_assessment, 'MISMATCH')
  assert.deepEqual(iv.detected_objects, ['a vape pen'])
  assert.equal(iv.expected_product, textbook.title)
  assert.equal(iv.matches_listing, false)
  assert.equal(iv.prohibited_item_detected, true)
  assert.equal(r.classification, 'Not allowed')
  assert.ok(r.risk_flags.includes('prohibited_item_in_image'))
  assert.match(r.reason, /vape/i)
})

test('the recogniser is never shown the seller\'s title or description', async () => {
  const before = mock.calls.length
  await run(['vape'])
  const recognition = mock.calls.slice(before).filter(c => c.tool === 'record_image_observation')
  assert.equal(recognition.length, 1)
  const sent = JSON.stringify(recognition[0].body)
  assert.ok(!sent.includes('Grewal') && !sent.includes('Engineering Mathematics') && !sent.includes('pencil annotations'))
})

test('MISMATCH: shoes for a textbook is held for verification, not rejected', async () => {
  const r = await run(['shoes'])
  assert.equal(r.image_verification.image_assessment, 'MISMATCH')
  assert.equal(r.image_verification.prohibited_item_detected, false)
  assert.equal(r.classification, 'Requires further verification')
  assert.ok(r.risk_flags.includes('image_mismatch'))
  assert.equal(r.accuracy_assessment, 'Inconsistent')
})

test('UNCERTAIN: blurry or cluttered photos are held, never rejected', async () => {
  for (const photo of ['blurry', 'clutter']) {
    const r = await run([photo])
    assert.equal(r.image_verification.image_assessment, 'UNCERTAIN', photo)
    assert.equal(r.classification, 'Requires further verification', photo)
    assert.ok(r.risk_flags.includes('image_uncertain'))
  }
})

test('unusable photos stay UNCERTAIN even if the comparison said MATCH', async () => {
  const p = await startMockProvider({ images: { [U('x')]: { primary_object: 'unclear', usable: false, quality: 'dark', verdict: 'MATCH' } } })
  const r = await createPipeline({ config, env: p.env(), rootDir: ROOT_DIR }).verify({ ...textbook, images: [U('x')] })
  await p.close()
  assert.equal(r.image_verification.image_assessment, 'UNCERTAIN')
  assert.equal(r.classification, 'Requires further verification')
})

test('multiple photos: every photo is assessed; one wrong photo makes it MISMATCH', async () => {
  const good = await run(['book', 'book-back'])
  assert.equal(good.image_verification.images.length, 2)
  assert.equal(good.image_verification.image_assessment, 'MATCH')
  assert.equal(good.classification, 'Allowed')
  const mixed = await run(['book', 'shoes'])
  assert.equal(mixed.image_verification.image_assessment, 'MISMATCH')
  assert.match(mixed.image_verification.reason, /Image 2/)
  assert.equal(mixed.classification, 'Requires further verification')
  const hidden = await run(['book', 'book-back', 'whisky'])
  assert.equal(hidden.classification, 'Not allowed')
})

test('a prohibited item is Not allowed whatever the title says, and the text model cannot overrule it', async () => {
  const p = await startMockProvider({ images: { [U('w')]: { primary_object: 'a bottle of whisky', verdict: 'MISMATCH', prohibited_items: [{ category: 'alcohol', item: 'whisky bottle', certainty: 'clear' }] } } })
  const withText = createPipeline({ config, env: p.env({ VERIFIER_LLM: 'on' }), rootDir: ROOT_DIR })
  const r = await withText.verify({ ...textbook, images: [U('w')] })
  await p.close()
  assert.equal(r.classification, 'Not allowed')
})

test('only possible prohibited items, or non-auto-reject categories, go to a human', async () => {
  const maybe = await run(['maybe-vape'])
  assert.equal(maybe.classification, 'Requires further verification')
  assert.ok(maybe.risk_flags.includes('possible_prohibited_item_in_image'))
  const id = await run(['id-card'])
  assert.equal(id.classification, 'Requires further verification')
})

test('object names matching prohibited terms are cross-checked even if the model did not flag them', async () => {
  const r = await run(['ecig-unflagged'])
  assert.ok(r.risk_flags.includes('image_objects_match_prohibited_term'))
  assert.equal(r.classification, 'Requires further verification')
})

test('stock or catalogue photos are flagged for review', async () => {
  const r = await run(['stock'])
  assert.equal(r.image_verification.image_assessment, 'MATCH')
  assert.ok(r.risk_flags.includes('image_not_original_photo'))
  assert.equal(r.classification, 'Requires further verification')
})

test('provider failures and unreadable photos never lead to approval', async () => {
  for (const photo of ['fail', 'not-in-mock']) {
    const r = await run([photo])
    assert.equal(r.image_verification.image_assessment, 'UNCERTAIN', photo)
    assert.equal(r.classification, 'Requires further verification', photo)
    assert.ok(r.engine.degraded, photo)
  }
})

test('http (non-https) photo links are not fetched and stay UNCERTAIN', async () => {
  const r = await pipeline.verify({ ...textbook, images: ['http://img.test/book.jpg'] })
  assert.equal(r.image_verification.image_assessment, 'UNCERTAIN')
})

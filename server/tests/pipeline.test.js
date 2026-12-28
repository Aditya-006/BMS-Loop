import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadPolicy, ROOT_DIR } from '../config.js'
import { createPipeline } from '../pipeline/index.js'
import { decide, CLASSES } from '../pipeline/decision.js'
import { normalizeListing } from '../pipeline/normalize.js'
import { resolveAutoAction } from '../pipeline/automation.js'
import { startMockProvider } from './mockProvider.js'

const config = loadPolicy()
config.textModel.enabled = false
const { examples } = JSON.parse(readFileSync(new URL('./examples.json', import.meta.url), 'utf8'))

// Every example photo is scripted to MATCH its listing, so these tests isolate
// the text rules: the labels below must hold when the photos are fine.
const images = {}
for (const example of examples) for (const url of example.listing.images) images[url] ??= { primary_object: `photo for ${url}`, verdict: 'MATCH' }
const mock = await startMockProvider({ images })
after(() => mock.close())
const pipeline = createPipeline({ config, env: mock.env(), rootDir: ROOT_DIR })
const baseline = createPipeline({ config, env: {}, rootDir: ROOT_DIR })

for (const example of examples) {
  test(`${example.expected}: ${example.name}`, async () => {
    const result = await pipeline.verify({ id: example.name, ...example.listing })
    assert.equal(result.classification, example.expected, `${result.reason} [${result.risk_flags.join(', ')}]`)
    for (const flag of example.expectFlags || []) assert.ok(result.risk_flags.includes(flag), `expected flag ${flag}, got ${result.risk_flags.join(', ')}`)
    assert.ok(CLASSES.includes(result.classification))
    assert.ok(result.confidence >= 0 && result.confidence <= 1)
    assert.ok(result.reason.length > 10)
  })
}

test('output has the required structured fields', async () => {
  const result = await pipeline.verify(examples[0].listing)
  for (const key of ['classification', 'confidence', 'accuracy_assessment', 'reason', 'risk_flags', 'missing_information', 'recommended_action', 'image_verification']) assert.ok(key in result, key)
  for (const key of ['image_assessment', 'detected_objects', 'expected_product', 'matches_listing', 'prohibited_item_detected', 'reason']) assert.ok(key in result.image_verification, key)
  assert.equal(result.recommended_action, 'Approve')
  assert.equal(result.accuracy_assessment, 'Consistent')
})

test('without an image model, nothing with a photo can be Allowed', async () => {
  for (const example of examples.filter(e => e.expected === 'Allowed')) {
    const result = await baseline.verify(example.listing)
    assert.equal(result.classification, 'Requires further verification', example.name)
    assert.ok(result.risk_flags.includes('image_verification_unavailable'))
    assert.equal(result.image_verification.image_assessment, 'UNCERTAIN')
  }
  // Clear text violations are still rejected without a model.
  const vape = examples.find(e => e.name === 'Vape device')
  assert.equal((await baseline.verify(vape.listing)).classification, 'Not allowed')
})

test('seller identity never reaches the classifier', () => {
  const { listing } = normalizeListing({ title: 'Desk lamp', seller: 'Someone', department: 'CSE', gender: 'x', email: 'a@bmsce.ac.in' })
  assert.deepEqual(Object.keys(listing).sort(), ['category', 'condition', 'description', 'id', 'images', 'originalPrice', 'price', 'title'])
})

test('an unusual price or missing image alone never yields Not allowed', async () => {
  const result = await pipeline.verify({ title: 'Sony WH-1000XM4 headphones', category: 'Electronics', price: 50, originalPrice: 29990, condition: 'Good', description: 'Sony noise cancelling headphones, works well, selling very cheap because I need money urgently today.', images: [] })
  assert.equal(result.classification, 'Requires further verification')
})

// ---- decision fusion with a simulated text model -----------------------------
const matchImage = { performed: true, image_assessment: 'MATCH', reason: 'The photo shows a wooden table.', images: [], prohibited_items: [] }
const baseArgs = () => {
  const { listing, text } = normalizeListing({ title: 'Wooden study table', description: 'Solid wooden table with one drawer, lightly used for a year.', category: 'Furniture', price: 900, condition: 'Good', images: ['https://example.com/a.jpg'] })
  return { config, listing, text, scope: { productType: { id: 'furniture' }, treatment: 'allowed', matchedTerm: 'study table' }, signals: [], missing: [], textModel: { status: 'not_trained' }, image: matchImage }
}
const llm = extra => ({ status: 'ok', classification: 'Allowed', confidence: 0.9, reason: 'Looks fine.', violations: [], riskFlags: [], missingInformation: [], ...extra })

test('fusion: text model agreement + matching photo gives Allowed', () => {
  const result = decide({ ...baseArgs(), llm: llm() })
  assert.equal(result.classification, 'Allowed')
  assert.equal(result.accuracy_assessment, 'Consistent')
})

test('fusion: Allowed is impossible unless the photo check returned MATCH', () => {
  for (const assessment of ['MISMATCH', 'UNCERTAIN']) {
    const result = decide({ ...baseArgs(), llm: llm(), image: { ...matchImage, image_assessment: assessment } })
    assert.equal(result.classification, 'Requires further verification', assessment)
  }
})

test('fusion: text-model rejection needs grounded evidence and high confidence', () => {
  const ungrounded = decide({ ...baseArgs(), llm: llm({ classification: 'Not allowed', confidence: 0.95, violations: [{ category: 'drugs', source: 'text', evidence: 'selling narcotics' }] }) })
  assert.equal(ungrounded.classification, 'Requires further verification')
  const grounded = decide({ ...baseArgs(), llm: llm({ classification: 'Not allowed', confidence: 0.93, violations: [{ category: 'weapons', source: 'text', evidence: 'one drawer' }] }) })
  assert.equal(grounded.classification, 'Not allowed')
})

test('fusion: text rule block + confident text-model disagreement goes to a human', () => {
  const args = baseArgs()
  args.signals = [{ source: 'policy_rules', severity: 'block', code: 'prohibited_weapons', message: 'Weapons: mentions "rifle".' }]
  assert.equal(decide({ ...args, llm: llm({ confidence: 0.9 }) }).classification, 'Requires further verification')
  assert.equal(decide({ ...args, llm: { status: 'disabled' } }).classification, 'Not allowed')
})

test('fusion: the text model cannot overrule a prohibited item seen in a photo', () => {
  const args = baseArgs()
  args.signals = [{ source: 'image_verification', severity: 'block', code: 'prohibited_item_in_image', category: 'tobacco', message: 'Image 1 clearly shows a prohibited item: vape.' }]
  assert.equal(decide({ ...args, llm: llm({ confidence: 0.97 }) }).classification, 'Not allowed')
})

// ---- automatic actions --------------------------------------------------------
const pred = (classification, extra = {}) => ({ classification, confidence: 0.9, engine: {}, image_verification: { image_assessment: 'MATCH' }, ...extra })

test('automation: Allowed -> auto_approve, Not allowed -> auto_reject, uncertain -> manual_review', () => {
  assert.equal(resolveAutoAction(pred('Allowed'), config).action, 'auto_approve')
  assert.equal(resolveAutoAction(pred('Not allowed'), config).action, 'auto_reject')
  assert.equal(resolveAutoAction(pred('Requires further verification'), config).action, 'manual_review')
})

test('automation: failures and invalid results always go to manual review', () => {
  for (const bad of [null, undefined, {}, { classification: 'Approved', confidence: 0.9 }, { classification: 'Allowed' }, { classification: 'Allowed', confidence: NaN }, { classification: 'Not allowed', confidence: 'high' }]) {
    const auto = resolveAutoAction(bad, config)
    assert.equal(auto.action, 'manual_review')
    assert.equal(auto.automated, false)
  }
  for (const classification of ['Allowed', 'Not allowed']) {
    assert.equal(resolveAutoAction(pred(classification, { engine: { degraded: 'Analysis timed out' } }), config).action, 'manual_review')
  }
  assert.equal(resolveAutoAction(pred('Allowed', { image_verification: { image_assessment: 'UNCERTAIN' } }), config).action, 'manual_review')
})

test('automation: history only makes the outcome more conservative', () => {
  assert.equal(resolveAutoAction(pred('Not allowed'), config, { hasHumanDecision: true }).action, 'manual_review')
  assert.equal(resolveAutoAction(pred('Allowed'), config, { previouslyRejected: true }).action, 'manual_review')
  assert.equal(resolveAutoAction(pred('Allowed'), config, { unchangedResubmission: true }).action, 'manual_review')
  assert.equal(resolveAutoAction(pred('Not allowed'), config, { previouslyRejected: true }).action, 'auto_reject')
  assert.equal(resolveAutoAction(pred('Allowed'), config, { afterChangesRequested: true }).action, 'auto_approve')
  const strict = { ...config, automation: { ...config.automation, autoApproveAfterChangesRequested: false } }
  assert.equal(resolveAutoAction(pred('Allowed'), strict, { afterChangesRequested: true }).action, 'manual_review')
  const off = { ...config, automation: { autoApproveAllowed: false, autoRejectNotAllowed: false } }
  assert.equal(resolveAutoAction(pred('Allowed'), off).action, 'manual_review')
  assert.equal(resolveAutoAction(pred('Not allowed'), off).action, 'manual_review')
})

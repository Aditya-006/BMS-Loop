// Listing verification pipeline: orchestrates the stages and returns the
// structured prediction that is stored with the listing.

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { normalizeListing, listingSnapshot } from './normalize.js'
import { compilePolicy, runPolicyRules } from './policyRules.js'
import { compileProductTypes, detectScope } from './scope.js'
import { checkCompleteness } from './completeness.js'
import { detectAnomalies } from './anomaly.js'
import { createAnthropicClient } from './anthropicClient.js'
import { createLlmAnalyzer } from './llmAnalyzer.js'
import { createImageVerifier, imageSignals } from './imageVerification.js'
import { loadTextModel, predictProba } from './textModel.js'
import { decide } from './decision.js'

export function createPipeline({ config, env = {}, rootDir = process.cwd() }) {
  const compiledPolicy = compilePolicy(config)
  const productTypes = compileProductTypes(config)
  const client = createAnthropicClient(env)
  const llmAnalyzer = createLlmAnalyzer(env, config, { client })
  const imageVerifier = createImageVerifier(env, config, { client })
  const modelPath = config.textModel?.path ? resolve(rootDir, config.textModel.path) : null
  const textModel = config.textModel?.enabled ? loadTextModel(modelPath) : null

  function describeEngine() {
    const llm = llmAnalyzer.describe()
    const images = imageVerifier.describe()
    const anyModel = llm.enabled || images.enabled
    return {
      mode: anyModel ? 'hybrid' : 'rules-baseline',
      label: images.enabled
        ? `Hybrid: policy rules + image recognition${llm.enabled ? ' + listing-text model' : ''} (zero-shot)`
        : anyModel
          ? 'Partial: policy rules + listing-text model; image recognition OFF'
          : 'Rules baseline: no ML model active, photos not verified',
      policy_version: config.policyVersion,
      components: {
        policy_rules: { active: true },
        completeness_and_consistency: { active: true },
        anomaly_detection: { active: true },
        image_recognition: images.enabled
          ? { active: true, model: images.recognition_model, note: `Blind recognition per photo, then comparison with the listing (${images.comparison_model}).` }
          : { active: false, note: 'Not configured: set ANTHROPIC_API_KEY on the server. Until then no listing with a photo can be approved automatically.' },
        listing_text_model: { active: llm.enabled, provider: llm.provider, model: llm.model, note: llm.enabled ? llm.mode : 'Not configured.' },
        trained_text_classifier: textModel
          ? { active: true, trained_at: textModel.meta?.trained_at ?? null, examples: textModel.meta?.n_examples ?? null, synthetic: Boolean(textModel.meta?.synthetic) }
          : { active: false, note: 'Not trained: no administrator-labelled dataset yet.' },
      },
    }
  }

  // Run the policy lexicon over what the recogniser saw. A hit the model did
  // not itself flag as prohibited goes to a human; it never rejects alone.
  function crossCheckImageObjects(image) {
    const signals = []
    for (const item of image.images || []) {
      if (item.status !== 'analysed') continue
      const { text } = normalizeListing({ title: item.primary_object, description: item.detected_objects.join(', ') })
      const hits = runPolicyRules(compiledPolicy, config, text).filter(s => s.severity === 'block')
      const flagged = new Set(item.prohibited_items.map(p => p.category))
      for (const hit of hits) {
        if (flagged.has(hit.category)) continue
        signals.push({ source: 'image_verification', severity: 'review', code: 'image_objects_match_prohibited_term', category: hit.category, term: hit.term, message: `Image ${item.index} was described as "${item.primary_object}", which matches the prohibited term "${hit.term}"; a moderator should check the photo.` })
        break
      }
    }
    return signals
  }

  async function verify(input, { history = [], skipLlm = false } = {}) {
    const started = Date.now()
    const { listing, text } = normalizeListing(input)

    const ruleSignals = runPolicyRules(compiledPolicy, config, text)
    const scope = detectScope(productTypes, config, text, listing)
    const completeness = checkCompleteness(config, text, listing, scope)
    const anomalies = detectAnomalies(config, text, listing, scope, history)
    const signals = [...ruleSignals, ...scope.signals, ...completeness.signals, ...anomalies.signals]
    const missing = [...completeness.missing, ...anomalies.missing]

    // Image verification and text analysis are independent model calls.
    const [image, llm] = await Promise.all([
      skipLlm ? imageVerifier.notPerformed(listing, 'Image verification was skipped for this run.') : imageVerifier.verify(listing),
      skipLlm ? { status: 'disabled' } : llmAnalyzer.analyzeListing(listing, signals),
    ])
    if (image.no_images) image.images = []
    signals.push(...imageSignals(image, config), ...crossCheckImageObjects(image))

    const textModelResult = textModel ? { status: 'ok', probabilities: predictProba(textModel, listing) } : { status: 'not_trained' }
    const decision = decide({ config, listing, text, scope, signals, missing, llm, textModel: textModelResult, image })
    const engine = describeEngine()
    const degraded = [llm.status === 'error' ? `text analysis failed (${llm.error})` : null, image.degraded ? `image verification incomplete (${image.degraded})` : null].filter(Boolean)
    if (degraded.length) engine.degraded = `Model analysis did not complete: ${degraded.join('; ')}`

    return {
      verification_id: randomUUID(),
      listing_id: listing.id,
      analysed_at: new Date().toISOString(),
      duration_ms: Date.now() - started,
      ...decision,
      product_type: scope.productType?.id ?? (llm.status === 'ok' ? `model: ${llm.productIdentified}` : null),
      image_verification: image,
      text_model: textModelResult,
      engine,
      listing_snapshot: listingSnapshot(listing),
    }
  }

  return { verify, describeEngine, normalizeListing }
}

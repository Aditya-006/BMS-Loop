// Stage 1 - deterministic campus policy rules.
//
// Two tiers, both driven entirely by server/policy.config.json:
//   block  : high-precision phrases that describe a clearly prohibited listing
//   review : ambiguous wording that a human should look at
// Guards keep legitimate listings from being rejected: benign-phrase exceptions
// ("glue gun"), negation ("not stolen"), and book context ("Chemical Engineering
// textbook"). A guarded block hit is downgraded, never silently promoted.

import { termRegex, findSpans, overlaps, wordsBefore, excerpt, normalizeText } from './textUtils.js'

function compileRule(rule) {
  return {
    ...rule,
    matchers: [
      ...(rule.terms || []).map(term => ({ label: term, regex: termRegex(term) })),
      ...(rule.patterns || []).map(pattern => ({ label: 'pattern', regex: new RegExp(pattern, 'gi') })),
    ],
    exceptionMatchers: (rule.exceptions || []).map(term => termRegex(term)),
  }
}

export function compilePolicy(config) {
  return {
    block: config.blockRules.map(compileRule),
    review: config.reviewRules.map(compileRule),
    bookIndicators: config.bookContext.indicators.map(term => termRegex(term)),
    bookTopicCategories: new Set(config.bookContext.topicCategories),
    negations: new Set(config.negationWords.map(normalizeText)),
  }
}

function matchRule(rule, text) {
  const exceptionSpans = rule.exceptionMatchers.flatMap(regex => findSpans(text, regex))
  const hits = []
  for (const matcher of rule.matchers) {
    for (const span of findSpans(text, matcher.regex)) {
      if (exceptionSpans.some(ex => overlaps(ex, span))) continue
      if (hits.some(h => overlaps(h.span, span))) continue
      hits.push({ span, term: matcher.label === 'pattern' ? span.text : matcher.label })
    }
  }
  return hits
}

export function runPolicyRules(compiled, config, text) {
  const signals = []
  const isBookTitle = compiled.bookIndicators.some(regex => findSpans(text.title, regex).length > 0)
  const titleLength = text.title.length

  for (const rule of compiled.block) {
    const hits = matchRule(rule, text.full)
    const seen = new Set()
    for (const hit of hits) {
      if (seen.has(hit.term)) continue
      seen.add(hit.term)
      const negated = wordsBefore(text.full, hit.span.start).some(word => compiled.negations.has(word))
      const evidence = excerpt(text.full, hit.span)
      const base = { source: 'policy_rules', category: rule.category, term: hit.term, evidence }

      if (negated) {
        // "not stolen", "no fake parts": the seller is denying, not offering.
        if (rule.category === 'counterfeit_or_fraud') {
          signals.push({ ...base, severity: 'info', code: `${rule.category}_denied`, message: `Seller states the item is not "${hit.term}". This claim is not verified.` })
        } else {
          signals.push({ ...base, severity: 'review', code: `${rule.category}_mentioned_negated`, message: `"${hit.term}" (${rule.label}) is mentioned in a negated sentence; a human should confirm the context.` })
        }
        continue
      }
      if (isBookTitle && compiled.bookTopicCategories.has(rule.category)) {
        const inTitle = hit.span.start < titleLength
        signals.push({
          ...base,
          severity: inTitle ? 'info' : 'review',
          code: `${rule.category}_as_book_topic`,
          message: inTitle
            ? `"${hit.term}" appears in what looks like a book title and is treated as subject matter, not as the item for sale.`
            : `"${hit.term}" (${rule.label}) appears in the description of what looks like a book listing; confirm it is subject matter only.`,
        })
        continue
      }
      signals.push({ ...base, severity: 'block', code: `prohibited_${rule.category}`, message: `${rule.label}: the listing explicitly mentions "${hit.term}".` })
    }
  }

  const blockedSpans = signals.filter(s => s.severity === 'block').map(s => s.term)
  for (const rule of compiled.review) {
    if (rule.campusRule && config.campusRules[rule.campusRule] === 'allowed') continue
    const hits = matchRule(rule, text.full)
    if (!hits.length) continue
    if (isBookTitle && compiled.bookTopicCategories.has(rule.category) && hits.every(h => h.span.start < titleLength)) continue
    const hit = hits.find(h => !blockedSpans.some(term => term.includes(h.term) || h.term.includes(term)))
    if (!hit) continue
    signals.push({
      source: 'policy_rules', severity: 'review', category: rule.category, code: rule.code,
      term: hit.term, evidence: excerpt(text.full, hit.span), message: `${rule.message} (matched "${hit.term}")`,
    })
  }

  // Evasion check: a prohibited term that only appears after undoing l33t /
  // spaced-out spelling. This is suspicious, but not proof, so it only holds.
  if (!signals.some(s => s.severity === 'block')) {
    for (const rule of compiled.block) {
      const hits = matchRule(rule, text.deobfuscated).filter(hit => findSpans(text.full, termRegex(hit.term)).length === 0 && hit.term.length >= 4)
      if (hits.length && rule.terms?.includes(hits[0].term)) {
        signals.push({
          source: 'policy_rules', severity: 'review', category: rule.category, code: 'possibly_obfuscated_prohibited_term',
          term: hits[0].term, message: `Text may contain a disguised spelling of "${hits[0].term}" (${rule.label}).`,
        })
        break
      }
    }
  }
  return signals
}

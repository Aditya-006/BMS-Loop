// A stand-in for the model provider's Messages API, for tests only.
//
// It lets the tests exercise the real request/response code paths, the
// aggregation rules, the decision fusion and the listing workflow without an
// API key. It does NOT test how well a real vision model recognises photos:
// each "photo" is mapped to a scripted observation.
//
//   images: { [httpsUrlOrSha256OfBytes]: { primary_object, verdict, ...observation } }
//   text:   optional (requestBody) => listing-assessment tool input

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

export async function startMockProvider({ images = {}, text, resolveImage } = {}) {
  const calls = []
  const byPrimary = new Map(Object.values(images).map(s => [s.primary_object, s]))
  const lookup = key => images[key] || resolveImage?.(key) || null
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const tool = body.tool_choice?.name
    calls.push({ tool, body })
    const reply = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    const tooled = input => reply(200, { content: [{ type: 'tool_use', id: 'toolu_mock', name: tool, input }] })

    if (tool === 'record_image_observation') {
      const block = body.messages[0].content.find(b => b.type === 'image')
      const key = block.source.type === 'url' ? block.source.url : createHash('sha256').update(Buffer.from(block.source.data, 'base64')).digest('hex')
      const scenario = lookup(key)
      if (scenario) byPrimary.set(scenario.primary_object, scenario)
      if (!scenario) return reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Could not process image' } })
      if (scenario.fail) return reply(500, { type: 'error', error: { type: 'api_error', message: 'Internal error' } })
      if (scenario.delayMs) await new Promise(r => setTimeout(r, scenario.delayMs))
      return tooled({
        usable: scenario.usable ?? true, quality: scenario.quality ?? 'clear', photo_type: scenario.photo_type ?? 'real_photo',
        primary_object: scenario.primary_object, detected_objects: scenario.detected_objects ?? [], visible_text: scenario.visible_text ?? '',
        prohibited_items: scenario.prohibited_items ?? [], description: `Mock observation: ${scenario.primary_object}`,
      })
    }
    if (tool === 'record_image_listing_comparison') {
      const textBlock = body.messages[0].content.find(b => b.type === 'text').text
      const observed = JSON.parse(/<image_observations>\n([\s\S]*?)\n<\/image_observations>/.exec(textBlock)[1])
      return tooled({ images: observed.map(o => ({ index: o.index, assessment: byPrimary.get(o.primary_object)?.verdict ?? 'UNCERTAIN', reason: `Mock comparison for ${o.primary_object}` })) })
    }
    if (tool === 'record_listing_assessment') {
      return tooled(text ? text(body) : { classification: 'Allowed', confidence: 0.85, reason: 'Mock text assessment: ordinary item.', product_identified: 'item', policy_violations: [], risk_flags: [], missing_information: [] })
    }
    reply(400, { error: { message: `unknown tool ${tool}` } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  return { url, calls, close: () => new Promise(resolve => server.close(resolve)), env: (extra = {}) => ({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: url, VERIFIER_LLM: 'off', ...extra }) }
}

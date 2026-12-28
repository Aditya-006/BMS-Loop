// Minimal Messages API client shared by the model-backed stages. The API key
// is read from the server environment only and never reaches the browser.

export function createAnthropicClient(env = {}) {
  const apiKey = env.ANTHROPIC_API_KEY
  const baseUrl = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')
  const version = env.ANTHROPIC_VERSION || '2023-06-01'
  const timeoutMs = Number(env.VERIFIER_TIMEOUT_MS) || 45000

  // Sends one request that must be answered by calling `tool`, and returns the
  // tool input. Throws on HTTP errors (error.status is set), timeouts
  // (error.name === 'AbortError') and responses without the tool call.
  async function callTool({ model, system, tool, content, maxTokens = 1200 }) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': version },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, tools: [tool], tool_choice: { type: 'tool', name: tool.name }, messages: [{ role: 'user', content }] }),
        signal: controller.signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        const error = new Error(`Provider returned HTTP ${response.status}`)
        error.status = response.status
        error.detail = detail.slice(0, 300)
        throw error
      }
      const data = await response.json()
      const toolUse = (data.content || []).find(block => block.type === 'tool_use' && block.name === tool.name)
      if (!toolUse || typeof toolUse.input !== 'object') throw new Error('Provider response did not contain a structured result')
      return toolUse.input
    } finally {
      clearTimeout(timer)
    }
  }

  return { configured: Boolean(apiKey), callTool }
}

export const describeError = error => (error?.name === 'AbortError' ? 'the analysis timed out' : error?.message || 'unknown error')

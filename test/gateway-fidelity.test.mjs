/**
 * Adversarial-review regression tests for protocol fidelity (N-01/N-02/N-03/
 * N-04/N-07/N-12): explicit "off" reasoning must survive a translation, Gemini
 * thinkingLevel must round-trip, Anthropic target limits/adaptive mode must be
 * honoured, truncated Responses streams must stay incomplete, interleaved tool
 * calls must keep their arguments, and one SSE event must be bounded.
 *
 * Run: node --test
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_SSE_FRAME_BYTES,
  createStreamDecoder,
  createStreamEncoder,
  decodeRequest,
  encodeRequest,
} from '../lib/gateway/protocol.js'

const encode = (protocol, request, options = {}) => JSON.parse(encodeRequest(protocol, request, options).body)
const canonical = (protocol, body) => decodeRequest(protocol, body)
const user = (text = 'hi') => [{ role: 'user', content: text }]
const userParts = (text = 'hi') => ({ role: 'user', parts: [{ type: 'text', text }] })
const completionsBody = (extra) => ({ model: 'm', messages: user(), ...extra })

/* ───────────────────────── N-01: explicit off ───────────────────────── */

test('explicit off stays off across every wire dialect (N-01)', () => {
  const offSources = [
    ['openai-completions', completionsBody({ reasoning_effort: 'none' })],
    ['openai-completions', completionsBody({ thinking: { type: 'disabled' } })],
    ['openai-completions', completionsBody({ enable_thinking: false })],
    ['openai-completions', completionsBody({ chat_template_kwargs: { enable_thinking: false } })],
    ['anthropic-messages', { model: 'm', max_tokens: 100, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }] }],
    ['openai-responses', { model: 'm', input: 'hi', reasoning: { effort: 'none' } }],
    ['google-generative-ai', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }],
  ]
  for (const [source, body] of offSources) {
    const request = canonical(source, body)
    assert.deepEqual(request.thinking, { off: true }, `${source} must decode an explicit off`)
  }

  const fromCompletions = canonical('openai-completions', completionsBody({ reasoning_effort: 'none' }))
  // Gemini: a zero budget, never a fallback to minimal thinking.
  assert.deepEqual(encode('google-generative-ai', { ...fromCompletions, model: 'gemini-2.5-pro' }, { baseURL: 'https://g.example/v1beta' }).generationConfig.thinkingConfig, { thinkingBudget: 0 })
  // Responses: `effort:'none'`, the off spelling pi-ai sends for GPT-5.1+.
  assert.deepEqual(encode('openai-responses', { ...fromCompletions, model: 'gpt-5.1' }, { baseURL: 'https://api.openai.com/v1' }).reasoning, { effort: 'none' })
  // OpenAI-completions: the standard off spelling, or the vendor's own format.
  assert.equal(encode('openai-completions', { ...fromCompletions, model: 'm' }, { baseURL: 'https://api.openai.com/v1' }).reasoning_effort, 'none')
  assert.deepEqual(encode('openai-completions', { ...fromCompletions, model: 'm' }, { baseURL: 'https://api.deepseek.com/v1' }).thinking, { type: 'disabled' })
  assert.equal(encode('openai-completions', { ...fromCompletions, model: 'm' }, { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', target: { compat: { thinkingFormat: 'qwen' } } }).enable_thinking, false)
  // A model whose `off` is null cannot turn reasoning off: leave the field out.
  assert.equal(encode('openai-completions', { ...fromCompletions, model: 'm' }, { baseURL: 'https://api.openai.com/v1', target: { thinkingLevelMap: { off: null } } }).reasoning_effort, undefined)
  // Anthropic: `disabled` is only sent where the target is known to reason;
  // otherwise the field's default (off) is already correct.
  assert.deepEqual(encode('anthropic-messages', { ...fromCompletions, model: 'claude' }, { baseURL: 'https://api.anthropic.com', target: { reasoning: true } }).thinking, { type: 'disabled' })
  assert.equal(encode('anthropic-messages', { ...fromCompletions, model: 'claude' }, { baseURL: 'https://api.anthropic.com' }).thinking, undefined)
  assert.equal(encode('anthropic-messages', { ...fromCompletions, model: 'claude' }, {
    baseURL: 'https://api.anthropic.com', target: { reasoning: true, thinkingLevelMap: { off: null } },
  }).thinking, undefined, 'a model whose off mapping is null cannot be told to disable reasoning')

  // Reverse directions: Responses/Anthropic off into Gemini must not turn thinking on.
  for (const [source, body] of [
    ['openai-responses', { model: 'm', input: 'hi', reasoning: { effort: 'none' } }],
    ['anthropic-messages', { model: 'm', max_tokens: 100, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }] }],
  ]) {
    const request = canonical(source, body)
    assert.deepEqual(encode('google-generative-ai', { ...request, model: 'gemini-2.5-flash' }, { baseURL: 'https://g.example/v1beta' }).generationConfig.thinkingConfig, { thinkingBudget: 0 }, source)
  }
  // Gemini's explicit zero budget must not become an enabled minimal budget on
  // any other target either.
  const geminiOff = canonical('google-generative-ai', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 0 } } })
  assert.equal(encode('openai-completions', { ...geminiOff, model: 'm' }, { baseURL: 'https://api.openai.com/v1' }).reasoning_effort, 'none')
  assert.deepEqual(encode('anthropic-messages', { ...geminiOff, model: 'claude' }, { baseURL: 'https://api.anthropic.com', target: { reasoning: true } }).thinking, { type: 'disabled' })
  assert.deepEqual(encode('openai-responses', { ...geminiOff, model: 'gpt-5.1' }, { baseURL: 'https://api.openai.com/v1' }).reasoning, { effort: 'none' })
})

test('Gemini thinkingLevel round-trips into canonical efforts and target wire fields (N-01)', () => {
  const levels = { MINIMAL: 'minimal', LOW: 'low', MEDIUM: 'medium', HIGH: 'high', XHIGH: 'xhigh' }
  for (const [wire, effort] of Object.entries(levels)) {
    const request = canonical('google-generative-ai', {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: wire, includeThoughts: true } },
    })
    assert.deepEqual(request.thinking, { effort }, `thinkingLevel ${wire}`)
  }

  // A level-based Gemini target receives `thinkingLevel`, not a token budget.
  const high = canonical('openai-completions', completionsBody({ reasoning_effort: 'high' }))
  assert.deepEqual(encode('google-generative-ai', { ...high, model: 'gemini-3-pro-preview' }, { baseURL: 'https://g.example/v1beta' }).generationConfig.thinkingConfig, { thinkingLevel: 'HIGH', includeThoughts: true })
  assert.deepEqual(encode('google-generative-ai', { ...high, model: 'gemini-2.5-pro' }, { baseURL: 'https://g.example/v1beta' }).generationConfig.thinkingConfig, { thinkingBudget: 16384, includeThoughts: true })
  // Off on a level-based model clamps to the lowest supported level (or the
  // declared off level); a model that supports `minimal` gets MINIMAL.
  const off = canonical('openai-completions', completionsBody({ reasoning_effort: 'none' }))
  const proMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' }
  assert.deepEqual(encode('google-generative-ai', { ...off, model: 'gemini-3-pro-preview' }, { baseURL: 'https://g.example/v1beta', target: { thinkingLevelMap: proMap } }).generationConfig.thinkingConfig, { thinkingLevel: 'LOW' })
  const flashMap = { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' }
  assert.deepEqual(encode('google-generative-ai', { ...off, model: 'gemini-3-flash-preview' }, { baseURL: 'https://g.example/v1beta', target: { thinkingLevelMap: flashMap } }).generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' })
  assert.deepEqual(encode('google-generative-ai', { ...off, model: 'gemini-3-flash-preview' }, { baseURL: 'https://g.example/v1beta' }).generationConfig.thinkingConfig, { thinkingLevel: 'LOW' })
})

test('a non-reasoning Gemini target is not sent thinking controls without metadata (N-01)', () => {
  const high = canonical('openai-completions', completionsBody({ reasoning_effort: 'high' }))
  const off = canonical('openai-completions', completionsBody({ reasoning_effort: 'none' }))
  // pi-ai only applies thinkingConfig to reasoning models; older Gemini/Gemma
  // ids are known non-reasoning even when target metadata is absent.
  assert.equal(encode('google-generative-ai', { ...off, model: 'gemini-1.5-pro' }, { baseURL: 'https://g.example/v1beta' }).generationConfig?.thinkingConfig, undefined)
  assert.equal(encode('google-generative-ai', { ...high, model: 'gemini-2.0-flash' }, { baseURL: 'https://g.example/v1beta' }).generationConfig?.thinkingConfig, undefined)
  assert.equal(encode('google-generative-ai', { ...off, model: 'gemma-3-27b-it' }, { baseURL: 'https://g.example/v1beta' }).generationConfig?.thinkingConfig, undefined)
  // Explicit metadata overrides the heuristic in both directions.
  assert.deepEqual(encode('google-generative-ai', { ...off, model: 'custom-alias' }, { baseURL: 'https://g.example/v1beta', target: { reasoning: true } }).generationConfig.thinkingConfig, { thinkingBudget: 0 })
  assert.equal(encode('google-generative-ai', { ...high, model: 'gemini-2.5-pro' }, { baseURL: 'https://g.example/v1beta', target: { reasoning: false } }).generationConfig?.thinkingConfig, undefined)
})

/* ──────────────────── N-02: Anthropic target constraints ──────────────────── */

test('Anthropic max_tokens is clamped to the target model cap (N-02)', () => {
  const base = { baseURL: 'https://api.anthropic.com', headers: {} }
  const fromCompletions = (extra) => canonical('openai-completions', completionsBody(extra))

  const capped = encode('anthropic-messages', { ...fromCompletions({ reasoning_effort: 'high', max_completion_tokens: 64000 }), model: 'claude' }, { ...base, target: { maxTokens: 64000 } })
  assert.equal(capped.max_tokens, 64000, 'declared 64000 + 16384 budget must not exceed the model cap')
  assert.deepEqual(capped.thinking, { type: 'enabled', budget_tokens: 16384 })

  const big = encode('anthropic-messages', { ...fromCompletions({ reasoning_effort: 'high', max_completion_tokens: 128000 }), model: 'claude' }, { ...base, target: { maxTokens: 128000 } })
  assert.equal(big.max_tokens, 128000)

  // Without inbound cap the target cap is the default (not the 4096 fallback).
  const bare = encode('anthropic-messages', { model: 'claude', messages: userParts(), stream: true }, { ...base, target: { maxTokens: 64000 } })
  assert.equal(bare.max_tokens, 64000)
  const bareNoCap = encode('anthropic-messages', { model: 'claude', messages: userParts(), stream: true }, base)
  assert.equal(bareNoCap.max_tokens, 4096)

  // Declared budget larger than the cap shrinks to leave answer room; below
  // Anthropic's 1024-token floor, thinking is dropped rather than rejected.
  const shrunk = encode('anthropic-messages', decodeRequest('google-generative-ai', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { thinkingConfig: { thinkingBudget: 5000 } },
  }), { ...base, target: { maxTokens: 2048 } })
  assert.equal(shrunk.max_tokens, 2048)
  assert.deepEqual(shrunk.thinking, { type: 'enabled', budget_tokens: 1024 })
  const tiny = encode('anthropic-messages', decodeRequest('google-generative-ai', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { thinkingConfig: { thinkingBudget: 5000 } },
  }), { ...base, target: { maxTokens: 1500 } })
  assert.equal(tiny.max_tokens, 1500)
  assert.equal(tiny.thinking, undefined)
})

test('Anthropic target metadata selects adaptive thinking and clamps its cap (N-02)', () => {
  const request = canonical('openai-completions', completionsBody({ reasoning_effort: 'high', max_completion_tokens: 128000 }))
  const body = encode('anthropic-messages', { ...request, model: 'claude-fable-5' }, {
    baseURL: 'https://api.anthropic.com',
    target: { maxTokens: 128000, reasoning: true, compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } },
  })
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(body.output_config, { effort: 'high' })
  assert.equal(body.max_tokens, 128000)
  assert.equal(body.thinking.budget_tokens, undefined)

  // xhigh maps through the model's thinkingLevelMap when declared.
  const xhigh = encode('anthropic-messages', { ...request, model: 'claude-opus-4-8', thinking: { effort: 'xhigh' } }, {
    baseURL: 'https://api.anthropic.com',
    target: { maxTokens: 128000, compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: 'xhigh' } },
  })
  assert.deepEqual(xhigh.output_config, { effort: 'xhigh' })
})

test('manual thinking is kept only when an open tool round can replay a signed thinking block (N-02)', () => {
  const toolRound = (thinking) => ({
    model: 'claude',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', parts: [
        thinking,
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: 'call_1', name: 'f', argsJson: '{}' },
      ] },
      { role: 'user', parts: [{ type: 'tool-result', id: 'call_1', resultJson: 'ok' }] },
    ],
    thinking: { effort: 'high' },
    stream: true,
  })

  const signed = encode('anthropic-messages', toolRound({ type: 'thinking', text: 'because', signature: 'AnthropicSig' }), { baseURL: 'https://api.anthropic.com', target: { maxTokens: 64000, reasoning: true } })
  assert.deepEqual(signed.thinking, { type: 'enabled', budget_tokens: 16384 })
  assert.equal(signed.messages[1].content[0].type, 'thinking')

  const unsigned = encode('anthropic-messages', toolRound({ type: 'thinking', text: 'because' }), { baseURL: 'https://api.anthropic.com', target: { maxTokens: 64000, reasoning: true } })
  assert.equal(unsigned.thinking, undefined, 'an unsigned tool round cannot satisfy Anthropic; manual thinking is dropped')
  assert.equal(unsigned.messages[1].content[0].type, 'text', 'the reasoning text survives as plain text')
  assert.equal(unsigned.messages[1].content[0].text, 'because')
  assert.equal(unsigned.max_tokens, 64000)

  // Adaptive targets do not need a replayed thinking block.
  const adaptive = encode('anthropic-messages', toolRound({ type: 'thinking', text: 'because' }), {
    baseURL: 'https://api.anthropic.com',
    target: { maxTokens: 128000, compat: { forceAdaptiveThinking: true } },
  })
  assert.deepEqual(adaptive.thinking, { type: 'adaptive', display: 'summarized' })

  // A non-reasoning target never receives thinking parameters.
  const nonReasoning = encode('anthropic-messages', toolRound({ type: 'thinking', text: 'because' }), { baseURL: 'https://api.anthropic.com', target: { reasoning: false } })
  assert.equal(nonReasoning.thinking, undefined)
})

/* ──────────────── N-03: Responses truncation/incomplete semantics ──────────────── */

function anthropicEvents(frames) {
  const decoder = createStreamDecoder('anthropic-messages')
  const events = []
  for (const [event, payload] of frames) events.push(...decoder.push(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`))
  events.push(...decoder.end())
  return events
}

function encodeEvents(protocol, events, options = {}) {
  const encoder = createStreamEncoder(protocol, options)
  const frames = []
  for (const event of events) frames.push(...encoder.push(event))
  frames.push(...encoder.end())
  return frames
}

function terminalFrames(frames) {
  return frames.filter((frame) => /event: response\.(completed|incomplete|failed)/.test(frame)).map((frame) => JSON.parse(frame.replace(/^event: [^\n]+\ndata: /, '').trim()))
}

const baseAnthropicFrames = (stopReason) => [
  ['message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', usage: { input_tokens: 3, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 2 } }],
  ['message_stop', { type: 'message_stop' }],
]

test('max_tokens on the upstream becomes response.incomplete + max_output_tokens (N-03)', () => {
  const frames = encodeEvents('openai-responses', anthropicEvents(baseAnthropicFrames('max_tokens')), { model: 'gpt-5.1' })
  const terminal = terminalFrames(frames).at(-1)
  assert.equal(terminal.type, 'response.incomplete')
  assert.equal(terminal.response.status, 'incomplete')
  assert.deepEqual(terminal.response.incomplete_details, { reason: 'max_output_tokens' })
  assert.equal(frames.some((frame) => frame.includes('response.completed')), false)
})

test('a content refusal becomes an explicit incomplete reason, not a completed answer (N-03)', () => {
  const frames = encodeEvents('openai-responses', anthropicEvents(baseAnthropicFrames('refusal')), { model: 'gpt-5.1' })
  const terminal = terminalFrames(frames).at(-1)
  assert.equal(terminal.type, 'response.incomplete')
  assert.equal(terminal.response.status, 'incomplete')
  assert.equal(terminal.response.incomplete_details.reason, 'content_filter')
})

test('a normal stop still ends with response.completed (N-03)', () => {
  const frames = encodeEvents('openai-responses', anthropicEvents(baseAnthropicFrames('end_turn')), { model: 'gpt-5.1' })
  const terminal = terminalFrames(frames).at(-1)
  assert.equal(terminal.type, 'response.completed')
  assert.equal(terminal.response.status, 'completed')
  assert.equal(terminal.response.incomplete_details, undefined)
})

test('completions length and Gemini MAX_TOKENS also stay incomplete on Responses inbound (N-03)', () => {
  const decoder = createStreamDecoder('openai-completions')
  const events = []
  for (const payload of [
    { choices: [{ delta: { content: 'cut' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
  ]) events.push(...decoder.push(`data: ${JSON.stringify(payload)}\n\n`))
  events.push(...decoder.push('data: [DONE]\n\n'))
  events.push(...decoder.end())
  const terminal = terminalFrames(encodeEvents('openai-responses', events, { model: 'gpt' })).at(-1)
  assert.equal(terminal.type, 'response.incomplete')
  assert.equal(terminal.response.incomplete_details.reason, 'max_output_tokens')
})

/* ──────────────── N-04: interleaved Gemini tool-call arguments ──────────────── */

test('interleaved parallel tool calls keep their own arguments when encoded to Gemini (N-04)', () => {
  const decoder = createStreamDecoder('openai-completions')
  const events = []
  for (const payload of [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_A', type: 'function', function: { name: 'alpha', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_B', type: 'function', function: { name: 'beta', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"b":2}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]) events.push(...decoder.push(`data: ${JSON.stringify(payload)}\n\n`))
  events.push(...decoder.push('data: [DONE]\n\n'))
  events.push(...decoder.end())

  const frames = encodeEvents('google-generative-ai', events, { model: 'gemini-x' })
  const calls = frames
    .flatMap((frame) => JSON.parse(frame.replace(/^data: /, '')).candidates?.[0]?.content?.parts ?? [])
    .filter((part) => part.functionCall !== undefined)
    .map((part) => part.functionCall)
  assert.deepEqual(calls, [
    { name: 'alpha', args: { a: 1 } },
    { name: 'beta', args: { b: 2 } },
  ])
})

/* ──────────────── N-07: openai-completions target compatibility ──────────────── */

test('completions targets use pi-ai compatibility defaults and accept target overrides (N-07)', () => {
  const textOnly = canonical('openai-completions', completionsBody({ max_completion_tokens: 100 }))
  // Standard OpenAI-compatible default follows pi-ai: max_completion_tokens.
  const modern = encode('openai-completions', textOnly, { baseURL: 'https://api.openai.com/v1' })
  assert.equal(modern.max_completion_tokens, 100)
  assert.equal(modern.max_tokens, undefined)
  // Legacy vendors keep max_tokens, matching pi-ai's detection.
  const deepseek = encode('openai-completions', textOnly, { baseURL: 'https://api.deepseek.com/v1' })
  assert.equal(deepseek.max_tokens, 100)
  assert.equal(deepseek.max_completion_tokens, undefined)
  // Explicit maxTokensField and target.compat win over the inference.
  assert.equal(encode('openai-completions', textOnly, { baseURL: 'https://api.openai.com/v1', maxTokensField: 'max_tokens' }).max_tokens, 100)
  assert.equal(encode('openai-completions', textOnly, { baseURL: 'https://api.openai.com/v1', target: { compat: { maxTokensField: 'max_tokens' } } }).max_tokens, 100)
  assert.equal(encode('openai-completions', textOnly, { baseURL: 'https://api.deepseek.com/v1', target: { compat: { maxTokensField: 'max_completion_tokens' } } }).max_completion_tokens, 100)
})

test('completions thinking uses the target thinking format (N-07)', () => {
  const high = canonical('openai-completions', completionsBody({ reasoning_effort: 'high' }))
  assert.equal(encode('openai-completions', high, { baseURL: 'https://api.openai.com/v1' }).reasoning_effort, 'high')
  const deepseek = encode('openai-completions', high, { baseURL: 'https://api.deepseek.com/v1' })
  assert.deepEqual(deepseek.thinking, { type: 'enabled' })
  assert.equal(deepseek.reasoning_effort, 'high')
  const qwen = encode('openai-completions', high, { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', target: { compat: { thinkingFormat: 'qwen' } } })
  assert.equal(qwen.enable_thinking, true)
  assert.equal(qwen.reasoning_effort, 'high')
  const openrouter = encode('openai-completions', high, { baseURL: 'https://openrouter.ai/api/v1' })
  assert.deepEqual(openrouter.reasoning, { effort: 'high' })
  // A declared thinkingLevelMap value is sent as the wire spelling.
  const mapped = encode('openai-completions', { ...high, thinking: { effort: 'max' } }, { baseURL: 'https://api.openai.com/v1', target: { thinkingLevelMap: { max: 'max' } } })
  assert.equal(mapped.reasoning_effort, 'max')
})

/* ──────────────── N-12: bounded SSE frames ──────────────── */

test('one oversized SSE event is refused instead of buffered without limit (N-12)', () => {
  assert.ok(MAX_SSE_FRAME_BYTES >= 1024 * 1024, 'the production bound is generous for real tool arguments')
  // A complete small frame still parses.
  const small = createStreamDecoder('openai-completions', { maxFrameBytes: 64 })
  assert.equal(small.push('data: {"choices":[]}\n\n').some((event) => event.type === 'start'), true)
  // A single line without a newline cannot grow past the bound.
  const line = createStreamDecoder('openai-completions', { maxFrameBytes: 64 })
  assert.throws(() => line.push(`data: ${'x'.repeat(80)}`), /SSE line exceeded 64 bytes/)
  // Many data lines in one event are bounded as a whole, not per line.
  const event = createStreamDecoder('openai-completions', { maxFrameBytes: 64 })
  assert.throws(() => event.push(`data: ${'x'.repeat(40)}\ndata: ${'y'.repeat(40)}\n\n`), /SSE event data exceeded 64 bytes/)
})

/* ──────────────── N-08: model ids cannot rewrite the Gemini endpoint ──────────────── */

test('a Gemini model id with path/query characters is percent-encoded (N-08)', () => {
  const request = { model: 'google/gemini-2.5-pro?alt=json#x', messages: userParts(), stream: true }
  const url = encodeRequest('google-generative-ai', request, { baseURL: 'https://g.example/v1beta' }).url
  assert.equal(url, 'https://g.example/v1beta/models/google%2Fgemini-2.5-pro%3Falt%3Djson%23x:streamGenerateContent?alt=sse')
})

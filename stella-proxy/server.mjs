import { createHash, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID
const apiToken = process.env.CLOUDFLARE_API_TOKEN
const passphrase = process.env.PROXY_PASSPHRASE
const allowedOrigin = process.env.ALLOWED_ORIGIN || '*'
const port = Number(process.env.PORT) || 8787
const defaultVoice = process.env.EDGE_VOICE || 'en-US-AnaNeural'
// The Python edge-tts command is tried first. Set EDGE_TTS_COMMAND to its full path if it is not on the PATH.
const edgeTtsCommand = process.env.EDGE_TTS_COMMAND || 'edge-tts'

if (!accountId || !apiToken || !passphrase) {
  console.error('Set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and PROXY_PASSPHRASE.')
  process.exit(1)
}

const upstreamUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`
const maxBodyBytes = 1024 * 1024
const maxAudioBytes = 25 * 1024 * 1024
const defaultWhisperModel = process.env.WHISPER_MODEL || '@cf/openai/whisper-large-v3-turbo'
const whisperUrl = model => `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`

const models = [
  ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'meta'],
  ['@cf/meta/llama-3.1-8b-instruct', 'meta'],
  ['@cf/meta/llama-4-scout-17b-16e-instruct', 'meta'],
  ['@cf/mistralai/mistral-small-3.1-24b-instruct', 'mistralai'],
  ['@cf/google/gemma-3-12b-it', 'google'],
  ['@cf/openai/gpt-oss-120b', 'openai'],
  ['@cf/openai/gpt-oss-20b', 'openai'],
  ['@cf/openai/whisper-large-v3-turbo', 'openai'],
  // The speech model. AIRI lists speech models by looking for "tts" in the model ID.
  ['edge-tts', 'microsoft'],
].map(([id, owned_by]) => ({ id, object: 'model', owned_by }))

const edgeVoicePattern = /^[a-z]{2,3}-[A-Z]{2}-\w+Neural$/
const maxSpeechChars = 5000
const speechAttempts = 3
const speechTimeoutMs = Number(process.env.VOICE_TIMEOUT_MS) || 15000

function sha256(value) {
  return createHash('sha256').update(value).digest()
}

function isAuthorized(request) {
  const header = request.headers.authorization ?? ''
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  return timingSafeEqual(sha256(given), sha256(passphrase))
}

function setCorsHeaders(response) {
  response.setHeader('Access-Control-Allow-Origin', allowedOrigin)
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
  response.setHeader('Access-Control-Max-Age', '86400')
  response.setHeader('Vary', 'Origin')
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendError(response, status, message) {
  sendJson(response, status, { error: { message, type: 'stella_proxy_error' } })
}

async function readBuffer(request, limit = maxBodyBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit)
      throw new Error('Request body is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readBody(request) {
  return (await readBuffer(request)).toString('utf8')
}

// NOTICE:
// Workers AI can send a streamed token such as `0` as a JSON number, not a string.
// The cause is that Cloudflare parses each token as JSON before it sends the chunk.
// AIRI reads a non-string chunk as an internal signal and fails with "token.flush.settle is not a function".
// Remove this when Cloudflare always sends `content` as a string.
function toText(value) {
  if (value === null || value === undefined || typeof value === 'string')
    return value
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function fixChoiceContent(choices) {
  if (!Array.isArray(choices))
    return
  for (const choice of choices) {
    for (const part of [choice?.delta, choice?.message]) {
      if (part && 'content' in part)
        part.content = toText(part.content)
      // Tool call arguments are JSON text. Cloudflare can send them as an object.
      for (const toolCall of Array.isArray(part?.tool_calls) ? part.tool_calls : []) {
        if (toolCall?.function && 'arguments' in toolCall.function)
          toolCall.function.arguments = toText(toolCall.function.arguments)
      }
    }
  }
}

// NOTICE:
// Workers AI Llama models can write a tool call as plain text, for example {"type": "function", "name": ...}.
// The model does not use the tool call field, so the app shows the text and runs nothing.
// The proxy holds back text that starts like a call and turns it into a real tool call when it names a tool of the request.
// Remove this when Cloudflare sends tool calls in the tool call field for these models.
const toolJsonStart = /^\{\s*"(?:type|name)"\s*:/
const toolJsonCheckLength = 12

function parseToolCall(text, toolNames) {
  try {
    const value = JSON.parse(text.trim())
    const args = value?.parameters ?? value?.arguments
    if (typeof value?.name !== 'string' || !toolNames.includes(value.name) || args === null || typeof args !== 'object')
      return undefined
    return { name: value.name, arguments: JSON.stringify(args) }
  }
  catch {
    return undefined
  }
}

function createContentFixStream(toolNames = []) {
  let pending = ''
  // Text since a "{" that can start a tool call. `holding` is true when it looks like one.
  let held = ''
  let holding = false
  let template = {}
  let callCount = 0
  // NOTICE:
  // Some Workers AI models number streamed tool calls from a high or odd index.
  // The app stores each call at that index, so empty slots become null and the next request fails with a 400 error.
  // The proxy numbers the calls from 0 in the order that they start.
  // Remove this when Cloudflare always starts the index at 0.
  const callKeyByIndex = new Map()
  const callIndexByKey = new Map()
  let lastCallKey

  function renumberToolCall(call) {
    let key
    if (call.id) {
      key = `id:${call.id}`
      callKeyByIndex.set(call.index, key)
    }
    else {
      key = callKeyByIndex.get(call.index) ?? (call.index === undefined ? lastCallKey : `index:${call.index}`) ?? 'index:0'
    }
    lastCallKey = key
    if (!callIndexByKey.has(key))
      callIndexByKey.set(key, callIndexByKey.size)
    const index = callIndexByKey.get(key)
    if (index !== call.index)
      console.error(`Tool call index ${call.index} sent as ${index}.`)
    call.index = index
  }

  const chunkOf = (delta, finishReason = null) =>
    `data: ${JSON.stringify({ ...template, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`

  function release() {
    const text = held
    held = ''
    holding = false
    return text ? chunkOf({ content: text }) : ''
  }

  function recover() {
    const call = holding ? parseToolCall(held, toolNames) : undefined
    if (!call)
      return { output: release(), converted: false }
    held = ''
    holding = false
    callCount += 1
    const index = callIndexByKey.size
    callIndexByKey.set(`recovered:${callCount}`, index)
    const toolCall = { index, id: `call_${callCount}`, type: 'function', function: { name: call.name, arguments: call.arguments } }
    return { output: chunkOf({ tool_calls: [toolCall] }), converted: true }
  }

  function handleLine(line) {
    if (!line.startsWith('data:'))
      return line
    if (line.startsWith('data: [DONE]'))
      return `${held ? recover().output : ''}${line}`

    let data
    try {
      data = JSON.parse(line.slice(5))
    }
    catch {
      return line
    }
    fixChoiceContent(data?.choices)
    for (const part of Array.isArray(data?.choices) ? data.choices : []) {
      for (const call of Array.isArray(part?.delta?.tool_calls) ? part.delta.tool_calls : [])
        renumberToolCall(call)
    }
    const choice = data?.choices?.[0]
    template = { id: data.id, object: data.object, created: data.created, model: data.model }

    const content = choice?.delta?.content
    if (toolNames.length > 0 && typeof content === 'string' && content) {
      let visible = ''
      if (held) {
        held += content
      }
      else {
        const open = content.indexOf('{')
        visible = open < 0 ? content : content.slice(0, open)
        held = open < 0 ? '' : content.slice(open)
      }
      if (held && !holding && held.length >= toolJsonCheckLength) {
        if (toolJsonStart.test(held)) {
          holding = true
        }
        else {
          visible += held
          held = ''
        }
      }
      choice.delta.content = visible
    }

    let output = ''
    if (choice?.finish_reason && held) {
      const result = recover()
      output = result.output
      if (result.converted)
        choice.finish_reason = 'tool_calls'
    }
    return `${output}data: ${JSON.stringify(data)}`
  }

  return new Transform({
    transform(chunk, _encoding, done) {
      pending += chunk.toString('utf8')
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      done(null, lines.map(line => `${handleLine(line)}\n`).join(''))
    },
    flush(done) {
      done(null, `${pending ? handleLine(pending) : ''}${held ? recover().output : ''}`)
    },
  })
}

// NOTICE:
// An earlier bug saved assistant messages whose tool_calls hold null entries.
// Workers AI rejects such a history with a 400 error on every later request.
// The proxy drops the null calls, then drops the results of calls that no longer exist.
// Remove this when no saved chat can hold these messages.
function cleanMessages(messages) {
  if (!Array.isArray(messages))
    return messages
  const knownIds = new Set()
  const cleaned = []
  for (const message of messages) {
    if (Array.isArray(message?.tool_calls)) {
      const calls = message.tool_calls.filter(call => call && typeof call === 'object')
      for (const call of calls) {
        if (call.id)
          knownIds.add(call.id)
      }
      if (calls.length === 0) {
        const { tool_calls: _removed, ...rest } = message
        if (rest.content === '' || rest.content == null)
          continue
        cleaned.push(rest)
        continue
      }
      cleaned.push({ ...message, tool_calls: calls })
      continue
    }
    if (message?.role === 'tool' && !knownIds.has(message.tool_call_id))
      continue
    cleaned.push(message)
  }
  return cleaned
}

async function handleChat(request, response) {
  let payload
  try {
    payload = JSON.parse(await readBody(request))
  }
  catch {
    return sendError(response, 400, 'The request body must be JSON under 1 MB.')
  }

  // Only Workers AI models. Other model names can bill other providers through the account.
  if (typeof payload.model !== 'string' || !payload.model.startsWith('@cf/'))
    return sendError(response, 400, 'The model must be a Workers AI model, for example @cf/meta/llama-3.3-70b-instruct-fp8-fast.')

  payload.messages = cleanMessages(payload.messages)

  let upstream
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
  }
  catch {
    return sendError(response, 502, 'Cloudflare did not answer.')
  }

  response.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
    'Cache-Control': 'no-store',
  })
  if (!upstream.body)
    return response.end()

  const toolNames = Array.isArray(payload.tools) ? payload.tools.map(item => item?.function?.name).filter(name => typeof name === 'string') : []
  const source = Readable.fromWeb(upstream.body)
  const isEventStream = (upstream.headers.get('content-type') ?? '').includes('text/event-stream')
  const stream = isEventStream ? source.pipe(createContentFixStream(toolNames)) : source
  source.on('error', () => response.destroy())
  response.on('close', () => {
    source.destroy()
    stream.destroy()
  })
  stream.pipe(response)
}

function speedToRate(speed) {
  const value = Number(speed)
  if (!Number.isFinite(value) || value <= 0)
    return '+0%'
  const percent = Math.round((Math.min(Math.max(value, 0.5), 2) - 1) * 100)
  return `${percent >= 0 ? '+' : ''}${percent}%`
}

async function synthesizeOnce(EdgeTTS, text, voice, rate) {
  const tts = new EdgeTTS(text, voice, { rate, volume: '+0%', pitch: '+0Hz' })
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The voice service did not answer in time.')), speechTimeoutMs)
  })
  try {
    const result = await Promise.race([tts.synthesize(), timeout])
    return Buffer.from(await result.audio.arrayBuffer())
  }
  finally {
    clearTimeout(timer)
  }
}

// Run the Python edge-tts command. Returns undefined when the command is not installed.
async function synthesizeWithCommand(text, voice, rate) {
  const dir = await mkdtemp(join(tmpdir(), 'stella-voice-'))
  const textFile = join(dir, 'input.txt')
  const audioFile = join(dir, 'output.mp3')
  try {
    await writeFile(textFile, text, 'utf8')
    // The = form keeps a negative rate such as -20% from reading as an option.
    const args = ['--voice', voice, `--rate=${rate}`, '--file', textFile, '--write-media', audioFile]
    await new Promise((resolve, reject) => {
      execFile(edgeTtsCommand, args, { timeout: speechTimeoutMs }, (error, _stdout, stderr) => {
        if (error)
          reject(Object.assign(new Error(error.code === 'ENOENT' ? 'not installed' : (stderr.trim().split('\n').pop() || error.message)), { code: error.code }))
        else
          resolve()
      })
    })
    return await readFile(audioFile)
  }
  catch (error) {
    if (error.code === 'ENOENT')
      return undefined
    throw error
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Same request shape as the OpenAI speech API. Any voice that is not an Edge voice name uses the default voice.
async function handleSpeech(request, response) {
  let payload
  try {
    payload = JSON.parse(await readBody(request))
  }
  catch {
    return sendError(response, 400, 'The request body must be JSON under 1 MB.')
  }

  const text = typeof payload.input === 'string' ? payload.input.trim() : ''
  if (!text || text.length > maxSpeechChars)
    return sendError(response, 400, `The input must be text with 1 to ${maxSpeechChars} characters.`)

  const voice = typeof payload.voice === 'string' && edgeVoicePattern.test(payload.voice) ? payload.voice : defaultVoice
  const rate = speedToRate(payload.speed)

  // Try the Python command first. If it is not installed, use the Node package.
  let EdgeTTS
  let commandInstalled = true

  // Microsoft's voice service drops a request now and then. Try again a few times, as old Stella did.
  for (let attempt = 1; attempt <= speechAttempts; attempt++) {
    try {
      let audio = commandInstalled ? await synthesizeWithCommand(text, voice, rate) : undefined
      if (audio === undefined) {
        commandInstalled = false
        if (!EdgeTTS) {
          try {
            ({ EdgeTTS } = await import('edge-tts-universal'))
          }
          catch {
            return sendError(response, 500, 'No voice found. Install the Python edge-tts command, or run npm install in the stella-proxy folder.')
          }
        }
        audio = await synthesizeOnce(EdgeTTS, text, voice, rate)
      }
      if (audio.length > 0) {
        response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-store' })
        return response.end(audio)
      }
    }
    catch (error) {
      console.error(`Voice attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (attempt < speechAttempts)
      await new Promise(resolve => setTimeout(resolve, 300))
  }
  return sendError(response, 502, 'The voice service did not answer.')
}

// Same request shape as the OpenAI transcription API: a multipart form with a `file` field.
async function handleTranscription(request, response) {
  let form
  try {
    const body = await readBuffer(request, maxAudioBytes)
    form = await new Response(body, { headers: { 'content-type': request.headers['content-type'] ?? '' } }).formData()
  }
  catch {
    return sendError(response, 400, 'The request must be a multipart form with an audio file under 25 MB.')
  }

  const file = form.get('file')
  if (!file || typeof file === 'string' || file.size === 0)
    return sendError(response, 400, 'The form has no audio file.')

  const requestedModel = form.get('model')
  const model = typeof requestedModel === 'string' && requestedModel.startsWith('@cf/openai/whisper') ? requestedModel : defaultWhisperModel
  const language = form.get('language')
  const input = { audio: Buffer.from(await file.arrayBuffer()).toString('base64') }
  if (typeof language === 'string' && language)
    input.language = language

  let upstream
  try {
    upstream = await fetch(whisperUrl(model), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
  }
  catch {
    return sendError(response, 502, 'Cloudflare did not answer.')
  }

  const result = await upstream.json().catch(() => undefined)
  const text = result?.result?.text
  if (!upstream.ok || typeof text !== 'string') {
    const detail = result?.errors?.[0]?.message ?? `status ${upstream.status}`
    console.error(`Transcription failed: ${detail}`)
    return sendError(response, 502, `Cloudflare could not transcribe the audio: ${detail}`)
  }

  const trimmed = text.trim()
  if (form.get('response_format') === 'text') {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    return response.end(trimmed)
  }
  return sendJson(response, 200, { text: trimmed })
}

const server = createServer(async (request, response) => {
  setCorsHeaders(response)
  const { pathname } = new URL(request.url ?? '/', 'http://localhost')

  if (request.method === 'OPTIONS') {
    response.writeHead(204)
    return response.end()
  }

  // Render calls this path to check the service. A browser can call it to wake the service.
  if (request.method === 'GET' && pathname === '/healthz')
    return sendJson(response, 200, { ok: true })

  if (!isAuthorized(request))
    return sendError(response, 401, 'The passphrase is wrong.')

  if (request.method === 'GET' && pathname === '/v1/models')
    return sendJson(response, 200, { object: 'list', data: models })

  if (request.method === 'POST' && pathname === '/v1/chat/completions')
    return handleChat(request, response)

  if (request.method === 'POST' && pathname === '/v1/audio/speech')
    return handleSpeech(request, response)

  if (request.method === 'POST' && pathname === '/v1/audio/transcriptions')
    return handleTranscription(request, response)

  return sendError(response, 404, 'Not found.')
})

server.listen(port, () => console.log(`Stella proxy listens on port ${port}.`))

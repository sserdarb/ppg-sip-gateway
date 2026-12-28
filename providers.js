// providers.js — pluggable STT / TTS / LLM layer for the voice concierge.
//
// WHY: the agent used to hard-code Groq-STT → Whisper and Groq-TTS → Google,
// with a single Groq LLM model. A rate-limit or a bad Turkish transcription on
// one vendor degraded the whole call. This module turns each stage into an
// ORDERED CASCADE that is configured by env, so a provider can be added,
// re-ordered or dropped without touching the call logic.
//
// SAFE BY DEFAULT: every provider self-skips when its API key is missing, and
// the default order ends on today's providers. With no new env set, behaviour
// is byte-for-byte what it was before.
//
//   AI_STT_ORDER   default "deepgram,groq,whisper"
//   AI_TTS_ORDER   default "azure,google,piper,elevenlabs,cartesia,groq"
//
// LLM model choice (Groq): llama-3.3-70b-versatile (default, current prod),
// llama-3.1-8b-instant (router / cheap turns), qwen-2.5-72b-instruct and
// llama-3.1-70b-versatile are the alternates worth A/B-ing for Turkish
// grammar + tool-call stability. Set AI_LLM_MODEL_GROQ to switch, and
// AI_LLM_MODEL_FALLBACK for the second attempt on a 429/5xx.

const { ulawToWav, wavToUlaw, pcm16ToUlaw, resamplePcm16, ulawByteToPcm } = require('./audio')
const { piperToPhone, rmsNormalize, int16ToFloat, floatToInt16 } = require('./tone')
const { oneAl, BEYINLER, KULAKLAR, SESLER } = require('./egitim')
const WebSocket = require('ws')
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const LOG = (...a) => console.log('[providers]', ...a)

// ── keys ─────────────────────────────────────────────────────────────────────
const GROQ_API_KEY = process.env.GROQ_API_KEY || ''
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || ''
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || ''
const CARTESIA_API_KEY = process.env.CARTESIA_API_KEY || ''
const GOOGLE_TTS_KEY = process.env.GOOGLE_TTS_KEY || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || ''
const NVIDIA_KEY = process.env.NVIDIA_API_KEY || ''
const NVIDIA_URL = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
const WHISPER_URL = (process.env.WHISPER_URL || 'http://161.97.132.250:9009').replace(/\/$/, '')

// ── models ───────────────────────────────────────────────────────────────────
const GROQ_STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo'
const DEEPGRAM_MODEL = process.env.DEEPGRAM_STT_MODEL || 'nova-2'
// Groq RETIRED the llama-3.x names we used — every call came back
// "model_not_found" and the whole chain fell through on a live call. Measured
// against the current catalogue: openai/gpt-oss-120b answers in ~610ms and
// emits tool calls, -20b likewise at ~570ms; qwen3.6-27b never called a tool.
const GROQ_LLM_MODEL = process.env.AI_LLM_MODEL_GROQ || process.env.GROQ_LLM_MODEL || 'openai/gpt-oss-120b'
const GROQ_LLM_FALLBACK = process.env.AI_LLM_MODEL_FALLBACK || 'openai/gpt-oss-20b'
// Groq's TPM limit (8000) is PER MODEL; a third model gives another budget when
// the first two are rate-limited mid-call (measured 19 Nov 2026: all three answer 200).
const GROQ_LLM_FALLBACK2 = process.env.AI_LLM_MODEL_FALLBACK2 || 'qwen/qwen3.8-27b'
// NVIDIA retired llama-3.3 (410). Measured 19 Nov 2026 from inside the gateway on the real
// call prompt: the Nemotron 3 family answers in 0.6-1.2 s, calls the availability tool with
// the right dates and speaks clean Turkish — BUT only with thinking switched OFF
// (chat_template_kwargs.enable_thinking=false). With thinking on they spend the whole token
// budget on reasoning and the caller hears silence (empty content, 0.5-1 KB of reasoning).
// ultra = best date accuracy; nano-omni = fastest. Both gemma ids 404, glm/kimi/gemma-4 time out.
const NVIDIA_LLM_MODEL = process.env.AI_LLM_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b'
const NVIDIA_LLM_FALLBACK = process.env.AI_LLM_MODEL_NVIDIA2 || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_turbo_v2_5'
const CARTESIA_MODEL = process.env.CARTESIA_MODEL || 'sonic-2'

const parseOrder = (v, def) => (v || def).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
const STT_ORDER = parseOrder(process.env.AI_STT_ORDER, 'deepgram,groq,whisper')
const TTS_ORDER = parseOrder(process.env.AI_TTS_ORDER, 'azure,google,piper,elevenlabs,cartesia,groq')

/** Parse a JSON env map; `{}` on anything unparseable so a typo can't crash a call. */
function jsonEnv(name) {
  try { return JSON.parse(process.env[name] || '{}') } catch { LOG(`bad JSON in ${name} — ignored`); return {} }
}

// ═══════════════════════════════════════════════════════════════════════════
//  STT
// ═══════════════════════════════════════════════════════════════════════════

// Groq returns the language as a full English name ("Turkish"); the voice
// profiles key off the 2-letter Whisper code.
const LANG_NAME_TO_CODE = {
  turkish: 'tr', english: 'en', german: 'de', russian: 'ru', arabic: 'ar',
  french: 'fr', swedish: 'sv', dutch: 'nl', spanish: 'es', italian: 'it',
}
const toLangCode = (raw) => {
  const s = (raw || '').toLowerCase()
  return LANG_NAME_TO_CODE[s] || s.slice(0, 2)
}

/**
 * Hotel jargon and proper nouns the recogniser otherwise mangles ("Swim-up",
 * "UAI", "Pax", room names, place names). PPG ships the per-hotel list in
 * cc/route → ai.sttVocabulary; this is the always-on baseline.
 */
const BASE_VOCABULARY = [
  'Herşey Dahil', 'Ultra Herşey Dahil', 'Yarım Pansiyon', 'Tam Pansiyon', 'Oda Kahvaltı',
  'UAI', 'AI', 'HB', 'FB', 'BB', 'RO', 'Pax', 'Swim-up', 'Deluxe', 'Suit', 'Junior Suit',
  'Standart Oda', 'Aile Odası', 'Balayı Odası', 'Villa', 'Bungalov',
  'check-in', 'check-out', 'transfer', 'rezervasyon', 'konsept', 'allotment',
  'à la carte', 'açık büfe', 'aquapark', 'spa', 'hamam', 'sauna', 'resepsiyon',
]

/** Merge the baseline with the hotel's own terms; de-duped, capped for the API. */
function buildVocabulary(extra) {
  const list = [...BASE_VOCABULARY, ...(Array.isArray(extra) ? extra : [])]
    .map(s => String(s || '').trim())
    .filter(Boolean)
  return [...new Set(list)].slice(0, 120)
}

/**
 * Deepgram Nova-2 — best Turkish flexibility for hotel jargon because it takes
 * a CUSTOM VOCABULARY. nova-2 uses `keywords=term:boost`, nova-3 renamed it to
 * `keyterm`; both are supported so DEEPGRAM_STT_MODEL can move up freely.
 */
async function deepgramTranscribe(wav, { language, vocabulary }) {
  const qs = new URLSearchParams({ model: DEEPGRAM_MODEL, smart_format: 'true', punctuate: 'true' })
  if (language) qs.set('language', language)
  else qs.set('detect_language', 'true')
  const keyParam = DEEPGRAM_MODEL.startsWith('nova-3') ? 'keyterm' : 'keywords'
  const boost = process.env.DEEPGRAM_KEYWORD_BOOST || '2'
  for (const term of vocabulary) qs.append(keyParam, keyParam === 'keywords' ? `${term}:${boost}` : term)

  const r = await fetch(`https://api.deepgram.com/v1/listen?${qs}`, {
    method: 'POST',
    headers: { Authorization: `Token ${DEEPGRAM_API_KEY}`, 'Content-Type': 'audio/wav' },
    body: wav,
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`deepgram ${r.status}: ${(await r.text().catch(() => '')).slice(0, 90)}`)
  const j = await r.json()
  const alt = j?.results?.channels?.[0]?.alternatives?.[0]
  return {
    text: (alt?.transcript || '').trim(),
    language: toLangCode(j?.results?.channels?.[0]?.detected_language || language),
  }
}

/**
 * Groq whisper-large-v3-turbo — ~0.4s round trip. `language` is now PINNED
 * when known (auto-detect on 8kHz telephony audio was a documented source of
 * garbage Turkish) and the vocabulary rides in via `prompt`, which Whisper
 * uses to bias its decoder toward those spellings.
 */
async function groqTranscribe(wav, { language, vocabulary }) {
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'a.wav')
  form.append('model', GROQ_STT_MODEL)
  form.append('response_format', 'verbose_json')
  if (language) form.append('language', language)
  if (vocabulary.length) form.append('prompt', vocabulary.join(', ').slice(0, 850))
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    body: form, signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`groq stt ${r.status}: ${(await r.text().catch(() => '')).slice(0, 90)}`)
  const j = await r.json()
  return { text: (j.text || '').trim(), language: toLangCode(j.language) || language || '' }
}

/** Self-hosted faster-whisper (last resort; slow on a loaded host but always there). */
async function whisperTranscribe(wav, { language }) {
  const form = new FormData()
  form.append('audio_file', new Blob([wav], { type: 'audio/wav' }), 'a.wav')
  const qs = new URLSearchParams({ encode: 'true', task: 'transcribe', output: 'json' })
  if (language) qs.set('language', language)  // unpinned + tiny/small model = garbage Turkish
  const r = await fetch(`${WHISPER_URL}/asr?${qs}`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(30000),
  })
  if (!r.ok) throw new Error(`whisper ${r.status}`)
  const j = await r.json().catch(() => ({}))
  return { text: (j.text || '').trim(), language: toLangCode(j.language) || language || '' }
}

/**
 * Soniox gerçek zamanlı uç (belge: soniox.com/docs → WebSocket API). Yakalanmış tek cümle bir
 * seferde gönderilir, boş METİN karesi akışı bitirir, `finished` gelene kadar okunur.
 * Otel terimleri `context.terms` ile verilir; dil kendiliğinden tanınır.
 */
const SONIOX_API_KEY = process.env.SONIOX_API_KEY || ''
const SONIOX_MODEL = process.env.SONIOX_STT_MODEL || 'stt-rt-v6'
const SONIOX_URL = process.env.SONIOX_URL || 'wss://stt-rt.soniox.com/transcribe-websocket'
function sonioxTranscribe(wav, { language, vocabulary }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(SONIOX_URL, { headers: { Authorization: `Bearer ${SONIOX_API_KEY}` }, handshakeTimeout: 5000 })
    let metin = '', bitti = false
    const diller = new Map()
    const son = (hata) => {
      if (bitti) return
      bitti = true
      clearTimeout(sayac)
      try { ws.close() } catch {}
      if (hata) return reject(hata)
      const dil = [...diller].sort((a, b) => b[1] - a[1])[0]
      resolve({ text: metin.trim(), language: toLangCode(dil ? dil[0] : language) })
    }
    const sayac = setTimeout(() => son(new Error('soniox zaman aşımı')), 12000)
    ws.on('open', () => {
      ws.send(JSON.stringify({
        model: SONIOX_MODEL, audio_format: 'auto', enable_language_identification: true,
        ...(language ? { language_hints: [language] } : {}),
        context: { terms: vocabulary.slice(0, 100) },
      }))
      for (let i = 0; i < wav.length; i += 16384) ws.send(wav.subarray(i, i + 16384), { binary: true })
      ws.send('')
    })
    ws.on('message', (veri) => {
      let j
      try { j = JSON.parse(String(veri)) } catch { return }
      if (j.error_code) return son(new Error(`soniox ${j.error_code}: ${String(j.error_message || '').slice(0, 90)}`))
      for (const t of j.tokens || []) {
        if (!t.is_final || !t.text || /^<.*>$/.test(t.text)) continue
        metin += t.text
        if (t.language) diller.set(t.language, (diller.get(t.language) || 0) + t.text.length)
      }
      if (j.finished) son()
    })
    ws.on('error', (e) => son(new Error(`soniox: ${e.message}`)))
    ws.on('close', () => son(new Error('soniox bağlantısı erken kapandı')))
  })
}

const STT_IMPL = {
  soniox: { enabled: () => !!SONIOX_API_KEY, run: sonioxTranscribe },
  deepgram: { enabled: () => !!DEEPGRAM_API_KEY, run: deepgramTranscribe },
  groq: { enabled: () => !!GROQ_API_KEY, run: groqTranscribe },
  whisper: { enabled: () => !!WHISPER_URL, run: whisperTranscribe },
}

/**
 * Whisper INVENTS text when it is given silence or line noise, and it invents
 * the same things every time: the subtitle credits and sign-off phrases that
 * saturate its training data. On a live call one of these came back as
 * "Altyazı M.K." and the agent addressed the guest as "Sayın M.K." for the
 * rest of the conversation.
 *
 * These are matched against the WHOLE utterance — a caller who genuinely says
 * "teşekkürler" mid-sentence must not be silenced, only a turn that consists of
 * nothing but the artefact.
 */
const STT_HALLUCINATIONS = [
  /^alt\s*yazi/,                  // "Altyazı M.K.", "Altyazı: ..."
  /^abone ol/,                    // "Abone olmayı unutmayın"
  /izlediginiz icin tesekkur/,
  /bir sonraki (video|bolum)/,
  /kanalima abone/,
  /^subtitles? by/,
  /^thanks? for watching/,
  /^please subscribe/,
  /^amara\.org/,
  /^[.…·♪♫\-\s]+$/,               // punctuation- or music-only output
]

/**
 * Turkish-aware fold. `ı` is not a JS word character (so `\b` misfires around
 * it) and `İ` does not lowercase to `i` under the `i` flag — matching Turkish
 * with plain regexes silently fails, which is exactly how the first version of
 * this filter passed its own tests and still let "Altyazı M.K." through.
 */
function foldTurkish(s) {
  return String(s)
    .replace(/İ/g, 'i').replace(/I/g, 'ı')
    .toLowerCase()
    .replace(/[ıİ]/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u')
    .replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
}

/** True when the utterance is only a known artefact, not speech. */
function isHallucinatedTranscript(text) {
  const t = String(text || '').trim()
  if (!t) return false
  // Long utterances are real speech even if they open with a matching phrase.
  if (t.length > 60) return false
  const folded = foldTurkish(t)
  return STT_HALLUCINATIONS.some(re => re.test(folded))
}

/**
 * Transcribe one captured utterance.
 * @param {Buffer} ulawFrames  raw µ-law RTP payload
 * @param {object} opts        { language?: 'tr', vocabulary?: string[] }
 * @returns {Promise<{text:string, language:string, provider:string}>}
 */
async function transcribe(ulawFrames, opts = {}) {
  const wav = ulawToWav(ulawFrames)
  const vocabulary = buildVocabulary(opts.vocabulary)
  const language = opts.language || ''
  let lastErr = null
  for (const name of oneAl(STT_ORDER, opts.motor?.kulak)) {
    const impl = STT_IMPL[name]
    if (!impl || !impl.enabled()) continue
    try {
      const res = await impl.run(wav, { language, vocabulary })
      if (res && res.text) {
        if (isHallucinatedTranscript(res.text)) {
          LOG(`stt ${name} returned a known silence artefact — discarded: ${JSON.stringify(res.text)}`)
          return { text: '', language, provider: name }
        }
        return { ...res, provider: name }
      }
    } catch (e) {
      lastErr = e
      LOG(`stt ${name} failed: ${e.message} — next provider`)
    }
  }
  if (lastErr) LOG('stt: all providers failed, last:', lastErr.message)
  return { text: '', language, provider: 'none' }
}

// ═══════════════════════════════════════════════════════════════════════════
//  TTS
// ═══════════════════════════════════════════════════════════════════════════

// Groq Orpheus voices (terms must be accepted at console.groq.com per model).
// Keyed by the Google voice name so the existing profile list stays canonical.
const GROQ_VOICE_MAP = {
  'en-US-Wavenet-F': { model: 'canopylabs/orpheus-v1-english', voice: 'tara' },
  'en-US-Wavenet-D': { model: 'canopylabs/orpheus-v1-english', voice: 'leo' },
  'ar-XA-Wavenet-A': { model: 'canopylabs/orpheus-arabic-saudi', voice: 'nour' },
  'ar-XA-Wavenet-B': { model: 'canopylabs/orpheus-arabic-saudi', voice: 'hamdan' },
}

// ElevenLabs / Cartesia voice ids are per-account, so they come from env as a
// JSON map keyed by voice-profile id, e.g.
//   ELEVENLABS_VOICE_MAP={"female-tr":"XrExE9y...","male-tr":"pNInz6ob..."}
// A profile with no id simply falls through to the next provider — that is why
// these can be enabled for one language at a time with no risk to the others.
const ELEVEN_VOICE_MAP = jsonEnv('ELEVENLABS_VOICE_MAP')
const CARTESIA_VOICE_MAP = jsonEnv('CARTESIA_VOICE_MAP')

/**
 * ElevenLabs Turbo v2.5 — lowest latency of the premium voices and the most
 * natural Turkish. Asks for `ulaw_8000` so the bytes drop straight into the
 * RTP pacer with no resampling at all.
 */
async function elevenLabsTts(text, { profileId }) {
  const voiceId = ELEVEN_VOICE_MAP[profileId]
  if (!voiceId) throw new Error(`no ElevenLabs voice for profile ${profileId}`)
  const r = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=ulaw_8000&optimize_streaming_latency=3`,
    {
      method: 'POST',
      headers: { 'xi-api-key': ELEVENLABS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        model_id: ELEVEN_MODEL,
        voice_settings: { stability: 0.45, similarity_boost: 0.75, speed: 1.0 },
      }),
      signal: AbortSignal.timeout(15000),
    })
  if (!r.ok) throw new Error(`elevenlabs ${r.status}: ${(await r.text().catch(() => '')).slice(0, 90)}`)
  return Buffer.from(await r.arrayBuffer())   // already µ-law 8kHz
}

/** Cartesia Sonic — the latency floor; also emits µ-law 8kHz natively. */
async function cartesiaTts(text, { profileId, lang }) {
  const voiceId = CARTESIA_VOICE_MAP[profileId]
  if (!voiceId) throw new Error(`no Cartesia voice for profile ${profileId}`)
  const r = await fetch('https://api.cartesia.ai/tts/bytes', {
    method: 'POST',
    headers: {
      'X-API-Key': CARTESIA_API_KEY,
      'Cartesia-Version': process.env.CARTESIA_VERSION || '2024-11-13',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model_id: CARTESIA_MODEL,
      transcript: text,
      voice: { mode: 'id', id: voiceId },
      language: (lang || 'tr-TR').slice(0, 2),
      output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`cartesia ${r.status}: ${(await r.text().catch(() => '')).slice(0, 90)}`)
  return Buffer.from(await r.arrayBuffer())   // already µ-law 8kHz
}

/** Groq PlayAI/Orpheus — returns WAV (usually 22050Hz) which we downconvert. */
async function groqTts(text, { voiceName }) {
  const cfg = GROQ_VOICE_MAP[voiceName]
  if (!cfg) throw new Error(`no Groq voice for ${voiceName}`)
  const r = await fetch('https://api.groq.com/openai/v1/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}` },
    body: JSON.stringify({ model: cfg.model, input: text, voice: cfg.voice, response_format: 'wav' }),
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`groq tts ${r.status}: ${(await r.text().catch(() => r.statusText)).slice(0, 80)}`)
  return wavToUlaw(Buffer.from(await r.arrayBuffer()))
}

/**
 * Google Cloud TTS — the always-available floor; asks for MULAW directly.
 *
 * Chirp3-HD is Google's generative tier and sounds far less mechanical than
 * WaveNet, which is what made the agent read as robotic on the phone. It is
 * available on the existing key (30 Turkish voices) and does emit MULAW 8kHz;
 * it costs ~200ms more per sentence, which sentence-streaming hides.
 *
 * Caveat: Chirp3-HD REJECTS `pitch` ("does not support pitch parameters"), so
 * prosody tuning is limited to speakingRate.
 */
const isChirp = (v) => /-Chirp\d?-?HD-/i.test(v || '')
const SPEAKING_RATE = parseFloat(process.env.AI_TTS_SPEAKING_RATE || '1.0')

/**
 * Google Cloud TTS günlük KARAKTER sınırı. Chirp 3 HD'nin ayda ilk 1 milyon karakteri ücretsiz, sonrası $30/milyon;
 * Developer kredisi bitmişse aşım doğrudan karttan çıkar. Varsayılan 30.000/gün (≈900 bin/ay) ücretsiz kotanın altında
 * kalır; sınır dolunca bu sağlayıcı reddeder ve zincir yerel Piper'a düşer (çağrı kesilmez). Sayaç bellek içidir:
 * yeniden başlatmada o günün sayacı sıfırlanır (en kötü ihtimalle birkaç bin karakter fazla). Kapatmak: GOOGLE_TTS_DAILY_CHARS=0.
 */
const GOOGLE_TTS_DAILY_CHARS = parseInt(process.env.GOOGLE_TTS_DAILY_CHARS || '30000', 10)
let googleGun = new Date().toISOString().slice(0, 10)
let googleKullanilan = 0
/** Kadın persona (Piper'ın kadın sesi yok) yalnız Google sesi gerçekten kullanılabilirken seçilsin: anahtar var ve günlük sınırdan yeterli pay kaldı. */
function googleTtsReady(minChars = 3000) {
  if (!GOOGLE_TTS_KEY || !(GOOGLE_TTS_DAILY_CHARS > 0)) return false
  if (new Date().toISOString().slice(0, 10) !== googleGun) return true
  return GOOGLE_TTS_DAILY_CHARS - googleKullanilan > minChars
}
function googleKota(n) {
  if (!(GOOGLE_TTS_DAILY_CHARS > 0)) throw new Error('google tts kapali (GOOGLE_TTS_DAILY_CHARS=0)')
  const bugun = new Date().toISOString().slice(0, 10)
  if (bugun !== googleGun) { googleGun = bugun; googleKullanilan = 0 }
  if (googleKullanilan + n > GOOGLE_TTS_DAILY_CHARS) throw new Error(`google tts gunluk karakter siniri (${GOOGLE_TTS_DAILY_CHARS}) doldu`)
  googleKullanilan += n
}

async function googleTts(text, { lang, voiceName }) {
  // Marka okunuşları (Belconti → Belkonti …): Piper/Azure ile aynı sözlük; Türkçe dışı metne dokunmaz.
  const metin = piperOkunus(text, lang)
  googleKota(metin.length)
  const audioConfig = { audioEncoding: 'MULAW', sampleRateHertz: 8000 }
  if (SPEAKING_RATE && SPEAKING_RATE !== 1.0) audioConfig.speakingRate = SPEAKING_RATE
  // pitch is only safe on the classic voices.
  const pitch = parseFloat(process.env.AI_TTS_PITCH || '0')
  if (pitch && !isChirp(voiceName)) audioConfig.pitch = pitch

  const r = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${GOOGLE_TTS_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: { text: metin },
      voice: { languageCode: lang, name: voiceName },
      audioConfig,
    }),
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json().catch(() => ({}))
  if (!j.audioContent) throw new Error('google tts: ' + JSON.stringify(j).slice(0, 120))
  // Önceden üretilmiş cümleler ve Piper/Azure ile AYNI konuşma seviyesi (sesler arasında sıçrama olmasın).
  const ulaw = Buffer.from(j.audioContent, 'base64')
  const pcm = Buffer.allocUnsafe(ulaw.length * 2)
  for (let i = 0; i < ulaw.length; i++) pcm.writeInt16LE(ulawByteToPcm(ulaw[i]), i * 2)
  return pcm16ToUlaw(floatToInt16(rmsNormalize(int16ToFloat(pcm), 8000)))
}

/**
 * Piper — YEREL Türkçe ses (açık kaynak, sunucuda çalışır; ses verisi dışarı çıkmaz, ücretsiz).
 * 9 Kas 2026: Groq'ta Türkçe ses yok, Google TTS faturalandırması kapalı → ajan Türkçe tek kelime
 * söyleyemiyordu. Piper ham 16 bit PCM üretir (model JSON'undaki örnekleme hızında) → 8 kHz µ-law.
 */
const PIPER_BIN = process.env.PIPER_BIN || '/opt/piper/piper'
const PIPER_MODELLER = { tr: process.env.PIPER_MODEL_TR || '/opt/piper-sesler/tr_TR-dfki-medium.onnx' }
const piperHiz = new Map()
function piperModel(lang) {
  const yol = PIPER_MODELLER[(lang || 'tr-TR').slice(0, 2)]
  if (!yol || !fs.existsSync(yol)) return null
  if (!piperHiz.has(yol)) {
    let hiz = 22050
    try { hiz = JSON.parse(fs.readFileSync(`${yol}.json`, 'utf8')).audio.sample_rate || 22050 } catch {}
    piperHiz.set(yol, hiz)
  }
  return { yol, hiz: piperHiz.get(yol) }
}

// Konuşma hızı: Piper'da length_scale KÜÇÜK = DAHA HIZLI (1.0 modelin doğal hızı).
const PIPER_LENGTH_BASE = parseFloat(process.env.PIPER_LENGTH_SCALE || '0.9')
// Perde çarpanı (Edge Ahmet'e yaklaştırma, bkz. tone.js). 1.0 = kapalı. Piper length_scale*k ile üretilir
// ve çıktı örnekleme hızı*k sayılarak indirilir: perde k kat, hız eski haline döner.
const PIPER_PITCH_K = Math.max(1, parseFloat(process.env.PIPER_PITCH_K || '1.20'))
const PIPER_LENGTH_SCALE = String((PIPER_LENGTH_BASE * PIPER_PITCH_K).toFixed(4))
// İsteğe bağlı doğallık ayarları (boş = modelin kendi değeri): noise_scale ↑ daha canlı/değişken,
// noise_w ↑ daha serbest ritim. Aşırı değerlerde ses bozulur; 0.5–0.9 arası güvenli.
const PIPER_NOISE_SCALE = process.env.PIPER_NOISE_SCALE || ''
const PIPER_NOISE_W = process.env.PIPER_NOISE_W || ''

/**
 * Okunuş sözlüğü (YALNIZ Piper). Piper'ın Türkçe fonemleştiricisi yabancı yazımı Türkçe harf
 * kurallarıyla okur: "Belconti" → "Beldjonti" (c = dj), "Resort" → "Resort" (t sesli). Bu yüzden
 * adlar Türkçe harflerle, söylendiği gibi yazılır. Bulut sesleri (Google/ElevenLabs) adları kendisi
 * doğru okuduğu için onlara dokunulmaz. Ek giriş: PIPER_LEXICON_TR = JSON {"Ad":"okunuş"}.
 */
const PIPER_LEKSIKON_TR = {
  'Belconti': 'Belkonti',
  'Blue Dreams': 'Blu Drimz',
  'Resort': 'Rizort',
  'Cristal': 'Kristal',
  'Beach Club': 'Biiç Klap',
  'All Inclusive': 'Ol İnklusiv',
  'Ultra All Inclusive': 'Ultra Ol İnklusiv',
  'Wi-Fi': 'Vay Fay',
}
try { Object.assign(PIPER_LEKSIKON_TR, JSON.parse(process.env.PIPER_LEXICON_TR || '{}')) } catch { /* bozuk JSON → varsayılanlar */ }
const PIPER_LEKSIKON_SIRALI = Object.entries(PIPER_LEKSIKON_TR)
  .filter(([a, b]) => a !== b)
  .sort((x, y) => y[0].length - x[0].length) // uzun ad önce ("Ultra All Inclusive" > "All Inclusive")
  .map(([ad, okunus]) => [new RegExp(`(?<![\\p{L}])${ad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'giu'), okunus])
function piperOkunus(text, lang) {
  if ((lang || 'tr').slice(0, 2) !== 'tr') return text
  let t = text
  for (const [re, okunus] of PIPER_LEKSIKON_SIRALI) t = t.replace(re, okunus)
  return t
}

/**
 * KALICI Piper süreci: model her cümlede yeniden yüklenmez (ilk sürüm cümle başına süreç açıyordu,
 * ~0,8 sn model yükleme). --json-input ile her satırdaki {"text","output_file"} için bir wav yazılır
 * ve dosya yolu stdout'a basılır. Cümleler SIRAYLA işlenir (tek süreç); süreç ölürse bir sonraki
 * istekte yeniden başlatılır.
 */
const piperSurecler = new Map()
let piperSayac = 0
let piperZincir = Promise.resolve()
function piperSurecAl(m) {
  const var_ = piperSurecler.get(m.yol)
  if (var_ && !var_.olu) return var_
  const args = ['--model', m.yol, '--json-input', '--length_scale', PIPER_LENGTH_SCALE, '--sentence_silence', '0.1']
  if (PIPER_NOISE_SCALE) args.push('--noise_scale', PIPER_NOISE_SCALE)
  if (PIPER_NOISE_W) args.push('--noise_w', PIPER_NOISE_W)
  const p = spawn(PIPER_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const s = { p, olu: false, satir: '', is: null }
  const bitir = (hata) => {
    s.olu = true
    if (s.is) { const is = s.is; s.is = null; is.reject(hata) }
  }
  p.stdout.on('data', (d) => {
    s.satir += d
    let i
    while ((i = s.satir.indexOf('\n')) >= 0) {
      const yol = s.satir.slice(0, i).trim()
      s.satir = s.satir.slice(i + 1)
      if (yol && s.is) { const is = s.is; s.is = null; is.resolve(yol) }
    }
  })
  p.stderr.on('data', () => {}) // boru dolmasın
  p.stdin.on('error', () => {})
  p.on('error', (e) => bitir(e))
  p.on('close', (kod) => bitir(new Error(`piper süreci kapandı (çıkış ${kod})`)))
  piperSurecler.set(m.yol, s)
  return s
}
function piperUret(s, text) {
  const dosya = path.join(os.tmpdir(), `piper-${process.pid}-${++piperSayac}.wav`)
  return new Promise((resolve, reject) => {
    const zaman = setTimeout(() => { s.olu = true; s.p.kill('SIGKILL'); reject(new Error('piper 15 sn zaman aşımı')) }, 15000)
    s.is = {
      resolve: (yol) => { clearTimeout(zaman); resolve(yol || dosya) },
      reject: (e) => { clearTimeout(zaman); reject(e) },
    }
    s.p.stdin.write(JSON.stringify({ text, output_file: dosya }) + '\n')
  }).then(async (yol) => {
    try {
      let wav = await fs.promises.readFile(yol)
      if (wav.length <= 44) { await new Promise((r) => setTimeout(r, 60)); wav = await fs.promises.readFile(yol) }
      return wav
    } finally { fs.promises.unlink(yol).catch(() => {}) }
  })
}
// AI_PERSONA_RANDOM açıkken kadın persona (Elif) Piper'ın ERKEK sesiyle ASLA konuşmaz: Google kullanılamıyorsa bu sağlayıcı reddeder,
// çağıran (ai-agent) çağrıyı aynı dilde erkek persona (Emre) ile sürdürür.
const PIPER_FEMALE_BLOCK = /^(on|1|true|yes)$/i.test(process.env.AI_PERSONA_RANDOM || '')
async function piperTts(text, { lang, gender }) {
  if (gender === 'female' && PIPER_FEMALE_BLOCK) throw new Error('no Piper voice for female (kadın persona erkek sesle konuşmaz)')
  const m = piperModel(lang)
  if (!m) throw new Error(`no Piper voice for ${lang}`)
  const metin = piperOkunus(text, lang)
  const is = piperZincir.then(() => piperUret(piperSurecAl(m), metin))
  piperZincir = is.catch(() => {}) // bir hata sıradakini engellemesin
  const wav = await is
  const ham = wav.subarray(44) // piper standart 44 baytlık WAV başlığı
  if (!ham.length) throw new Error('piper boş ses')
  const cift = ham.length % 2 ? ham.subarray(0, ham.length - 1) : ham
  return pcm16ToUlaw(piperToPhone(Buffer.from(cift), m.hiz, PIPER_PITCH_K, resamplePcm16))
}
// Isınma: modeli çağrıdan ÖNCE yükle ki ilk cümle gecikmesin.
if (fs.existsSync(PIPER_BIN)) setImmediate(() => { try { const m = piperModel('tr'); if (m) piperSurecAl(m) } catch { /* ısınma başarısızsa ilk istekte yeniden denenir */ } })

/**
 * Önceden üretilmiş Edge (Ahmet) cümleleri — KARMA mod. Karşılama ve "Tabii efendim." gibi sabit cümleler
 * dağıtımdan önce Edge ile üretilip assets/edge/ altına konur (kişisel veri içermez); çağrı sırasında
 * hiçbir metin dışarı gitmez. Değişken yanıtlar Piper'dadır (tone.js ile Edge tınısına yaklaştırılmış).
 * Eşleşme: profil kimliği + birebir metin. Kapatmak: EDGE_PHRASES=off.
 */
const EDGE_DIR = path.join(__dirname, 'assets', 'edge')
const hazirCumleler = new Map() // `${profilId}\n${metin}` → Buffer (µ-law)
const hazirAnahtar = (profilId, metin) => `${profilId}\n${String(metin).trim().replace(/\s+/g, ' ')}`
if (process.env.EDGE_PHRASES !== 'off') {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(EDGE_DIR, 'manifest.json'), 'utf8'))
    for (const [profilId, cumleler] of Object.entries(manifest)) {
      for (const [metin, dosya] of Object.entries(cumleler)) {
        const f = path.join(EDGE_DIR, dosya)
        if (fs.existsSync(f)) hazirCumleler.set(hazirAnahtar(profilId, metin), fs.readFileSync(f))
      }
    }
    if (hazirCumleler.size) console.log(`[ai] hazır Edge cümleleri yüklendi: ${hazirCumleler.size}`)
  } catch { /* manifest yok → tüm cümleler normal TTS zincirinden */ }
}
function hazirCumle(text, profile) {
  const b = hazirCumleler.get(hazirAnahtar(profile.id, text))
  return b ? Buffer.from(b) : null // kopya: çağıran tampon üzerinde değişiklik yapsa da kaynak bozulmasın
}

/**
 * Azure Speech (Microsoft, RESMİ ürün) — Edge'in "Ahmet" sesiyle AYNI nöral ses ailesi.
 * Karma moddaki önceden üretilmiş Edge cümleleriyle tonu bire bir tutmak için: değişken yanıtlar da
 * aynı sesten gelir. Doğrudan 8 kHz µ-law döner (kapsülde ffmpeg gerekmez); gecikme ~0,2–0,5 sn.
 * Metin Microsoft'a gider (sahibin onayı: 2026-11-13). Bölge seçilebilir (örn. westeurope).
 * Etkinleştirme: AZURE_SPEECH_KEY + AZURE_SPEECH_REGION. Anahtar yoksa sağlayıcı kapalıdır.
 * Hata/zaman aşımı → zincirde sıradaki sağlayıcı (Piper).
 */
const AZURE_KEY = process.env.AZURE_SPEECH_KEY || ''
const AZURE_REGION = (process.env.AZURE_SPEECH_REGION || '').trim()
const AZURE_TIMEOUT_MS = parseInt(process.env.AZURE_TTS_TIMEOUT_MS || '5000', 10)
const AZURE_RATE = process.env.AZURE_TTS_RATE || '0%' // SSML prosody rate, ör. "+5%"
// dil (whisperCode) → [erkek, kadın]. Edge'deki aynı adlar; AZURE_VOICES (JSON) ile ezilir.
const AZURE_VOICES = {
  tr: ['tr-TR-AhmetNeural', 'tr-TR-EmelNeural'],
  en: ['en-US-GuyNeural', 'en-US-JennyNeural'],
  de: ['de-DE-ConradNeural', 'de-DE-KatjaNeural'],
  ru: ['ru-RU-DmitryNeural', 'ru-RU-SvetlanaNeural'],
  ar: ['ar-SA-HamedNeural', 'ar-SA-ZariyahNeural'],
  sv: ['sv-SE-MattiasNeural', 'sv-SE-SofieNeural'],
  fr: ['fr-FR-HenriNeural', 'fr-FR-DeniseNeural'],
  el: ['el-GR-NestorasNeural', 'el-GR-AthinaNeural'],
}
try { Object.assign(AZURE_VOICES, JSON.parse(process.env.AZURE_VOICES || '{}')) } catch { /* bozuk JSON → varsayılanlar */ }
const xmlKac = (s) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]))
function azureSes(lang, gender) {
  const v = AZURE_VOICES[(lang || 'tr-TR').slice(0, 2)]
  if (!v) return null
  return gender === 'female' ? v[1] : v[0]
}
async function azureTts(text, { lang, gender }) {
  const ses = azureSes(lang, gender)
  if (!ses) throw new Error(`no Azure voice for ${lang}`)
  const metin = piperOkunus(text, lang) // "Belconti" → "Belkonti" vb.: Edge'de doğrulanan aynı okunuş
  const ssml = `<speak version='1.0' xml:lang='${xmlKac(lang || 'tr-TR')}'><voice name='${ses}'>` +
    `<prosody rate='${xmlKac(AZURE_RATE)}'>${xmlKac(metin)}</prosody></voice></speak>`
  const r = await fetch(`https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': AZURE_KEY,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'raw-8khz-8bit-mono-mulaw',
      'User-Agent': 'ppg-sip-gateway',
    },
    body: ssml,
    signal: AbortSignal.timeout(AZURE_TIMEOUT_MS),
  })
  if (!r.ok) throw new Error(`azure tts ${r.status}`)
  const ulaw = Buffer.from(await r.arrayBuffer())
  if (ulaw.length < 800) throw new Error('azure boş ses')
  // Önceden üretilmiş Edge cümleleri ve Piper ile AYNI konuşma seviyesi (iki ses arasında sıçrama olmasın).
  const pcm = Buffer.allocUnsafe(ulaw.length * 2)
  for (let i = 0; i < ulaw.length; i++) pcm.writeInt16LE(ulawByteToPcm(ulaw[i]), i * 2)
  return pcm16ToUlaw(floatToInt16(rmsNormalize(int16ToFloat(pcm), 8000)))
}

const TTS_IMPL = {
  azure: { enabled: () => !!(AZURE_KEY && AZURE_REGION), run: azureTts },
  elevenlabs: { enabled: () => !!ELEVENLABS_API_KEY, run: elevenLabsTts },
  cartesia: { enabled: () => !!CARTESIA_API_KEY, run: cartesiaTts },
  groq: { enabled: () => !!GROQ_API_KEY, run: groqTts },
  piper: { enabled: () => fs.existsSync(PIPER_BIN), run: piperTts },
  google: { enabled: () => !!GOOGLE_TTS_KEY, run: googleTts },
}

/**
 * Synthesize one sentence → 8kHz µ-law bytes.
 * @param {string} text
 * @param {object} profile  { id, lang, voice }  (a voice-profile entry)
 */
async function synthesize(text, profile, motor) {
  // Otel başka bir ses seçtiyse önceden üretilmiş cümle çalınmaz: aynı çağrıda iki ayrı ses duyulurdu.
  const hazir = motor?.ses ? null : hazirCumle(text, profile)
  if (hazir) return hazir
  const ctx = { profileId: profile.id, lang: profile.lang, voiceName: profile.voice, gender: profile.gender }
  let lastErr = null
  for (const name of oneAl(TTS_ORDER, motor?.ses)) {
    const impl = TTS_IMPL[name]
    if (!impl || !impl.enabled()) continue
    try {
      const buf = await impl.run(text, ctx)
      if (buf && buf.length) return buf
    } catch (e) {
      lastErr = e
      // Missing voice-id mappings are the normal "not configured for this
      // language" path — log them quietly so they don't look like outages.
      if (!/no (ElevenLabs|Cartesia|Groq|Piper|Azure) voice/.test(e.message)) LOG(`tts ${name} failed: ${e.message} — next provider`)
    }
  }
  throw new Error(`all TTS providers failed${lastErr ? `: ${lastErr.message}` : ''}`)
}

// ═══════════════════════════════════════════════════════════════════════════
//  LLM
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Ordered chat endpoints.
 *
 * A single vendor is not enough for a phone line. Measured on the live key:
 * Groq's free tier caps `llama-3.3-70b-versatile` at 100k TOKENS PER DAY, and
 * once that is spent every call degrades — while the 8B fallback's entire
 * per-minute budget (6k tokens) is smaller than one request, so it answers 413
 * rather than helping. NVIDIA alone then times out at 20s.
 *
 * So the chain spans VENDORS, not just models: whoever still has budget answers
 * the call. All four speak the OpenAI chat API, so they share one code path.
 * Order via AI_LLM_CHAIN (default "groq,cerebras,openrouter,nvidia").
 */
const MISTRAL_KEY = process.env.MISTRAL_API_KEY || ''
const MISTRAL_MODEL = process.env.MISTRAL_LLM_MODEL || 'mistral-small-latest'
const ZHIPU_KEY = process.env.ZHIPU_API_KEY || ''
// Measured: glm-4-flash / glm-4 / glm-4-air all answer "模型不存在" on this
// account and glm-4-plus is out of balance. glm-4.5-flash is the one that works.
const ZHIPU_MODEL = process.env.ZHIPU_LLM_MODEL || 'glm-4.5-flash'
const CEREBRAS_KEY = process.env.CEREBRAS_API_KEY || ''
// Valid ids on this account (GET /v1/models): gpt-oss-120b, zai-glm-4.7,
// gemma-4-31b. Measured on the real call script: gpt-oss-120b at
// reasoning_effort=low answers in ~520ms and passes every behavioural check
// (fires the availability tool, one question per turn, no invented price);
// gemma-4-31b returned empty output and zai-glm-4.7 spent its budget reasoning.
const CEREBRAS_MODEL = process.env.CEREBRAS_LLM_MODEL || 'gpt-oss-120b'
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || ''
const OPENROUTER_MODEL = process.env.OPENROUTER_LLM_MODEL || 'meta-llama/llama-3.3-70b-instruct'

// CEREBRAS FIRST, measured rather than assumed. Groq's free tier exhausts its
// 100k tokens-per-day and then silently serves the 8B model, which on the real
// call script reads bullet lists aloud and never fires the availability tool —
// a fast wrong answer. Cerebras answers in ~520ms, passes every check, and has
// its own quota. Groq stays second (it is faster when it has budget),
// OpenRouter fourth (~2.2s and currently out of credits).
// Order chosen from MEASURED throughput + Turkish quality, not reputation.
// Every candidate PPG holds a key for was probed on the same Turkish task:
//
//   mistral-small-latest  437ms  clean   50k tokens/min, 50 req/min, NO daily cap
//   groq llama-3.3-70b    287ms  clean   12k tokens/min AND only 100k/day (~30 turns)
//   cerebras gpt-oss-120b 520ms  weak    always up, but leaks English/CJK mid-sentence
//   zhipu glm-4.5-flash  3378ms  clean   works, but 3.4s is a long silence on a call
//   openrouter           2177ms    —     402, out of credits
//   deepseek                 —      —     402, insufficient balance
//   gemini (4 keys)          —      —     429 on every key
//
// MISTRAL LEADS because a phone line needs predictable turns more than it needs
// the last 150ms: Groq is marginally faster and cleaner but 429s for most of the
// day, and a dead primary costs a wasted round trip on every single turn.
// A live call found the top TWO vendors dead at once — Mistral 402
// (subscription lapsed) and Groq 404 (the llama-3.x names were retired) — so
// every turn paid two failed round trips before reaching one that answered.
//
// Both are fixed: a new Mistral key (verified: 200, clean Turkish, tool calls,
// 50k tokens + 50 requests per minute, no daily cap) and Groq's current
// catalogue. Mistral leads on TURKISH QUALITY — gpt-oss is the model that has
// leaked English and CJK mid-sentence — with Groq right behind it at ~610ms.
// 19 Nov 2026 live test call: cerebras and openrouter answered 402 (credits), the
// NVIDIA llama-3.3 id is gone (410), mistral small 429s under the account's request
// limit — every dead entry cost a wasted round trip per turn and the chain ran dry,
// so the caller never heard a price. Default now lists only vendors measured to
// answer (groq x3 models, mistral, zhipu); the dead ones stay opt-in via AI_LLM_CHAIN.
const LLM_ORDER = parseOrder(process.env.AI_LLM_CHAIN, 'groq,nvidia,mistral,zhipu')

const GEMINI_KEY = process.env.GEMINI_API_KEY || ''
const GEMINI_LLM_MODEL = process.env.GEMINI_LLM_MODEL || 'gemini-3.5-flash-lite'
const OPENAI_KEY = process.env.OPENAI_API_KEY || ''
const OPENAI_LLM_MODEL = process.env.OPENAI_LLM_MODEL || 'gpt-6-luna'

function llmChain(motor) {
  const byVendor = {
    groq: () => {
      if (!GROQ_API_KEY) return []
      const url = 'https://api.groq.com/openai/v1/chat/completions'
      // gpt-oss are reasoning models: without this they spend the whole token
      // budget thinking and the caller hears silence.
      const effort = (m) => (/gpt-oss/.test(m) ? 'low' : undefined)
      const out = [{
        name: `groq:${GROQ_LLM_MODEL}`, url, key: GROQ_API_KEY,
        model: GROQ_LLM_MODEL, reasoningEffort: effort(GROQ_LLM_MODEL),
      }]
      if (GROQ_LLM_FALLBACK && GROQ_LLM_FALLBACK !== GROQ_LLM_MODEL) {
        out.push({
          name: `groq:${GROQ_LLM_FALLBACK}`, url, key: GROQ_API_KEY,
          model: GROQ_LLM_FALLBACK, reasoningEffort: effort(GROQ_LLM_FALLBACK),
        })
      }
      if (GROQ_LLM_FALLBACK2 && ![GROQ_LLM_MODEL, GROQ_LLM_FALLBACK].includes(GROQ_LLM_FALLBACK2)) {
        out.push({
          name: `groq:${GROQ_LLM_FALLBACK2}`, url, key: GROQ_API_KEY,
          model: GROQ_LLM_FALLBACK2, reasoningEffort: effort(GROQ_LLM_FALLBACK2),
        })
      }
      return out
    },
    // Cerebras is the latency star (~2000 tok/s) — a good primary for voice.
    // NOTE: its gpt-oss / glm models are REASONING models: they stream
    // `delta.reasoning` before any `delta.content`, so a 160-token budget is
    // spent thinking and the caller hears nothing. Reasoning is wrong for a
    // phone turn anyway (latency), so `reasoning_effort: low` is sent and a
    // non-reasoning model is the default.
    cerebras: () => CEREBRAS_KEY ? [{
      name: `cerebras:${CEREBRAS_MODEL}`,
      url: 'https://api.cerebras.ai/v1/chat/completions',
      key: CEREBRAS_KEY, model: CEREBRAS_MODEL, reasoningEffort: 'low',
    }] : [],
    // The workhorse: 50k tokens AND 50 requests per minute with no daily cap
    // (measured from its own rate-limit headers), clean Turkish, ~440ms. That
    // combination is what a phone line actually needs — Groq is faster and
    // marginally cleaner but runs out after ~30 turns a day.
    mistral: () => MISTRAL_KEY ? [{
      name: `mistral:${MISTRAL_MODEL}`,
      url: 'https://api.mistral.ai/v1/chat/completions',
      key: MISTRAL_KEY, model: MISTRAL_MODEL,
    }] : [],
    openrouter: () => OPENROUTER_KEY ? [{
      name: `openrouter:${OPENROUTER_MODEL}`,
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: OPENROUTER_KEY, model: OPENROUTER_MODEL,
    }] : [],
    // Last resort — works, but ~3.4s is a long silence on a call.
    zhipu: () => ZHIPU_KEY ? [{
      name: `zhipu:${ZHIPU_MODEL}`,
      url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      key: ZHIPU_KEY, model: ZHIPU_MODEL,
    }] : [],
    // Google'ın OpenAI uyumlu ucu; ceza katsayıları gönderilmez, düşünme en az düzeydedir.
    gemini: () => GEMINI_KEY ? [{
      name: `gemini:${GEMINI_LLM_MODEL}`,
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      key: GEMINI_KEY, model: GEMINI_LLM_MODEL, reasoningEffort: 'minimal', cezasiz: true,
    }] : [],
    // gpt-6-luna Chat Completions'ta araç çağrısını yalnız reasoning_effort=none ile destekler.
    openai: () => OPENAI_KEY ? [{
      name: `openai:${OPENAI_LLM_MODEL}`,
      url: 'https://api.openai.com/v1/chat/completions',
      key: OPENAI_KEY, model: OPENAI_LLM_MODEL, reasoningEffort: 'none', cezasiz: true, yeniSinir: true,
    }] : [],
    nvidia: () => NVIDIA_KEY
      ? [NVIDIA_LLM_MODEL, NVIDIA_LLM_FALLBACK].filter((m, i, a) => m && a.indexOf(m) === i).map(m => ({
          name: `nvidia:${m}`,
          url: `${NVIDIA_URL}/chat/completions`,
          key: NVIDIA_KEY, model: m,
          extraBody: { chat_template_kwargs: { enable_thinking: false } },
        }))
      : [],
  }
  return oneAl(LLM_ORDER, motor?.beyin).flatMap(v => (byVendor[v] ? byVendor[v]() : []))
}

/**
 * Emit each COMPLETE sentence from `pending` via onSentence(); return leftover.
 *
 * A period between digits is a THOUSANDS SEPARATOR, not a full stop. Splitting
 * there cut "160.280 TL" into "…160." and "280 TL", and the speech engine read
 * the orphaned "160." as an ordinal — the caller heard "yüz altmışINCI iki yüz
 * seksen". The number never even reached the spell-out pass, because by then it
 * was two different chunks.
 */
const SENTENCE_END = /^([\s\S]*?(?:[!?…]+|(?<!\d)\.+|\.+(?!\d)))([\s\S]*)$/

async function emitSentences(pending, onSentence, shouldStop) {
  let out = pending
  while (true) {
    if (shouldStop && shouldStop()) return out
    const m = out.match(SENTENCE_END)
    if (!m) break
    // Akış tamponu tam "…117." ile bitiyorsa nokta binlik ayracı olabilir (sıradaki jeton "760"): cümleyi BÖLME, bekle.
    // Bölününce "117." tek başına konuşulup sıra sayısı okunuyordu ("yüz on yedi-inci, yedi yüz altmış lira").
    // Gerçek cümle sonu ("… 5.") bir sonraki parça gelince ya da akış bitince (çağıran kalanı konuşur) zaten çıkar.
    if (/\d\.+$/.test(m[1]) && m[2].trim() === '') break
    const sentence = m[1].trim()
    out = m[2]
    if (sentence) await onSentence(sentence)
  }
  return out
}

/** One streaming attempt against a single endpoint. Returns { text, emitted }. */
async function streamOnce(ep, messages, onSentence, shouldStop, opts) {
  const r = await fetch(ep.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ep.key}` },
    body: JSON.stringify({
      model: ep.model, messages,
      // NATIVE TOOL CALLING when the caller supplies a schema. Asking a model to
      // emit a magic `[[ACTION {...}]]` string is a coin flip across vendors —
      // measured, Cerebras emitted it reliably and Mistral almost never did,
      // which silently disabled the availability lookup. A declared tool is
      // part of the API contract instead of a formatting habit. The text
      // directive still works as a fallback for endpoints that ignore `tools`.
      ...(opts.tools && opts.tools.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      // Live calls came back robotic and repetitive: the same acknowledgements
      // ("Tabii", "Anladım") and the same sentence shapes every turn. 0.4 with
      // no penalties makes a model settle into one groove and stay there.
      // The penalties are what actually break the loop — temperature alone
      // just adds noise, and too much of it invites invented facts.
      temperature: opts.temperature ?? 0.65,
      ...(ep.cezasiz ? {} : {
        frequency_penalty: opts.frequencyPenalty ?? 0.5,   // stop reusing words
        presence_penalty: opts.presencePenalty ?? 0.35,    // push toward new ground
      }),
      // Two spoken sentences is ~60 tokens; the old 220 left room to ramble
      // into the 4-5 sentence answers heard on the test call.
      [ep.yeniSinir ? 'max_completion_tokens' : 'max_tokens']: opts.maxTokens ?? 160,
      ...(ep.reasoningEffort ? { reasoning_effort: ep.reasoningEffort } : {}),
      ...(ep.extraBody || {}),
      stream: true,
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
  })

  if (!r.ok) {
    // Carry the vendor's own words: "tokens per day (TPD): Limit 100000, Used
    // 99637" is a completely different problem from "Request too large ... TPM",
    // and a bare status code hides which one you are looking at.
    const detail = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 220)
    throw new Error(`${ep.name} ${r.status}${detail ? `: ${detail}` : ''}`)
  }

  // Non-streaming body (some gateways ignore stream:true) — take it whole.
  if (!r.body || typeof r.body.getReader !== 'function') {
    const j = await r.json().catch(() => ({}))
    const txt = (j.choices?.[0]?.message?.content || '').trim()
    if (txt && !(shouldStop && shouldStop())) await onSentence(txt)
    return { text: txt, emitted: !!txt }
  }

  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = '', full = '', pending = '', emitted = false
  // Tool-call fragments arrive split across chunks and keyed by index; the
  // arguments are a JSON string built up piece by piece.
  const toolAcc = new Map()
  const wrapped = async (s) => { emitted = true; await onSentence(s) }
  while (true) {
    if (shouldStop && shouldStop()) { try { reader.cancel() } catch {} break }
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const data = t.slice(5).trim()
      if (!data || data === '[DONE]') continue
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta || {}
        if (delta.content) { full += delta.content; pending += delta.content }
        for (const tc of (delta.tool_calls || [])) {
          const i = tc.index ?? 0
          const cur = toolAcc.get(i) || { name: '', args: '' }
          if (tc.function?.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          toolAcc.set(i, cur)
        }
      } catch {}
    }
    pending = await emitSentences(pending, wrapped, shouldStop)
  }
  const rest = pending.trim()
  if (rest && !(shouldStop && shouldStop())) await wrapped(rest)

  if (toolAcc.size && opts.onToolCall) {
    for (const { name, args } of toolAcc.values()) {
      if (!name) continue
      let parsed = {}
      try { parsed = args ? JSON.parse(args) : {} } catch { LOG(`tool args unparseable for ${name}: ${args.slice(0, 120)}`) }
      try { await opts.onToolCall(name, parsed) } catch (e) { LOG('onToolCall err', e.message) }
    }
  }
  return { text: full.trim(), emitted: emitted || toolAcc.size > 0 }
}

/**
 * Stream the reply and fire onSentence() the moment each sentence completes, so
 * TTS for sentence 1 starts while the model is still writing sentence 2.
 *
 * Falls through to the next endpoint on failure ONLY while nothing has been
 * spoken yet — once audio is on the wire, retrying would repeat words at the
 * caller. A 429 on the primary (the documented Groq failure mode) therefore
 * degrades to the smaller model instead of killing the turn.
 */
async function chatStream(messages, onSentence, shouldStop, opts = {}) {
  const chain = llmChain(opts.motor)
  if (!chain.length) throw new Error('no LLM provider configured')
  let spoken = false
  let lastErr = null
  for (const ep of chain) {
    if (spoken) break
    try {
      const res = await streamOnce(ep, messages, onSentence, shouldStop, opts)
      spoken = res.emitted
      if (res.text) return res.text
    } catch (e) {
      lastErr = e
      LOG(`llm ${ep.name} failed: ${e.message}${spoken ? ' (audio already sent, not retrying)' : ' — next model'}`)
      if (spoken) break
    }
  }
  if (lastErr && !spoken) throw lastErr
  return ''
}

/**
 * Non-streaming JSON completion — used by the intent router and by the
 * second pass that turns a tool result into speech. Small models only; keep
 * the timeout tight, a slow answer here is worse than no answer.
 */
async function chatJson(messages, opts = {}) {
  const model = opts.model || GROQ_LLM_FALLBACK
  const chain = GROQ_API_KEY
    ? [{ name: `groq:${model}`, url: 'https://api.groq.com/openai/v1/chat/completions', key: GROQ_API_KEY, model }]
    : llmChain()
  for (const ep of chain) {
    try {
      const r = await fetch(ep.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ep.key}` },
        body: JSON.stringify({
          model: ep.model, messages,
          temperature: opts.temperature ?? 0,
          max_tokens: opts.maxTokens ?? 200,
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
      })
      if (!r.ok) throw new Error(`${ep.name} ${r.status}`)
      const j = await r.json()
      const raw = (j.choices?.[0]?.message?.content || '').trim()
      if (!raw) continue
      // Some models wrap JSON in ```json fences despite response_format.
      const cleaned = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
      return JSON.parse(cleaned)
    } catch (e) {
      LOG(`chatJson ${ep.name} failed: ${e.message}`)
    }
  }
  return null
}

/** One-line health summary for the /health endpoint and boot log. */
function providerStatus() {
  const on = (o, impl) => o.filter(n => impl[n] && impl[n].enabled())
  return {
    stt: { order: STT_ORDER, active: on(STT_ORDER, STT_IMPL) },
    tts: { order: TTS_ORDER, active: on(TTS_ORDER, TTS_IMPL) },
    llm: llmChain().map(e => e.name),
    // Panelde seçilebilen motorların anahtarı tanımlı mı (değer asla yazılmaz).
    secilebilir: {
      beyin: BEYINLER.filter(b => llmChain({ beyin: b })[0]?.name.startsWith(`${b}:`)),
      kulak: on(KULAKLAR, STT_IMPL),
      ses: on(SESLER, TTS_IMPL),
    },
  }
}

module.exports = {
  transcribe, synthesize, chatStream, chatJson, emitSentences, piperOkunus, googleTtsReady,
  llmChain, buildVocabulary, providerStatus, isHallucinatedTranscript,
  GROQ_LLM_FALLBACK, GROQ_LLM_MODEL,
}

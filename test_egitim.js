// Yayımlanan paket + motor seçimi. `node test_egitim.js` (ağ yok)
process.env.GROQ_API_KEY = 'x'; process.env.NVIDIA_API_KEY = 'x'; process.env.GEMINI_API_KEY = 'x'
delete process.env.OPENAI_API_KEY; delete process.env.AI_LLM_CHAIN
process.env.SONIOX_API_KEY = 'x'
const assert = require('assert')
const { WebSocketServer } = require('ws')
const { bilgiDizini, bilgiSec, bilgiBlogu, motorDenetle, oneAl } = require('./egitim')

const d = bilgiDizini([
  { soru: 'Evcil hayvan kabul ediyor musunuz?', yanit: 'Evcil hayvan kabul edilmiyor.' },
  { soru: 'Otopark ücretli mi?', yanit: 'Otopark ücretsizdir.' },
  { soru: 'Havalimanına uzaklık nedir?', yanit: 'Havalimanı 25 kilometredir.' },
  { soru: 'Giriş saati kaçta?', yanit: 'Oda girişi 14:00.' },
  { soru: '', yanit: '' }, null,
])
assert.equal(bilgiSec(d, 'otoparkınız var mı, ücretli mi')[0].yanit, 'Otopark ücretsizdir.')
assert.equal(bilgiSec(d, 'KÖPEĞİMİZLE yani evcil hayvanla gelebilir miyiz')[0].yanit, 'Evcil hayvan kabul edilmiyor.')
assert.deepEqual(bilgiSec(d, 'merhaba nasılsınız'), [], 'ilgisiz söz kayıt getirmez')
assert.deepEqual(bilgiSec(d, 'düğün için salonunuz kaç kişilik'), [], 'emin olunmayan eşleşme konmaz')
assert.deepEqual(bilgiSec(bilgiDizini(undefined), 'otopark'), [])
assert.equal(bilgiBlogu([]), '')

assert.deepEqual(motorDenetle({ beyin: 'nvidia', kulak: 'yok', ses: 5 }), { beyin: 'nvidia', kulak: null, ses: null })
assert.deepEqual(motorDenetle(null), { beyin: null, kulak: null, ses: null })
assert.deepEqual(oneAl(['a', 'b'], 'b'), ['b', 'a'])

;(async () => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise(r => wss.on('listening', r))
  process.env.SONIOX_URL = `ws://127.0.0.1:${wss.address().port}`
  let ayar = null, yetki = '', bayt = 0
  wss.on('connection', (ws, req) => {
    yetki = req.headers.authorization
    ws.on('message', (m, ikili) => {
      if (ikili) { bayt += m.length; return }
      if (String(m) !== '') { ayar = JSON.parse(String(m)); return }
      ws.send(JSON.stringify({ tokens: [{ text: 'Mer', is_final: false }] }))
      ws.send(JSON.stringify({ tokens: [{ text: 'Merhaba', is_final: true, language: 'tr' }, { text: ' oda', is_final: true, language: 'tr' }, { text: '<fin>', is_final: true }] }))
      ws.send(JSON.stringify({ tokens: [], finished: true })); ws.close()
    })
  })
  const p = require('./providers')
  assert.ok(p.llmChain()[0].name.startsWith('groq:'), 'seçim yoksa sıra değişmez')
  assert.ok(p.llmChain({ beyin: 'gemini' })[0].name.startsWith('gemini:'))
  assert.ok(p.llmChain({ beyin: 'gemini' }).some(e => e.name.startsWith('groq:')), 'yedekler kalır')
  assert.ok(p.llmChain({ beyin: 'openai' })[0].name.startsWith('groq:'), 'anahtarı olmayan seçim yedeğe düşer')
  const s = p.providerStatus().secilebilir
  assert.ok(s.beyin.includes('gemini') && !s.beyin.includes('openai') && s.kulak.includes('soniox'))

  const r = await p.transcribe(Buffer.alloc(8000, 0xff), { motor: { kulak: 'soniox' }, vocabulary: ['Swim-up'] })
  assert.deepEqual(r, { text: 'Merhaba oda', language: 'tr', provider: 'soniox' })
  assert.equal(yetki, 'Bearer x'); assert.equal(ayar.model, 'stt-rt-v6'); assert.ok(!('api_key' in ayar)); assert.ok(ayar.context.terms.includes('Swim-up')); assert.ok(bayt > 8000)
  wss.close()

  const { AiCall } = require('./ai-agent')
  if (AiCall) {
    const c = Object.create(AiCall.prototype)
    Object.assign(c, { _bilgi: d, _bilgiBlock: '', history: [{ role: 'system', content: '' }], buildSystemPrompt() { return 'T' + this._bilgiBlock } })
    c.bilgiGuncelle('otopark ücretli mi'); assert.match(c.history[0].content, /Otopark ücretsizdir/)
    c.bilgiGuncelle('teşekkürler'); assert.equal(c.history[0].content, 'T')
  }
  console.log('test_egitim: tamam')
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })

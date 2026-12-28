// egitim.js — PPG'de onaylanıp yayımlanan asistan paketinin çağrı tarafı (saf, ağ yok).
//
// Paket: { surum, kurallar: string, bilgi: [{ soru, yanit }] }. Kayıtların tamamı her turda
// isteme konmaz (gecikme + jeton); misafirin son sözüne en yakın birkaç kayıt seçilir.
// Emin olunmayan eşleşme HİÇ konmaz: yanlış bilgi, bilgi olmamasından kötüdür.

/** Türkçe duyarlı sadeleştirme: küçük harf, aksansız. */
function sade(s) {
  return String(s || '')
    .replace(/İ/g, 'i').replace(/I/g, 'ı').toLowerCase()
    .replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u')
    .replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
}

const BOS = new Set(('acaba ama bana ben beni bile bir bize biz bizim bu bunu cok daha degil diye icin ile ise iyi kac kadar lutfen merhaba misiniz musunuz '
  + 'nasil ne neden nedir nerede olan olarak olur ora peki sana sen siz size sizin sonra sey tamam var varmi veya yani yok '
  + 'the and are you your have has for with what when where how can does there this that is do we our '
  + 'der die das und ist sind haben gibt wie was wann ein eine').split(' '))

/** Ek almış Türkçe sözcükler kökte buluşsun diye ilk 5 harf. */
const kokler = (s) => [...new Set(sade(s).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2 && !BOS.has(w)).map(w => w.slice(0, 5)))]

/** Bir kez hazırlanır (çağrı başında); arama bellekte sürer. */
function bilgiDizini(kayitlar) {
  const l = (Array.isArray(kayitlar) ? kayitlar : [])
    .filter(k => k && typeof k.soru === 'string' && typeof k.yanit === 'string' && k.yanit.trim())
    .map(k => ({ soru: k.soru.trim(), yanit: k.yanit.trim(), kok: kokler(k.soru), yan: new Set(kokler(k.yanit)) }))
  const gorulme = new Map()
  for (const k of l) for (const w of k.kok) gorulme.set(w, (gorulme.get(w) || 0) + 1)
  return { l, agirlik: (w) => Math.log(1 + l.length / (1 + (gorulme.get(w) || 0))) + 0.2 }
}

const EN_AZ = 0.45

/** Misafirin sözüne en yakın kayıtlar; eşiğin altında kalan hiç dönmez. */
function bilgiSec(dizin, soz, azami = 4) {
  const s = kokler(soz)
  if (!dizin || !dizin.l.length || !s.length) return []
  return dizin.l
    .map(k => {
      const ortak = k.kok.filter(w => s.includes(w)).reduce((t, w) => t + dizin.agirlik(w), 0)
      if (!ortak) return { k, puan: 0 }
      const kayit = k.kok.reduce((t, w) => t + dizin.agirlik(w), 0) || 1
      const yanit = s.filter(w => !k.kok.includes(w) && k.yan.has(w)).length * 0.1
      return { k, puan: ortak / kayit + yanit }
    })
    .filter(x => x.puan >= EN_AZ)
    .sort((a, b) => b.puan - a.puan)
    .slice(0, azami)
    .map(x => ({ soru: x.k.soru, yanit: x.k.yanit }))
}

function bilgiBlogu(secilen) {
  if (!secilen || !secilen.length) return ''
  return '\n\nBU SORU İÇİN ONAYLI BİLGİ (kendi cümlenle söyle, dışına çıkma):\n'
    + secilen.map(b => `- ${b.soru.slice(0, 160)} → ${b.yanit.slice(0, 400)}`).join('\n')
}

const BEYINLER = ['groq', 'nvidia', 'mistral', 'gemini', 'openai', 'cerebras', 'openrouter', 'zhipu']
const KULAKLAR = ['soniox', 'deepgram', 'groq', 'whisper']
const SESLER = ['azure', 'google', 'piper', 'elevenlabs', 'cartesia', 'groq']

/** PPG'den gelen motor seçimi; tanınmayan ad yok sayılır (çağrı varsayılan zincirle sürer). */
function motorDenetle(m) {
  const al = (v, liste) => (typeof v === 'string' && liste.includes(v) ? v : null)
  const o = m && typeof m === 'object' ? m : {}
  return { beyin: al(o.beyin, BEYINLER), kulak: al(o.kulak, KULAKLAR), ses: al(o.ses, SESLER) }
}

/** Seçilen önce, ötekiler yedek olarak eski sırasında kalır. */
const oneAl = (sira, secim) => (secim ? [secim, ...sira.filter(x => x !== secim)] : sira)

module.exports = { bilgiDizini, bilgiSec, bilgiBlogu, motorDenetle, oneAl, BEYINLER, KULAKLAR, SESLER }

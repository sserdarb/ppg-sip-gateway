'use strict'
// Konuşma algılama (VAD). 20 ms'lik her RTP karesinin RMS değerinden "konuşma var mı" kararı verir.
//
// İki motor:
//  - fixed    : sabit eşik (AI_VAD_RMS, varsayılan 500). Mevcut davranış; VARSAYILAN.
//  - adaptive : hattın gürültü tabanını son ~3 sn'nin düşük yüzdeliğinden kestirir, eşiği ona göre kaydırır.
//
// Sabit eşiğin zayıf yönü: gürültülü hatta (taban ≥ eşik) sürekli "konuşma" sayılır, tur ancak
// azami süre dolunca biter; sessiz hatta ise kısık konuşma kaçırılır. Uyarlamalı motor, eşiği
// [minRms, maxRms] bandında tutar. Gürültü başlangıç eşiğinin üstünde başlasa bile taban öğrenilir
// (yüzdelik pencereye bütün kareler girer; yalnız konuşma olmayanlara güvenmek bu durumda kilitlenir).
//
// Seçim: AI_VAD_ENGINE=adaptive (ayarlanmazsa fixed).

const DEFAULT_FIXED_RMS = 500

function createFixedVad(opts = {}) {
  const esik = opts.rms ?? DEFAULT_FIXED_RMS
  return {
    name: 'fixed',
    voiced(rms) { return rms > esik },
    threshold() { return esik },
  }
}

function createAdaptiveVad(opts = {}) {
  const ratio = opts.ratio ?? 3             // eşik = taban × oran
  const minRms = opts.minRms ?? 300         // çok sessiz hatta bile bu altı konuşma sayılmaz
  const maxRms = opts.maxRms ?? 1200        // çok gürültülü hatta eşik bu üstüne çıkmaz
  const pencere = opts.window ?? 150        // kare sayısı (150 × 20 ms = 3 sn)
  const yuzdelik = opts.percentile ?? 0.2   // düşük yüzdelik = gürültü tabanı
  const guncelleAralik = opts.every ?? 10   // taban kaç karede bir yeniden hesaplanır

  const halka = new Array(pencere).fill(0)
  let doldu = 0
  let yaz = 0
  let sayac = 0
  let floor = opts.initialFloor ?? 150

  const esik = () => Math.min(maxRms, Math.max(minRms, floor * ratio))

  function tabaniHesapla() {
    const kopya = halka.slice(0, doldu).sort((a, b) => a - b)
    floor = kopya[Math.min(kopya.length - 1, Math.floor(kopya.length * yuzdelik))]
  }

  return {
    name: 'adaptive',
    voiced(rms) {
      halka[yaz] = rms
      yaz = (yaz + 1) % pencere
      if (doldu < pencere) doldu++
      if (++sayac % guncelleAralik === 0) tabaniHesapla()
      return rms > esik()
    },
    threshold: esik,
    floor() { return floor },
  }
}

function createVad(engine = process.env.AI_VAD_ENGINE, opts = {}) {
  return String(engine || '').toLowerCase() === 'adaptive'
    ? createAdaptiveVad(opts)
    : createFixedVad({ rms: opts.rms ?? (parseInt(process.env.AI_VAD_RMS || '', 10) || DEFAULT_FIXED_RMS) })
}

module.exports = { createVad, createFixedVad, createAdaptiveVad }

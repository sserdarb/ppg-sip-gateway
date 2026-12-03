'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createVad } = require('./vad')

// Bir senaryoyu kare kare çalıştırır; ardışık "konuşma" bloklarının uzunluğunu (ms) döner.
function bloklar(vad, kareler) {
  const sonuc = []
  let uzun = 0
  for (const rms of kareler) {
    if (vad.voiced(rms)) uzun += 20
    else if (uzun) { sonuc.push(uzun); uzun = 0 }
  }
  if (uzun) sonuc.push(uzun)
  return sonuc
}
const tekrar = (deger, adet) => Array(adet).fill(deger)

test('varsayılan motor sabit eşiktir ve davranışı değişmez', () => {
  const vad = createVad(undefined, { rms: 500 })
  assert.equal(vad.name, 'fixed')
  assert.equal(vad.voiced(501), true)
  assert.equal(vad.voiced(500), false)
})

test('sessiz hat: iki motor da konuşmayı yakalar', () => {
  const senaryo = [...tekrar(80, 20), ...tekrar(1500, 25), ...tekrar(80, 20)]
  assert.deepEqual(bloklar(createVad('fixed', { rms: 500 }), senaryo), [500])
  assert.deepEqual(bloklar(createVad('adaptive'), senaryo), [500])
})

test('gürültülü hat: sabit eşik gürültüyü konuşma sayar, uyarlamalı saymaz', () => {
  // Hat gürültüsü RMS 550 (sabit eşik 500'ün üstünde), arada gerçek konuşma 2500.
  const senaryo = [...tekrar(550, 100), ...tekrar(2500, 25), ...tekrar(550, 100)]
  const sabit = bloklar(createVad('fixed', { rms: 500 }), senaryo)
  const uyarlamali = bloklar(createVad('adaptive'), senaryo)
  assert.deepEqual(sabit, [4500], 'sabit: tüm kayıt tek uzun "konuşma"')
  assert.ok(uyarlamali.length >= 1)
  assert.ok(uyarlamali.reduce((a, b) => a + b, 0) <= 1500, 'uyarlamalı: yalnız konuşma bölümü (≈500 ms) + öğrenme payı')
})

test('uyarlamalı eşik bandın dışına çıkmaz', () => {
  const vad = createVad('adaptive')
  for (let i = 0; i < 2000; i++) vad.voiced(5)
  assert.ok(vad.threshold() >= 300)
  const gurultulu = createVad('adaptive')
  for (let i = 0; i < 2000; i++) gurultulu.voiced(2000)
  assert.ok(gurultulu.threshold() <= 1200)
})

test('kısa konuşma taban değerini şişirmez', () => {
  const vad = createVad('adaptive')
  for (let i = 0; i < 100; i++) vad.voiced(100)
  const once = vad.floor()
  for (let i = 0; i < 25; i++) vad.voiced(3000)  // 0,5 sn konuşma
  for (let i = 0; i < 10; i++) vad.voiced(100)
  assert.ok(Math.abs(vad.floor() - once) < 1)
})

test('gürültü başlangıç eşiğinin üstünde başlasa da taban öğrenilir', () => {
  const vad = createVad('adaptive')
  for (let i = 0; i < 40; i++) vad.voiced(550)
  assert.ok(vad.floor() >= 500, `taban ${vad.floor()}`)
  assert.equal(vad.voiced(550), false)
})

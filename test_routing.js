// Inbound routing decision.  `node test_routing.js`
const { decideInbound, routingConfig } = require('./routing')

let fails = 0
const check = (ok, label, detail) => {
  if (!ok) fails++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

const kapali = routingConfig({ PBX_HOST: 'pbx.test' })
const acik = routingConfig({
  PBX_HOST: 'pbx.test', GATEWAY_REDIRECT: '1',
  QUEUE_EXT_MAP: '{"reservations":"300","default":"100"}',
  AI_TRANSFER_EXT_MAP: '{"sales":"200"}', AI_TRANSFER_EXT: '999',
})

// AI is unchanged in both modes
check(decideInbound({ kind: 'ai' }, kapali).type === 'ai', 'ai → AI (redirect kapalı)')
check(decideInbound({ kind: 'ai' }, acik).type === 'ai', 'ai → AI (redirect açık)')

// reject is explicit in both modes
check(decideInbound({ kind: 'reject' }, kapali).code === 603, 'reject → 603 (redirect kapalı)')

// Dark deploy: today's behaviour for everything else
check(decideInbound({ kind: 'queue', queueName: 'reservations' }, kapali).code === 480, 'queue → 480 when redirect kapalı')
check(decideInbound({ kind: 'agent', agentId: 'u1' }, kapali).code === 480, 'agent → 480 when redirect kapalı')
check(decideInbound({ kind: 'external', externalNumber: '+902523371111' }, kapali).code === 503, 'external → 503 when redirect kapalı (bugünkü davranış)')
check(decideInbound(null, kapali).code === 503, 'route yok → 503')

// Redirect on
const q = decideInbound({ kind: 'queue', queueName: 'Reservations' }, acik)
check(q.code === 302 && q.contact === '<sip:300@pbx.test>', 'queue → 302 to queue extension (büyük/küçük harf)', q.contact)
const s = decideInbound({ kind: 'queue', queueName: 'sales' }, acik)
check(s.contact === '<sip:200@pbx.test>', 'queue → department map fallback', s.contact)
const d = decideInbound({ kind: 'queue', queueName: 'yok' }, acik)
check(d.contact === '<sip:100@pbx.test>', 'unknown queue → default queue extension', d.contact)
const a = decideInbound({ kind: 'agent', agentId: 'u1' }, acik)
check(a.contact === '<sip:100@pbx.test>', 'agent without extension → default extension', a.contact)
const ax = decideInbound({ kind: 'agent', agentId: 'u1', extension: '204' }, acik)
check(ax.contact === '<sip:204@pbx.test>', 'agent with extension → that extension', ax.contact)
const e = decideInbound({ kind: 'external', externalNumber: '+90 252 337 11 11' }, acik)
check(e.code === 302 && e.contact === '<sip:+902523371111@pbx.test>', 'external → 302 via PBX', e.contact)
check(decideInbound({ kind: 'external', externalNumber: 'sip:evil@x' }, acik).code === 503, 'external geçersiz numara → 503 (SIP enjeksiyonu yok)')
check(decideInbound({ kind: 'agent', extension: '1;evil=1' }, routingConfig({ GATEWAY_REDIRECT: '1' })).code === 480, 'geçersiz dahili + varsayılan yok → 480')

// Not implemented in gateway
check(decideInbound({ kind: 'voicemail' }, acik).code === 480, 'voicemail → 480 (uygulanmadı)')
check(decideInbound({ kind: 'ivr' }, acik).code === 480, 'ivr → 480 (uygulanmadı)')

// Bad JSON env must not crash
check(routingConfig({ QUEUE_EXT_MAP: '{bozuk' }).queueExt && true, 'bozuk QUEUE_EXT_MAP çökmez')

console.log(fails ? `\n${fails} FAIL` : '\nall pass')
process.exit(fails ? 1 : 0)

// Inbound routing decision — pure, no I/O.  `node test_routing.js`
//
// PPG (/api/cc/route) decides WHERE a call goes (working hours, routing rules,
// trunk primary). This module turns that decision into the SIP answer the
// gateway can actually give today:
//
//   ai                 → answer with the AI voice concierge (unchanged)
//   reject             → 603 Decline (blacklist rule)
//   queue/agent        → 302 to a PBX extension  (only when GATEWAY_REDIRECT=1)
//   external           → 302 to the external number via the PBX (only when GATEWAY_REDIRECT=1)
//   voicemail / ivr    → 480 — not implemented (needs media: prompt + record / DTMF)
//
// Without GATEWAY_REDIRECT=1 every non-AI, non-reject route keeps today's
// behaviour exactly (480; external 503), so this can be deployed dark and the
// redirect switched on only after the PBX is confirmed to follow a 302.

const EXT = /^[0-9*#+]{1,20}$/

function parseJsonMap(raw) {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch { return {} }
}

/** Reads the routing config from env once; injectable for tests. */
function routingConfig(env = process.env) {
  return {
    redirect: env.GATEWAY_REDIRECT === '1',
    pbxHost: env.PBX_HOST || '90.158.44.140',
    queueExt: parseJsonMap(env.QUEUE_EXT_MAP),
    deptExt: parseJsonMap(env.AI_TRANSFER_EXT_MAP),
    defaultExt: env.AI_TRANSFER_EXT || '',
  }
}

function cleanExt(v) {
  const s = String(v || '').replace(/[\s()-]/g, '')
  return EXT.test(s) ? s : null
}

/** Extension a queue name rings: QUEUE_EXT_MAP → AI_TRANSFER_EXT_MAP → default. */
function queueExtension(name, cfg) {
  const key = String(name || '').trim().toLowerCase()
  return cleanExt(cfg.queueExt[key]) || cleanExt(cfg.deptExt[key]) || cleanExt(cfg.queueExt.default) || cleanExt(cfg.defaultExt)
}

/**
 * @returns {{ type: 'ai' } | { type: 'final', code: number, reason: string, contact?: string, note: string }}
 */
function decideInbound(route, cfg) {
  if (!route || !route.kind) return { type: 'final', code: 503, reason: 'No Route Configured', note: 'no route from PPG' }
  switch (route.kind) {
    case 'ai':
      return { type: 'ai' }
    case 'reject':
      return { type: 'final', code: 603, reason: 'Decline', note: 'rejected by routing rule' }
    case 'queue':
    case 'agent': {
      if (!cfg.redirect) return { type: 'final', code: 480, reason: 'Temporarily Unavailable', note: `${route.kind}: redirect disabled (GATEWAY_REDIRECT!=1)` }
      const ext = cleanExt(route.extension) || queueExtension(route.kind === 'queue' ? route.queueName : 'default', cfg)
      if (!ext) return { type: 'final', code: 480, reason: 'Temporarily Unavailable', note: `${route.kind}: no extension configured` }
      return { type: 'final', code: 302, reason: 'Moved Temporarily', contact: `<sip:${ext}@${cfg.pbxHost}>`, note: `${route.kind} → ext ${ext}` }
    }
    case 'external': {
      if (!cfg.redirect) return { type: 'final', code: 503, reason: 'Not Implemented', note: 'external: redirect disabled (GATEWAY_REDIRECT!=1)' }
      const num = cleanExt(route.externalNumber)
      if (!num) return { type: 'final', code: 503, reason: 'Not Implemented', note: 'external: invalid number' }
      return { type: 'final', code: 302, reason: 'Moved Temporarily', contact: `<sip:${num}@${cfg.pbxHost}>`, note: `external → ${num}` }
    }
    case 'voicemail':
    case 'ivr':
      return { type: 'final', code: 480, reason: 'Temporarily Unavailable', note: `${route.kind}: not implemented in gateway` }
    default:
      return { type: 'final', code: 480, reason: 'Temporarily Unavailable', note: `unknown route kind ${route.kind}` }
  }
}

module.exports = { decideInbound, routingConfig, queueExtension }

import type { MinetricEvent } from '../src/index.js'

/** One event of every type, as a game would send them (the unit tests and the live test) */
export const EVERY_EVENT: MinetricEvent[] = [
  { type: 'player.joined', player: { id: 'p', name: 'Notch' }, data: { host: 'pixelwren.lanternfall.example', ip: '203.0.113.7', auth: 'authenticated' } },
  { type: 'player.session', player: { id: 'p' }, data: { started_at: '2026-12-03T18:04:11Z', ended_at: '2026-12-03T19:10:00Z', active_seconds: 3420 } },
  { type: 'player.milestone', player: { id: 'p' }, data: { key: 'tutorial_done' } },
  { type: 'player.survey', player: { id: 'p' }, data: { partner: 'pixelwren' } },
  { type: 'purchase', player: { id: 'p' }, data: { provider: 'tebex', transaction: 't', line: 1, product: { id: 'vip', name: 'VIP' }, gross: 999, tax: 166, currency: 'EUR', code: 'pixelwren' } },
  { type: 'purchase.status', player: { id: 'p' }, data: { provider: 'tebex', transaction: 't', line: 1, status: 'refunded' } },
]

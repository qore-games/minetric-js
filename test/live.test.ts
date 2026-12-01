import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import { MinetricClient } from '../src/index.js'
import { EVERY_EVENT } from './events.js'

/**
 * Against a running Minetric (a local one: its `pnpm dev`, a key of its seed), when MINETRIC_TEST_URL and
 * MINETRIC_TEST_KEY are set (MINETRIC_TEST_GAME when the key serves several games): every event type is accepted as
 * the SDK sends it, reads and claims answer what the SDK expects. Skipped otherwise.
 */
const url = process.env.MINETRIC_TEST_URL
const key = process.env.MINETRIC_TEST_KEY

describe('a running Minetric', { skip: !url || !key ? 'MINETRIC_TEST_URL and MINETRIC_TEST_KEY unset' : false }, () => {
  const minetric = () => new MinetricClient({ apiKey: key!, baseUrl: url, game: process.env.MINETRIC_TEST_GAME, flushIntervalMs: 60_000 })

  it('accepts every event type as the SDK sends it', async () => {
    const client = minetric()
    const player = `sdk-test-${randomUUID()}`
    // A survey names one of the studio's creators: the first in its feed (none: no survey)
    const creator = (await client.partners()).partners[0]?.slug
    const events = EVERY_EVENT
      .filter(event => event.type !== 'player.survey' || creator)
      .map(event => event.type === 'player.survey' ? { ...event, data: { partner: creator! } } : event)
    for (const event of events) client.track({ ...event, player: { ...event.player, id: player } })
    const result = await client.flush()
    assert.equal(result.rejected.length, 0, JSON.stringify(result.rejected))
    assert.equal(result.accepted + result.duplicates, events.length)
    await client.close()
  })

  it('reads the partners, a player and a claim', async () => {
    const client = minetric()
    const feed = await client.partners()
    assert.ok(Array.isArray(feed.partners))
    assert.equal(await client.player(`sdk-test-${randomUUID()}`), null, 'unknown: null')
    const claim = await client.claim(`sdk-test-${randomUUID()}`)
    assert.equal(claim.status, 'unknown_player')
    await client.close()
  })
})

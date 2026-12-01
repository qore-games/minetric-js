import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MinetricClient } from '../src/index.js'
import type { MinetricOptions } from '../src/index.js'
import { EVERY_EVENT } from './events.js'

/**
 * The queue: batches of at most 500, retries that keep each event's id (so
 * Minetric counts it once), failed batches kept for the next flush; reads and
 * claims. Against a running Minetric: test/live.test.ts.
 */

interface Call {
  method: string
  url: string
  headers: Record<string, string>
  body?: any
}

type Reply = { status: number, body?: unknown, headers?: Record<string, string> } | Error

function fakeFetch(replies: (call: Call, index: number) => Reply) {
  const calls: Call[] = []
  const fetch: MinetricOptions['fetch'] = async (url, init) => {
    const call: Call = { method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const reply = replies(call, calls.length - 1)
    if (reply instanceof Error) throw reply
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers })
  }
  return { calls, fetch }
}

const accepted = (call: Call): Reply => ({ status: 202, body: { accepted: call.body.events.length, duplicates: 0, rejected: [] } })

function client(fetch: MinetricOptions['fetch'], options: Partial<MinetricOptions> = {}) {
  return new MinetricClient({ apiKey: 'mtr_test', game: 'lanternfall', fetch, flushIntervalMs: 60_000, retryBaseMs: 1, maxRetryDelayMs: 5, ...options })
}

const join = (n: number) => ({
  type: 'player.joined' as const,
  player: { id: `player-${n}` },
  data: { host: 'pixelwren.playlanternfall.com', ip: '203.0.113.7', auth: 'authenticated' as const },
})

describe('track and flush', () => {
  it('sends batches of at most 500 with ids, times, the key and the game', async () => {
    const { calls, fetch } = fakeFetch(accepted)
    const minetric = client(fetch)
    for (let n = 0; n < 1200; n++) minetric.track(join(n))
    // A full batch starts a flush on its own, which sends the rest too
    await minetric.close()
    assert.deepEqual(calls.map(call => call.body.events.length), [500, 500, 200])
    assert.equal(minetric.pending, 0)
    const call = calls[0]!
    assert.equal(call.url, 'https://minetric.com/v1/events')
    assert.equal(call.headers.Authorization, 'Bearer mtr_test')
    assert.equal(call.body.game, 'lanternfall')
    const ids = calls.flatMap(item => item.body.events.map((event: { id: string }) => event.id))
    assert.equal(new Set(ids).size, 1200)
    assert.match(call.body.events[0].at, /^\d{4}-\d\d-\d\dT/)
  })

  it('retries a failed batch with the same ids', async () => {
    const { calls, fetch } = fakeFetch((call, index) => index === 0 ? new Error('ECONNRESET') : index === 1 ? { status: 503, body: { error: { code: 'unavailable', message: 'later' } } } : index === 2 ? { status: 429, headers: { 'Retry-After': '1' } } : accepted(call))
    const minetric = client(fetch)
    const id = minetric.track(join(1))
    minetric.track({ ...join(2), id: 'my-own-id', at: new Date('2026-12-03T18:00:00Z') })
    const result = await minetric.flush()
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.map(call => call.body.events.map((event: { id: string }) => event.id)), Array.from({ length: 4 }, () => [id, 'my-own-id']))
    assert.equal(calls[0]!.body.events[1].at, '2026-12-03T18:00:00.000Z')
    assert.equal(result.accepted, 2)
    assert.equal(result.failed, 0)
  })

  it('keeps a batch that keeps failing for the next flush', async () => {
    let down = true
    const errors: string[] = []
    const { calls, fetch } = fakeFetch(call => down ? { status: 503 } : accepted(call))
    const minetric = client(fetch, { maxRetries: 2, onError: error => errors.push(error.code) })
    minetric.track(join(1))
    const first = await minetric.flush()
    assert.equal(calls.length, 3)
    assert.equal(first.failed, 1)
    assert.equal(minetric.pending, 1)
    assert.deepEqual(errors, ['http_error'])
    down = false
    const second = await minetric.close()
    assert.equal(second.accepted, 1)
    assert.equal(calls[3]!.body.events[0].id, calls[0]!.body.events[0].id)
    assert.equal(minetric.pending, 0)
  })

  it('drops a batch refused as a whole, and reports refused events', async () => {
    const errors: string[] = []
    const rejected: string[] = []
    const { fetch } = fakeFetch((call, index) => index === 0
      ? { status: 401, body: { error: { code: 'invalid_api_key', message: 'revoked' } } }
      : { status: 202, body: { accepted: 1, duplicates: 0, rejected: [{ index: 1, error: { code: 'invalid_data', message: 'data.ip: not an IP address' } }] } })
    const minetric = client(fetch, { onError: error => errors.push(error.code), onRejected: items => rejected.push(...items.map(item => item.event.id)) })
    minetric.track(join(1))
    const first = await minetric.flush()
    assert.equal(first.failed, 1)
    assert.equal(minetric.pending, 0)
    assert.deepEqual(errors, ['invalid_api_key'])
    minetric.track(join(2))
    const badId = minetric.track({ ...join(3), data: { ...join(3).data, ip: 'nope' } })
    const second = await minetric.close()
    assert.deepEqual(second.rejected.map(item => item.event.id), [badId])
    assert.deepEqual(rejected, [badId])
  })

  it('drops the oldest events past maxQueue', async () => {
    const errors: string[] = []
    const { calls, fetch } = fakeFetch(accepted)
    const minetric = client(fetch, { maxQueue: 3, onError: error => errors.push(error.code) })
    for (let n = 0; n < 5; n++) minetric.track(join(n))
    await minetric.close()
    assert.deepEqual(calls[0]!.body.events.map((event: { player: { id: string } }) => event.player.id), ['player-2', 'player-3', 'player-4'])
    assert.deepEqual(errors, ['queue_full', 'queue_full'])
  })

  it('sends every event type with an id, a time and its data', async () => {
    const { calls, fetch } = fakeFetch(accepted)
    const minetric = client(fetch)
    for (const event of EVERY_EVENT) minetric.track(event)
    await minetric.close()
    const sent = calls[0]!.body.events as { id: string, at: string, type: string, data: unknown }[]
    assert.deepEqual(sent.map(event => event.type), EVERY_EVENT.map(event => event.type))
    for (const event of sent) {
      assert.match(event.id, /^[\x21-\x7e]{1,128}$/)
      assert.ok(!Number.isNaN(Date.parse(event.at)), event.at)
      assert.ok(event.data && typeof event.data === 'object')
    }
  })
})

describe('reads and claims', () => {
  it('keeps the partners list with its ETag', async () => {
    const feed = { game: { slug: 'lanternfall', hosts: [], partner_hosts: [] }, partners: [], sources: [] }
    const { calls, fetch } = fakeFetch(call => call.headers['If-None-Match'] === '"v1"' ? { status: 304 } : { status: 200, body: feed, headers: { ETag: '"v1"' } })
    const minetric = client(fetch)
    assert.deepEqual(await minetric.partners(), feed)
    assert.deepEqual(await minetric.partners(), feed)
    assert.equal(calls[0]!.url, 'https://minetric.com/v1/partners?game=lanternfall')
    assert.equal(calls[1]!.headers['If-None-Match'], '"v1"')
  })

  it('reads a player, null when unknown', async () => {
    const { calls, fetch } = fakeFetch((call, index) => index === 0
      ? { status: 200, body: { id: 'a b', qualification: 'pending' } }
      : { status: 404, body: { error: { code: 'unknown_player', message: 'not seen' } } })
    const minetric = client(fetch)
    assert.equal((await minetric.player('a b'))?.qualification, 'pending')
    assert.equal(calls[0]!.url, 'https://minetric.com/v1/players/a%20b?game=lanternfall')
    assert.equal(await minetric.player('ghost'), null)
  })

  it('maps claim answers, retrying only a rate limit', async () => {
    const reward = { id: 'r1', name: 'Starter crate', payload: { items: ['crate_starter'] } }
    const replies: Reply[] = [
      { status: 429, headers: { 'Retry-After': '1' } },
      { status: 200, body: { partner: 'pixelwren', reward } },
      { status: 409, body: { error: { code: 'already_claimed', message: 'claimed', details: { partner: 'pixelwren' } } } },
      { status: 404, body: { error: { code: 'no_welcome', message: 'none' } } },
      { status: 503, body: { error: { code: 'unavailable', message: 'later' } } },
    ]
    const { calls, fetch } = fakeFetch((call, index) => replies[index]!)
    const minetric = client(fetch)
    assert.deepEqual(await minetric.claim('p1'), { status: 'claimed', partner: 'pixelwren', reward })
    assert.deepEqual(calls[1]!.body, { game: 'lanternfall', player: 'p1' })
    assert.deepEqual(await minetric.claim('p1'), { status: 'already_claimed', partner: 'pixelwren' })
    assert.deepEqual(await minetric.claim('p2'), { status: 'no_welcome' })
    await assert.rejects(() => minetric.claim('p3'), (error: { code: string, status: number }) => error.code === 'unavailable' && error.status === 503)
    assert.equal(calls.length, 5)
  })
})

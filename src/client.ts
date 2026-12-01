import type { ClaimResult, EventError, ImportEvent, IngestAnswer, PartnersFeed, PlayerState, MinetricEvent, Reward, SentEvent } from './types.js'

type FetchLike = (url: string, init: { method: string, headers: Record<string, string>, body?: string, signal?: AbortSignal }) => Promise<Response>

export interface MinetricOptions {
  /** `mtr_…`, from Settings > API keys. A server secret: never ship it in a game client. */
  apiKey: string
  /** The game's slug; optional when the key is limited to one game. */
  game?: string
  /** Default `https://minetric.com`. */
  baseUrl?: string
  /** Default: the global fetch (Node 18+, Bun, Deno, Workers, browsers). */
  fetch?: FetchLike
  /** Events per call, 500 at most (the default). */
  batchSize?: number
  /** How long a tracked event may wait before it is sent. Default 2 s. */
  flushIntervalMs?: number
  /** Events kept while Minetric can't be reached; past it the oldest are dropped. Default 50,000. */
  maxQueue?: number
  /** Retries of a call on network errors, 429 and 5xx. Default 5. */
  maxRetries?: number
  /** First retry delay, doubled each time (with jitter). Default 500 ms. */
  retryBaseMs?: number
  /** Longest wait between retries, `Retry-After` included. Default 30 s. */
  maxRetryDelayMs?: number
  /** Per call. Default 15 s. */
  timeoutMs?: number
  /** Failures the queue meets on its own (a batch kept for later, dropped events). */
  onError?: (error: MinetricError) => void
  /** Events Minetric refused (they are not retried). */
  onRejected?: (rejected: { event: SentEvent, error: EventError }[]) => void
}

export class MinetricError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 for a network error or a timeout. */
    readonly status: number,
    /** The API's error code (`invalid_api_key`, `rate_limited`…), `network`, or `queue_full`. */
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'MinetricError'
  }

  /** Worth trying again later: the network, 429, 5xx. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

/** What one flush sent (a flush started on its own when a batch filled up counts in its own result). */
export interface FlushResult {
  accepted: number
  /** Events Minetric already had (a retry, an id sent twice). */
  duplicates: number
  /** Events Minetric refused, with why; they are not sent again. */
  rejected: { event: SentEvent, error: EventError }[]
  /** Events not delivered this time: kept in the queue when the failure is temporary, else dropped. */
  failed: number
}

const MAX_BATCH = 500

function newId(): string {
  const random = globalThis.crypto?.randomUUID?.()
  if (random) return `evt_${random}`
  return `evt_${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
}

function timeText(at: string | Date | undefined): string {
  if (at instanceof Date) return at.toISOString()
  return at ?? new Date().toISOString()
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Minetric's client. Events are queued by `track` and sent in batches (when a
 * batch is full, or after `flushIntervalMs`), each with an id made once, so a
 * retried batch never counts twice. A batch that can't be delivered stays in
 * the queue for the next flush; call `close()` before the process exits.
 */
export class MinetricClient {
  private readonly apiKey: string
  private readonly game?: string
  private readonly baseUrl: string
  private readonly fetchImpl: FetchLike
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly maxQueue: number
  private readonly maxRetries: number
  private readonly retryBaseMs: number
  private readonly maxRetryDelayMs: number
  private readonly timeoutMs: number
  private readonly onError?: (error: MinetricError) => void
  private readonly onRejected?: MinetricOptions['onRejected']

  private queue: SentEvent[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private autoFlush: Promise<FlushResult> | null = null
  private readonly partnersCache = new Map<string, { etag: string, body: PartnersFeed }>()

  constructor(options: MinetricOptions) {
    if (!options.apiKey) throw new Error('MinetricClient: apiKey is required')
    this.apiKey = options.apiKey
    this.game = options.game
    this.baseUrl = (options.baseUrl ?? 'https://minetric.com').replace(/\/+$/, '')
    const globalFetch = globalThis.fetch?.bind(globalThis) as FetchLike | undefined
    const fetchImpl = options.fetch ?? globalFetch
    if (!fetchImpl) throw new Error('MinetricClient: no fetch available, pass options.fetch')
    this.fetchImpl = fetchImpl
    this.batchSize = Math.max(1, Math.min(MAX_BATCH, options.batchSize ?? MAX_BATCH))
    this.flushIntervalMs = options.flushIntervalMs ?? 2000
    this.maxQueue = options.maxQueue ?? 50_000
    this.maxRetries = options.maxRetries ?? 5
    this.retryBaseMs = options.retryBaseMs ?? 500
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.onError = options.onError
    this.onRejected = options.onRejected
  }

  // ---- events ---------------------------------------------------------------

  /** Queues an event; returns its id. Sent within `flushIntervalMs`, or at once when a batch is full. */
  track(event: MinetricEvent): string {
    const sent = { ...event, id: event.id ?? newId(), at: timeText(event.at) } as SentEvent
    this.queue.push(sent)
    if (this.queue.length > this.maxQueue) {
      const dropped = this.queue.splice(0, this.queue.length - this.maxQueue)
      this.report(new MinetricError(`Queue full: ${dropped.length} oldest events dropped`, 0, 'queue_full', { dropped: dropped.length }))
    }
    // A full batch goes at once; one flush sends everything queued meanwhile
    if (this.queue.length >= this.batchSize && !this.autoFlush) {
      this.autoFlush = this.flush().finally(() => {
        this.autoFlush = null
      })
    }
    this.schedule()
    return sent.id
  }

  /** Events waiting to be sent. */
  get pending(): number {
    return this.queue.length
  }

  /** Sends every queued event now. Never throws: failures are in the result (and `onError`). */
  flush(): Promise<FlushResult> {
    const run = this.chain.then(() => this.drain(), () => this.drain())
    this.chain = run
    return run
  }

  /** Stops the timer and sends what is queued. */
  async close(): Promise<FlushResult> {
    this.clearTimer()
    const result = await this.flush()
    this.clearTimer()
    return result
  }

  /**
   * History (`POST /v1/import`), sent at once in batches and not queued.
   * Joins may carry `attribution` instead of an IP; sessions may be totals.
   * Throws on a failure that retries could not get through.
   */
  async importEvents(events: ImportEvent[], options: { game?: string } = {}): Promise<FlushResult> {
    const sent = events.map(event => ({ ...event, id: event.id ?? newId(), at: timeText(event.at) }) as SentEvent)
    const result = emptyResult()
    for (let start = 0; start < sent.length; start += this.batchSize) {
      const batch = sent.slice(start, start + this.batchSize)
      addAnswer(result, batch, await this.sendBatch('/v1/import', batch, options.game ?? this.game))
    }
    return result
  }

  private schedule() {
    if (this.timer || this.queue.length === 0) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.flushIntervalMs)
    // Never keeps a Node process alive on its own
    const timer = this.timer as { unref?: () => void }
    timer.unref?.()
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async drain(): Promise<FlushResult> {
    this.clearTimer()
    const result = emptyResult()
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.batchSize)
      try {
        const answer = await this.sendBatch('/v1/events', batch, this.game)
        addAnswer(result, batch, answer)
      }
      catch (caught) {
        const error = caught instanceof MinetricError ? caught : new MinetricError(String(caught), 0, 'network')
        result.failed += batch.length
        if (error.retryable) {
          // Back at the front, same ids: the next flush sends them again
          this.queue.unshift(...batch)
          this.report(error)
          break
        }
        this.report(new MinetricError(`${batch.length} events dropped: ${error.message}`, error.status, error.code, error.details))
      }
    }
    if (result.rejected.length && this.onRejected) {
      try {
        this.onRejected(result.rejected)
      }
      catch {
        // the caller's callback: its failure is not the queue's
      }
    }
    this.schedule()
    return result
  }

  private report(error: MinetricError) {
    try {
      this.onError?.(error)
    }
    catch {
      // the caller's callback: its failure is not the queue's
    }
  }

  private async sendBatch(path: string, batch: SentEvent[], game: string | undefined): Promise<IngestAnswer> {
    const response = await this.call('POST', path, { ...(game ? { game } : {}), events: batch }, { retry: true })
    if (response.status !== 202 && response.status !== 200) throw await errorOf(response)
    return await response.json() as IngestAnswer
  }

  // ---- reads and claims -----------------------------------------------------

  /** The game's partners and sources. Kept with its ETag: an unchanged list costs a 304. */
  async partners(options: { game?: string } = {}): Promise<PartnersFeed> {
    const game = options.game ?? this.game
    const cached = this.partnersCache.get(game ?? '')
    const response = await this.call('GET', `/v1/partners${gameQuery(game)}`, undefined, {
      retry: true,
      headers: cached ? { 'If-None-Match': cached.etag } : {},
    })
    if (response.status === 304 && cached) return cached.body
    if (!response.ok) throw await errorOf(response)
    const body = await response.json() as PartnersFeed
    const etag = response.headers.get('etag')
    if (etag) this.partnersCache.set(game ?? '', { etag, body })
    return body
  }

  /** A player's attribution and state, or null when Minetric hasn't seen them. */
  async player(id: string, options: { game?: string } = {}): Promise<PlayerState | null> {
    const response = await this.call('GET', `/v1/players/${encodeURIComponent(id)}${gameQuery(options.game ?? this.game)}`, undefined, { retry: true })
    if (response.status === 404) {
      const error = await errorOf(response)
      if (error.code === 'unknown_player') return null
      throw error
    }
    if (!response.ok) throw await errorOf(response)
    return await response.json() as PlayerState
  }

  /**
   * Claims the player's welcome gift: give `reward` only on `claimed`. Not
   * retried after a lost answer (a second claim is `already_claimed`): on a
   * thrown error, read `player()` (`welcome.claimed`) before trying again.
   */
  async claim(player: string, options: { game?: string } = {}): Promise<ClaimResult> {
    const game = options.game ?? this.game
    const response = await this.call('POST', '/v1/claims', { ...(game ? { game } : {}), player }, { retry: 'rate_limit_only' })
    if (response.status === 200) {
      const body = await response.json() as { partner: string, reward: Reward }
      return { status: 'claimed', partner: body.partner, reward: body.reward }
    }
    const error = await errorOf(response)
    if (response.status === 409 && error.code === 'already_claimed') {
      const partner = (error.details as { partner?: string } | undefined)?.partner
      return partner ? { status: 'already_claimed', partner } : { status: 'already_claimed' }
    }
    if (response.status === 404 && (error.code === 'no_welcome' || error.code === 'unknown_player')) return { status: error.code }
    throw error
  }

  // ---- transport ------------------------------------------------------------

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    options: { retry: boolean | 'rate_limit_only', headers?: Record<string, string> },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...options.headers,
    }
    const text = body === undefined ? undefined : JSON.stringify(body)
    for (let attempt = 0; ; attempt++) {
      const canRetry = options.retry !== false && attempt < this.maxRetries
      let response: Response
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body: text, signal: timeoutSignal(this.timeoutMs) })
      }
      catch (caught) {
        if (canRetry && options.retry === true) {
          await sleep(this.backoff(attempt))
          continue
        }
        throw new MinetricError(`Minetric could not be reached: ${caught instanceof Error ? caught.message : String(caught)}`, 0, 'network')
      }
      const retryable = response.status === 429 || (options.retry === true && response.status >= 500)
      if (retryable && canRetry) {
        await response.body?.cancel().catch(() => {})
        await sleep(this.retryDelay(response, attempt))
        continue
      }
      return response
    }
  }

  private backoff(attempt: number): number {
    const delay = Math.min(this.maxRetryDelayMs, this.retryBaseMs * 2 ** attempt)
    return delay / 2 + Math.random() * delay / 2
  }

  private retryDelay(response: Response, attempt: number): number {
    const seconds = Number(response.headers.get('retry-after'))
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(this.maxRetryDelayMs, seconds * 1000)
    return this.backoff(attempt)
  }
}

function gameQuery(game: string | undefined): string {
  return game ? `?game=${encodeURIComponent(game)}` : ''
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined
}

async function errorOf(response: Response): Promise<MinetricError> {
  const body = await response.json().catch(() => null) as { error?: { code?: string, message?: string, details?: unknown } } | null
  const error = body?.error
  return new MinetricError(error?.message ?? `Minetric answered ${response.status}`, response.status, error?.code ?? 'http_error', error?.details)
}

function emptyResult(): FlushResult {
  return { accepted: 0, duplicates: 0, rejected: [], failed: 0 }
}

function addAnswer(result: FlushResult, batch: SentEvent[], answer: IngestAnswer) {
  result.accepted += answer.accepted ?? 0
  result.duplicates += answer.duplicates ?? 0
  for (const item of answer.rejected ?? []) {
    const event = batch[item.index]
    if (event) result.rejected.push({ event, error: item.error })
  }
}

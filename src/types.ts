/**
 * The API's shapes (https://minetric.com/docs, the app's docs/api.md). Written
 * by hand: the SDK imports nothing from the app. The app's Zod schemas
 * (shared/events.ts) are the reference; its tests run this SDK's events
 * through them.
 */

export type AuthKind = 'authenticated' | 'offline' | 'unknown'
export type PurchaseStatus = 'paid' | 'refunded' | 'chargeback' | 'disputed'

export interface Player {
  /** The game's own id: a Minecraft UUID with dashes, a Steam id, an account id. */
  id: string
  name?: string
}

export interface JoinedData {
  /** The address the player typed, as the handshake has it (Minetric normalizes it). */
  host: string
  /** The player's address: hashed on arrival, never stored. */
  ip: string
  /** Default `unknown`. */
  auth?: AuthKind
  client?: string
}

export interface SessionData {
  started_at: string
  ended_at: string
  /** Time not idle; without it the whole session counts. */
  active_seconds?: number
}

export interface MilestoneData {
  key: string
}

export type SurveyData = { partner: string, source?: never } | { source: string, partner?: never }

export interface PurchaseData {
  provider: string
  transaction: string
  line: string | number
  /** `category`: the studio's word for what it is (`rank`, `pass`, `cosmetic`), what the Sales page groups by. */
  product: { id: string, name?: string, category?: string }
  /** Minor units, tax included (`1299` = 12.99); with `premium`, the price in the premium currency's units. */
  gross: number
  /** Minor units, default 0 (always 0 with `premium`). */
  tax?: number
  /** ISO 4217 (`EUR`); with `premium`, the premium currency's code (`gems`). */
  currency: string
  /** Paid in the game's premium currency (gems…): counted as spent, never as revenue, and books nothing. Default false. */
  premium?: boolean
  code?: string
  /** Default `paid`. */
  status?: PurchaseStatus
}

export interface PurchaseStatusData {
  provider: string
  transaction: string
  line: string | number
  status: PurchaseStatus
}

interface Envelope {
  /** Unique in the business; made for you when left out. Sending it again is a no-op. */
  id?: string
  /** When it happened; now when left out. */
  at?: string | Date
  player: Player
}

export type MinetricEvent
  = | Envelope & { type: 'player.joined', data: JoinedData }
    | Envelope & { type: 'player.session', data: SessionData }
    | Envelope & { type: 'player.milestone', data: MilestoneData }
    | Envelope & { type: 'player.survey', data: SurveyData }
    | Envelope & { type: 'purchase', data: PurchaseData }
    | Envelope & { type: 'purchase.status', data: PurchaseStatusData }

/** `attribution` of an imported join. */
export type ImportAttribution = { partner: string } | { source: string } | { none: true }

export interface ImportJoinedData {
  host?: string
  ip?: string
  auth?: AuthKind
  client?: string
  attribution?: ImportAttribution
}

export interface SessionTotalData {
  total_active_seconds: number
  sessions?: number
  days?: { day: string, active_seconds: number, sessions?: number }[]
}

export type ImportEvent
  = | Envelope & { type: 'player.joined', data: ImportJoinedData }
    | Envelope & { type: 'player.session', data: SessionData | SessionTotalData }
    | Exclude<MinetricEvent, { type: 'player.joined' | 'player.session' }>

/** An event as sent: id and time filled in. */
export type SentEvent = (MinetricEvent | ImportEvent) & { id: string, at: string }

export interface EventError {
  code: 'invalid_event' | 'unknown_type' | 'invalid_data' | string
  message: string
  details?: { path: string, message: string }[]
}

export interface IngestAnswer {
  accepted: number
  duplicates: number
  rejected: { index: number, error: EventError }[]
}

export interface PartnersFeed {
  game: { slug: string, hosts: string[], partner_hosts: string[] }
  partners: {
    id: string
    slug: string
    name: string
    hosts: string[]
    code: string | null
    welcome: {
      reward: Reward
      npc?: { name: string, lines: Record<string, string[][]> }
      skin?: { value: string, signature: string }
      [key: string]: unknown
    } | null
    updated_at: string
  }[]
  sources: { id: string, name: string, hosts: string[] }[]
}

export interface Reward {
  id: string
  name: string
  /** What the game reads to give it (its own format). */
  payload: unknown
}

export interface PlayerState {
  id: string
  first_seen_at: string
  source: { kind: string, partner?: string, [key: string]: unknown } | null
  qualification: 'pending' | 'qualified' | 'not_qualified' | 'rejected' | 'review'
  welcome: { partner: string, reward_id: string, claimed: boolean } | null
  [key: string]: unknown
}

export type ClaimResult
  = | { status: 'claimed', partner: string, reward: Reward }
    | { status: 'already_claimed', partner?: string }
    | { status: 'no_welcome' }
    | { status: 'unknown_player' }

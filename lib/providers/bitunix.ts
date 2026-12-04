import crypto from 'crypto'
import { decryptSecret } from '../crypto'
import type { Trade } from '../hyperliquid'
import type { Connection, ConnectionSyncResult } from './types'

/**
 * Bitunix isn't part of ccxt, so it gets a hand-written client for its futures OpenAPI
 * (https://www.bitunix.com/api-docs/futures/). Connections are still stored as type "ccxt"
 * with exchangeId "bitunix" so the existing "Börse (API)" settings form works unchanged.
 * Only futures are covered: Bitunix doesn't document a spot account endpoint.
 */
export const BITUNIX_EXCHANGE_ID = 'bitunix'

const BASE_URL = 'https://fapi.bitunix.com'
const MARGIN_COINS = ['USDT', 'USDC']
const HISTORY_PAGE_SIZE = 100
const HISTORY_MAX_PAGES = 20

interface Credentials {
  apiKey: string
  secret: string
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

async function signedGet<T>(creds: Credentials, path: string, params: Record<string, string | number> = {}): Promise<T> {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== '' && v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const nonce = crypto.randomBytes(16).toString('hex')
  const timestamp = String(Date.now())
  // Signature: digest = sha256(nonce + timestamp + apiKey + sortedQuery(key+value, no separators) + body),
  // sign = sha256(digest + secret). GET requests have an empty body.
  const queryForSign = entries.map(([k, v]) => k + v).join('')
  const digest = sha256(nonce + timestamp + creds.apiKey + queryForSign)
  const sign = sha256(digest + creds.secret)

  const qs = new URLSearchParams(entries as [string, string][]).toString()
  const res = await fetch(`${BASE_URL}${path}${qs ? `?${qs}` : ''}`, {
    headers: {
      'api-key': creds.apiKey,
      nonce,
      timestamp,
      sign,
      'Content-Type': 'application/json',
      language: 'en-US'
    }
  })
  if (!res.ok) throw new Error(`Bitunix ${path} HTTP ${res.status}`)
  const json = (await res.json()) as { code: number; msg: string; data: T }
  // Bitunix reports errors with HTTP 200 and a non-zero code.
  if (json.code !== 0) throw new Error(`Bitunix ${path}: ${json.msg || 'error'} (code ${json.code})`)
  return json.data
}

interface BitunixAccount {
  marginCoin: string
  available: string
  frozen: string
  margin: string
  transfer: string
  crossUnrealizedPNL: string
  isolationUnrealizedPNL: string
  bonus: string
}

interface BitunixOpenPosition {
  positionId: string
  symbol: string
  qty: string
  entryValue: string
  side: 'LONG' | 'SHORT'
  leverage: number
  fee: string
  funding: string
  realizedPNL: string
  margin: string
  unrealizedPNL: string
  liqPrice: string
  avgOpenPrice: string
  ctime: number | string
}

interface BitunixHistoryPosition {
  positionId: string
  symbol: string
  maxQty: string
  entryPrice: string
  closePrice: string
  side: 'LONG' | 'SHORT'
  leverage: number
  fee: string
  funding: string
  realizedPNL: string
  ctime: number | string
  mtime: number | string
}

const num = (v: unknown) => {
  const n = parseFloat(String(v ?? ''))
  return Number.isFinite(n) ? n : 0
}

const iso = (ms: number | string) => new Date(Number(ms) || Date.now()).toISOString()

/** "BTCUSDT" → "BTC", so trades line up with the coin naming used elsewhere (and Hyperliquid candles). */
function coinOf(symbol: string): string {
  for (const quote of MARGIN_COINS) {
    if (symbol.endsWith(quote) && symbol.length > quote.length) return symbol.slice(0, -quote.length)
  }
  return symbol
}

async function fetchAccounts(creds: Credentials): Promise<BitunixAccount[]> {
  const accounts: BitunixAccount[] = []
  for (const marginCoin of MARGIN_COINS) {
    try {
      const data = await signedGet<BitunixAccount[] | BitunixAccount>(creds, '/api/v1/futures/account', { marginCoin })
      if (Array.isArray(data)) accounts.push(...data)
      else if (data) accounts.push(data)
    } catch (err) {
      // USDT is the main margin coin; a USDC-margined account may simply not exist.
      if (marginCoin === 'USDT') throw err
    }
  }
  return accounts
}

async function fetchHistoryPositions(creds: Credentials): Promise<BitunixHistoryPosition[]> {
  const all: BitunixHistoryPosition[] = []
  for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
    const data = await signedGet<{ positionList: BitunixHistoryPosition[]; total: number }>(
      creds,
      '/api/v1/futures/position/get_history_positions',
      { skip: page * HISTORY_PAGE_SIZE, limit: HISTORY_PAGE_SIZE }
    )
    const list = data?.positionList || []
    all.push(...list)
    if (list.length < HISTORY_PAGE_SIZE || all.length >= Number(data?.total || 0)) break
  }
  return all
}

function credentialsFor(connection: Pick<Connection, 'label' | 'apiKeyEnc' | 'apiSecretEnc'>): Credentials {
  if (!connection.apiKeyEnc || !connection.apiSecretEnc) {
    throw new Error(`Connection "${connection.label}" has no API key/secret configured`)
  }
  return { apiKey: decryptSecret(connection.apiKeyEnc), secret: decryptSecret(connection.apiSecretEnc) }
}

export const bitunixTradeExternalId = (connectionId: string, positionId: string) => `${connectionId}-bitunix-${positionId}`

export interface BitunixLivePosition {
  unrealizedPnl: number
  roePct: number | null
  leverage: number | null
  liquidationPrice: number | null
  margin: number | null
  fundingFee: number
}

/**
 * Live values for every open position, keyed by the trade's externalId — the persisted values go
 * stale between syncs (PnL moves with the price), so /api/trades overlays these, mirroring what it
 * does for Hyperliquid wallets.
 */
export async function fetchBitunixLivePositions(
  connection: Pick<Connection, 'id' | 'label' | 'apiKeyEnc' | 'apiSecretEnc'>
): Promise<Map<string, BitunixLivePosition>> {
  const positions = await signedGet<BitunixOpenPosition[]>(credentialsFor(connection), '/api/v1/futures/position/get_pending_positions')
  const byId = new Map<string, BitunixLivePosition>()
  for (const p of positions || []) {
    const unrealizedPnl = num(p.unrealizedPNL)
    const margin = num(p.margin)
    const liq = num(p.liqPrice)
    byId.set(bitunixTradeExternalId(connection.id, p.positionId), {
      unrealizedPnl,
      roePct: margin > 0 ? (unrealizedPnl / margin) * 100 : null,
      leverage: Number(p.leverage) || null,
      liquidationPrice: liq > 0 ? liq : null,
      margin: margin || null,
      fundingFee: -num(p.funding)
    })
  }
  return byId
}

export async function syncBitunixConnection(connection: Connection): Promise<ConnectionSyncResult> {
  const creds = credentialsFor(connection)

  const [accounts, openPositions, history] = await Promise.all([
    fetchAccounts(creds),
    signedGet<BitunixOpenPosition[]>(creds, '/api/v1/futures/position/get_pending_positions'),
    fetchHistoryPositions(creds)
  ])

  // Equity = free + order-locked + position margin + unrealized PnL (bonus excluded, it isn't withdrawable money).
  let cashEquity = 0
  let cashWithdrawable = 0
  for (const a of accounts) {
    cashEquity += num(a.available) + num(a.frozen) + num(a.margin) + num(a.crossUnrealizedPNL) + num(a.isolationUnrealizedPNL)
    cashWithdrawable += num(a.transfer)
  }

  const closed: Trade[] = history.map((p) => {
    const size = num(p.maxQty)
    const entryPrice = num(p.entryPrice)
    const fee = Math.abs(num(p.fee))
    return {
      externalId: bitunixTradeExternalId(connection.id, p.positionId),
      wallet: '',
      coin: coinOf(p.symbol),
      side: p.side === 'SHORT' ? 'short' : 'long',
      status: 'closed',
      entryPrice,
      exitPrice: num(p.closePrice) || null,
      size,
      notional: size * entryPrice,
      // Match the Hyperliquid convention: pnl is net of trading fees, funding tracked separately.
      pnl: num(p.realizedPNL) - fee,
      fee,
      fillsCount: 0,
      openedAt: iso(p.ctime),
      closedAt: iso(p.mtime),
      leverage: null,
      liquidationPrice: null,
      margin: null,
      fundingFee: null
    }
  })

  const open: Trade[] = (openPositions || []).map((p) => {
    const size = num(p.qty)
    const entryPrice = num(p.avgOpenPrice)
    const fee = Math.abs(num(p.fee))
    const liq = num(p.liqPrice)
    return {
      externalId: bitunixTradeExternalId(connection.id, p.positionId),
      wallet: '',
      coin: coinOf(p.symbol),
      side: p.side === 'SHORT' ? 'short' : 'long',
      status: 'open',
      entryPrice,
      exitPrice: null,
      size,
      notional: num(p.entryValue) || size * entryPrice,
      pnl: num(p.realizedPNL) - fee,
      fee,
      fillsCount: 0,
      openedAt: iso(p.ctime),
      closedAt: null,
      leverage: Number(p.leverage) || null,
      liquidationPrice: liq > 0 ? liq : null,
      margin: num(p.margin) || null,
      // Bitunix reports funding as a signed P&L amount; the dashboard expects paid = positive.
      fundingFee: -num(p.funding)
    }
  })

  return { trades: [...closed, ...open], holdings: [], transactions: [], cashEquity, cashWithdrawable }
}

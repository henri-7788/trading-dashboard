import ccxt, { Exchange } from 'ccxt'
import { decryptSecret } from '../crypto'
import type { Connection, ConnectionSyncResult, HoldingSnapshot, TransactionRecord } from './types'
import { BITUNIX_EXCHANGE_ID } from './bitunix'

/**
 * Every exchange id ccxt can talk to — the full "add any exchange" list for Settings — plus
 * exchanges ccxt lacks that have a hand-written provider (Bitunix).
 */
export const SUPPORTED_EXCHANGES: string[] = [...ccxt.exchanges, BITUNIX_EXCHANGE_ID].sort()

export function isSupportedExchange(id: string): boolean {
  return id === BITUNIX_EXCHANGE_ID || Object.prototype.hasOwnProperty.call(ccxt, id)
}

function buildExchange(connection: Connection) {
  const ExchangeClass = (ccxt as unknown as Record<string, new (config: Record<string, unknown>) => Exchange>)[
    connection.exchangeId
  ]
  if (!ExchangeClass) throw new Error(`Unknown exchange "${connection.exchangeId}"`)

  const config: Record<string, unknown> = { enableRateLimit: true }
  if (connection.apiKeyEnc) config.apiKey = decryptSecret(connection.apiKeyEnc)
  if (connection.apiSecretEnc) config.secret = decryptSecret(connection.apiSecretEnc)
  if (connection.passwordEnc) config.password = decryptSecret(connection.passwordEnc)

  const exchange = new ExchangeClass(config)

  // ccxt races address families with a 10ms per-attempt budget (Happy Eyeballs). On networks
  // without working IPv6, the IPv4 handshake regularly takes longer than 10ms, so every attempt
  // aborts and requests fail with "fetch failed" (AggregateError ETIMEDOUT). Give each attempt
  // a realistic budget instead.
  const withDispatcher = exchange as unknown as { getDispatcherOptions: (isPlainAgent?: boolean) => Record<string, unknown> }
  const baseDispatcherOptions = withDispatcher.getDispatcherOptions.bind(exchange)
  withDispatcher.getDispatcherOptions = (isPlainAgent?: boolean) => ({
    ...baseDispatcherOptions(isPlainAgent),
    autoSelectFamilyAttemptTimeout: 250
  })

  return exchange
}

/**
 * Syncs a ccxt-backed exchange connection: fetchBalance is the source of truth for current
 * holdings (works uniformly across exchanges), and fetchMyTrades per configured symbol builds
 * the transaction journal where the exchange supports it. Not every exchange supports scanning
 * trade history without a symbol, so symbols to sync are configured per connection.
 */
export async function syncCcxtConnection(connection: Connection): Promise<ConnectionSyncResult> {
  const exchange = buildExchange(connection)

  const balance = await exchange.fetchBalance()
  const totals = (balance.total || {}) as Record<string, number>
  const holdings: HoldingSnapshot[] = Object.entries(totals)
    .filter(([, qty]) => Number.isFinite(qty) && Math.abs(qty) > 1e-8)
    .map(([symbol, qty]) => ({
      connectionId: connection.id,
      symbol,
      assetClass: 'crypto' as const,
      quantity: qty,
      avgCost: null
    }))

  // Bitvavo's fetchBalance only covers the trading wallet (GET /balance) and never
  // includes funds locked in staking, which lives in a separate wallet exposed via
  // GET /stakingBalance. ccxt doesn't wrap that endpoint, so call it via its implicit
  // method and fold the staked amounts into the matching holding.
  if (connection.exchangeId === 'bitvavo' && typeof (exchange as unknown as Record<string, unknown>).privateGetStakingBalance === 'function') {
    try {
      const staking = (await (exchange as unknown as { privateGetStakingBalance: () => Promise<Array<{ symbol: string; amount: string }>> }).privateGetStakingBalance()) || []
      for (const entry of staking) {
        const qty = Number(entry.amount)
        if (!Number.isFinite(qty) || Math.abs(qty) <= 1e-8) continue
        const existing = holdings.find((h) => h.symbol === entry.symbol)
        if (existing) {
          existing.quantity += qty
        } else {
          holdings.push({
            connectionId: connection.id,
            symbol: entry.symbol,
            assetClass: 'crypto' as const,
            quantity: qty,
            avgCost: null
          })
        }
      }
    } catch (err) {
      console.error(`fetchStakingBalance failed for ${connection.label}`, err)
    }
  }

  const transactions: TransactionRecord[] = []
  const symbols = connection.symbols
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  if (symbols.length > 0 && exchange.has['fetchMyTrades']) {
    for (const symbol of symbols) {
      try {
        const trades = await exchange.fetchMyTrades(symbol)
        for (const t of trades) {
          if (!t.id || !t.side || !t.amount || !t.price) continue
          transactions.push({
            source: connection.id,
            externalId: `${connection.id}-${t.id}`,
            symbol,
            name: '',
            assetClass: 'crypto',
            side: t.side === 'sell' ? 'sell' : 'buy',
            quantity: t.amount,
            price: t.price,
            fee: t.fee?.cost || 0,
            executedAt: new Date(t.timestamp || Date.now()).toISOString(),
            notes: ''
          })
        }
      } catch (err) {
        console.error(`fetchMyTrades failed for ${connection.label} ${symbol}`, err)
      }
    }
  }

  return { trades: [], holdings, transactions, cashEquity: 0, cashWithdrawable: 0 }
}

/** Fetches a live last price for a crypto symbol, trying common USD-quoted pairs. */
export async function fetchCryptoLastPrice(symbol: string, exchangeId = 'binance'): Promise<number | null> {
  try {
    const ExchangeClass = (ccxt as unknown as Record<string, new (config: Record<string, unknown>) => Exchange>)[
      exchangeId
    ]
    if (!ExchangeClass) return null
    const exchange = new ExchangeClass({ enableRateLimit: true })
    for (const quote of ['USDT', 'USD', 'USDC']) {
      const pair = `${symbol}/${quote}`
      try {
        const ticker = await exchange.fetchTicker(pair)
        if (typeof ticker.last === 'number') return ticker.last
      } catch {
        continue
      }
    }
    return null
  } catch (err) {
    console.error(`price lookup failed for ${symbol}`, err)
    return null
  }
}

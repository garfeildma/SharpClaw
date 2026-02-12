# SharpClaw — Architecture & Contributing Guide

Detailed technical documentation for contributors. For a high-level overview, see [README.md](./README.md).

---

## Table of Contents

- [System Architecture](#system-architecture)
- [Source Tree](#source-tree)
- [Data Flow](#data-flow)
- [Module Reference](#module-reference)
  - [Token Discovery](#token-discovery)
  - [Analysis](#analysis)
  - [Strategies](#strategies)
  - [Risk Management](#risk-management)
  - [Execution](#execution)
  - [Notifications](#notifications)
  - [Database](#database)
- [Quantitative Methods](#quantitative-methods)
- [Design Decisions](#design-decisions)
- [Academic References](#academic-references)

---

## System Architecture

```
                         ┌─────────────────────────────────────┐
                         │         Token Discovery Layer       │
                         │  Raydium Monitor  │  Pump.fun WS    │
                         │  Trending Scanner │  Watchlist       │
                         └────────────┬──────┴─────────────────┘
                                      │ new token events
                         ┌────────────▼──────────────────────┐
                         │        Strategy Manager           │
                         │  ┌─────────┬──────────┬────────┐  │
                         │  │ Sniper  │ Momentum │ Sentim.│  │
                         │  │ (<30s)  │ (tech)   │ (NLP)  │  │
                         │  └────┬────┴────┬─────┴───┬────┘  │
                         │       │    AI Arbitration  │       │
                         │       └────────┬───────────┘       │
                         └────────────────┼───────────────────┘
                                          │ trade signals
                    ┌─────────────────────▼──────────────────────┐
                    │           Risk Management Layer            │
                    │  Position Sizer │ Circuit Breaker           │
                    │  Dynamic Stop   │ Graduated Take-Profit     │
                    │  Break-Even     │ Adaptive Feedback          │
                    └─────────────────┬──────────────────────────┘
                                      │ sized orders
                    ┌─────────────────▼──────────────────────┐
                    │          Execution Layer               │
                    │  Jupiter DEX │ Solana RPC │ SQLite DB   │
                    │  Notifications │ Slippage Guard           │
                    └────────────────────────────────────────┘
```

Event-driven pipeline: discovery modules emit token events → strategy manager evaluates in parallel → risk layer sizes and constrains → execution routes through Jupiter.

All state persisted to SQLite (`bun:sqlite`) with WAL journaling. Positions, trades, P&L, and per-strategy statistics survive restarts.

---

## Source Tree

```
src/
├── index.ts                    # Entry point, wires all modules
├── config.ts                   # Environment-driven configuration
├── logger.ts                   # Structured logging
│
├── detection/                  # Token discovery layer
│   ├── raydium-monitor.ts      # Raydium AMM pool creation events
│   ├── pumpfun-monitor.ts      # Pump.fun WebSocket feed
│   ├── trending-scanner.ts     # Periodic trending token scan
│   └── token-filter.ts         # Safety filters (rug check, honeypot)
│
├── analysis/                   # Signal generation
│   ├── sentiment.ts            # Social sentiment (xAI Grok / Twitter / DexScreener)
│   ├── technical.ts            # RSI, MACD, volume, buy pressure
│   └── rugcheck.ts             # Rug pull detection heuristics
│
├── strategy/                   # Trading strategies
│   ├── manager.ts              # Strategy orchestration + AI arbitration
│   ├── sniper.ts               # New pool sniper (<30s)
│   ├── momentum.ts             # Technical momentum
│   └── sentiment-trader.ts     # Social sentiment trader
│
├── risk/                       # Risk management
│   ├── position-sizer.ts       # Risk-normalized position sizing
│   ├── stop-loss.ts            # Dynamic 3-phase stop-loss engine
│   ├── circuit-breaker.ts      # Portfolio-level protection
│   └── adaptive.ts             # Self-evolving strategy parameters
│
├── core/                       # Blockchain interaction
│   ├── connection.ts           # Solana RPC connection management
│   ├── wallet.ts               # Wallet operations
│   └── swap.ts                 # Jupiter swap execution
│
├── notifications.ts            # Trade/alert push notifications
│
└── db/                         # Persistence
    ├── database.ts             # SQLite schema + queries
    └── models.ts               # TypeScript interfaces for DB records
```

---

## Data Flow

### Trade Lifecycle

```
1. Discovery
   raydium-monitor / pumpfun-monitor / trending-scanner
   └─► emits { mint, symbol, poolAge, ... }

2. Safety Filter
   token-filter.ts
   └─► mint authority, freeze authority, rug score, top holders, honeypot sim
   └─► reject or pass through

3. Strategy Evaluation (parallel)
   ├─ sniper.ts        → confidence score (if pool < 30s)
   ├─ momentum.ts      → confidence score (RSI/MACD/volume composite)
   └─ sentiment-trader.ts → confidence score (NLP + hype)

4. AI Arbitration (if borderline 0.15-0.30)
   manager.ts → Claude holistic evaluation

5. Risk Sizing
   position-sizer.ts
   └─► target_risk = max_position * confidence * (reference_stop / 100)
   └─► position_size = target_risk / (strategy_stop / 100)

6. Execution
   swap.ts → Jupiter quote → swap transaction → confirm on Solana

7. Position Management (continuous loop)
   stop-loss.ts → phase 1/2/3 stop computation every 10s
   └─► graduated take-profit at +50/100/200%
   └─► break-even floor at +30% peak

8. Close
   swap.ts → sell transaction
   └─► update strategy_stats → adaptive.ts recalculates parameters
```

### Sentiment Data Flow

```
analyzeSentiment(symbol, mint)
│
├─► [XAI_API_KEY set?] ──► fetchGrokSentiment()
│   POST https://api.x.ai/v1/responses
│   model: grok-4-1-fast
│   tools: [{ type: "x_search", from_date: <24h ago> }]
│   └─► returns SentimentResult directly
│
├─► [TWITTER_BEARER_TOKEN set?] ──► fetchTweets()
│   GET https://api.twitter.com/2/tweets/search/recent
│   └─► Claude classifies corpus ──► SentimentResult
│
└─► [fallback] ──► fetchDexScreenerSocial()
    GET https://api.dexscreener.com/latest/dex/tokens/{mint}
    └─► synthetic posts from metrics ──► Claude classifies ──► SentimentResult
```

---

## Module Reference

### Token Discovery

#### `detection/raydium-monitor.ts`

Subscribes to Raydium AMM `initialize2` instructions via Solana WebSocket. Emits pool creation events with mint address, initial liquidity, and timestamp.

#### `detection/pumpfun-monitor.ts`

WebSocket connection to Pump.fun for real-time token launches. Provides mint, symbol, and metadata.

#### `detection/trending-scanner.ts`

Periodic scan (configurable interval) for tokens gaining traction across DEX aggregators. Catches tokens that weren't sniped at launch but are showing momentum.

#### `detection/token-filter.ts`

Safety pipeline before any trade entry:
1. **Mint authority** — reject if not revoked (creator can inflate supply)
2. **Freeze authority** — reject if present (creator can freeze accounts)
3. **RugCheck API** — third-party risk score (0-100)
4. **Top holder concentration** — flag if any wallet holds >30% of supply
5. **Honeypot simulation** — simulate a sell to verify the token is actually sellable

### Analysis

#### `analysis/sentiment.ts`

Social sentiment scoring with prioritized fallback chain:
1. xAI Grok `x_search` (single call, preferred)
2. Twitter API v2 + Claude NLP (two calls)
3. DexScreener synthetic metrics + Claude NLP

All paths return `SentimentResult`:
```typescript
interface SentimentResult {
  score: number;      // -100 to +100
  label: 'bullish' | 'bearish' | 'neutral';
  confidence: number; // 0.0 to 1.0
  summary: string;
  tweetCount: number;
}
```

#### `analysis/technical.ts`

Technical indicators computed on OHLCV data (Birdeye primary, DexScreener fallback):
- **RSI**: 14-period Wilder RSI. Oversold < 30, overbought > 70.
- **MACD**: 12/26/9 parameterization. Bullish/bearish crossover detection.
- **Volume trend**: Increasing/decreasing/stable over lookback window.
- **Buy pressure**: % of buy-side transactions in last hour.

#### `analysis/rugcheck.ts`

Rug pull heuristics. Queries on-chain data and RugCheck API. Returns a composite safety score that the token filter uses for entry gating.

### Strategies

#### `strategy/manager.ts`

Orchestrates all strategies in parallel. Handles:
- Routing token events to appropriate strategies
- AI arbitration for borderline signals (Claude meta-evaluation)
- Applying adaptive confidence scaling before passing to risk layer

#### `strategy/sniper.ts`

New pool sniper. Activates only for pools < 30 seconds old. Fixed 50% confidence, 40% initial stop. The highest-risk, highest-potential-reward strategy.

**Signal weights:**
Entry is binary (pool age < threshold + passes safety filter), not scored. The risk is managed entirely through wide stops and small position sizes.

#### `strategy/momentum.ts`

Technical momentum. Composite confidence signal:

| Signal | Weight | Condition |
|--------|--------|-----------|
| Technical overall | +0.40 | `strong_buy` from RSI + MACD |
| | +0.20 | `buy` signal |
| Volume trend | +0.15 | Volume increasing |
| 1h price momentum | +0.15 | +20% to +100% |
| Buy pressure | +0.10 | >65% buys |
| RSI overbought | -0.20 | RSI > 80 |

Minimum threshold: 0.30.

#### `strategy/sentiment-trader.ts`

Social sentiment trader. Consumes `SentimentResult` from analysis module.

| Signal | Weight | Condition |
|--------|--------|-----------|
| Bullish NLP sentiment | +0.30 | Bullish with >60% confidence |
| Hype score | +0.30 | > 70/100 |
| | +0.15 | 40-70 |
| Social activity | +0.10 | >10 posts in window |
| Bearish sentiment | skip | Immediate disqualification |

### Risk Management

#### `risk/position-sizer.ts`

Risk-normalized sizing formula:
```
target_risk_sol = max_position * confidence * (reference_stop / 100)
position_size   = target_risk_sol / (strategy_stop / 100)
```

Ensures equal SOL at risk across strategies regardless of stop width.

| Strategy | Stop | Position @ 0.5 confidence | SOL at Risk |
|----------|------|---------------------------|-------------|
| Sniper | 40% | 0.125 SOL | 0.050 SOL |
| Momentum | 20% | 0.250 SOL | 0.050 SOL |
| Sentiment | 25% | 0.200 SOL | 0.050 SOL |

#### `risk/stop-loss.ts`

Three-phase dynamic stop-loss engine:

| Phase | Behavior | Trigger |
|-------|----------|---------|
| Initial | Wide stop accommodates early volatility | Position open |
| Settling | Linear interpolation from initial → settled | Time-based window |
| Trailing | Tracks peak price minus fixed % | Gain > 10% or settling complete |

Properties:
- **Monotonic ratchet**: stop can only increase
- **Break-even floor**: activates at +30% peak gain
- **Gain-triggered trailing**: +10% gain → immediate trailing mode

Per-strategy parameters:

| Strategy | Initial | Settled | Settling Window | Trailing | Break-Even |
|----------|---------|---------|-----------------|----------|------------|
| Sniper | 40% | 25% | 2-5 min | 20% | +30% |
| Momentum | 20% | 20% | N/A | 15% | +30% |
| Sentiment | 25% | 20% | 1-3 min | 18% | +30% |

#### `risk/circuit-breaker.ts`

Portfolio-level protection:

| Trigger | Cooldown |
|---------|----------|
| Daily loss > `maxDailyLossPct` (5%) | 1 hour |
| Last 5 positions net loss > 50% of daily limit | 30 min |
| Total exposure >= `maxTotalExposurePct` (20%) | Until exposure drops |
| Manual `/pause` | Until `/resume` |

Triggers on cumulative realized P&L, not win/loss count.

#### `risk/adaptive.ts`

Self-evolving strategy parameters. Reads from `strategy_stats` table.

**Confidence scaling:**
```
avgTradeSize    = (total_win_sol + total_loss_sol) / trade_count
normalizedExp   = expectancy / avgTradeSize
confidenceScale = clamp(1.0 + normalizedExp, 0.3, 1.5)
```

**Stop-loss tuning:**

| Pattern | Detection | Adjustment |
|---------|-----------|------------|
| Noise stop-outs | Loss rate >60%, avg loss < 80% avg win | Widen up to +10 pct pts |
| Oversized losses | Loss rate <40%, avg loss > 1.5x avg win | Tighten up to -5 pct pts |

**Auto-disable (z-test):**
```
Var = winRate * avgWin^2 + lossRate * avgLoss^2 - expectancy^2
z   = expectancy / (sqrt(Var) / sqrt(N))
```
If z < -1.65 after 20+ trades → strategy disabled (95% confidence of negative expectancy).

### Execution

#### `core/connection.ts`

Solana RPC connection management. Handles endpoint configuration, WebSocket subscriptions, and connection health monitoring.

#### `core/wallet.ts`

Wallet operations: balance queries, token account lookups, transaction signing.

#### `core/swap.ts`

Jupiter DEX aggregator integration. Uses `lite-api.jup.ag/swap/v1` for quote and swap execution. Includes slippage guard (max `MAX_SLIPPAGE_BPS`).

### Notifications

#### `notifications.ts`

Push notifications for trade entries, exits, stop-loss triggers, take-profit stages, circuit breaker activations, and errors. Always logs via the structured logger. Optionally sends to Telegram via direct API fetch if `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set in the environment (no external dependency required).

### Database

#### `db/database.ts`

SQLite schema (via `bun:sqlite`), WAL mode enabled. Tables:
- `positions` — open and closed positions
- `trades` — individual trade records
- `strategy_stats` — per-strategy performance aggregates
- `watchlist` — user watchlist entries

#### `db/models.ts`

TypeScript interfaces mirroring database records. Used throughout the codebase for type safety.

---

## Quantitative Methods

### Technical Indicators

| Indicator | Parameters | Reference |
|-----------|-----------|-----------|
| RSI | 14-period Wilder | Wilder (1978) |
| MACD | 12/26/9 | Appel (1979) |
| Volume trend | Bucket comparison over lookback | Karpoff (1987) |
| Buy pressure | 1h buy % | Chordia, Roll & Subrahmanyam (2002) |

### Hype Composite Score

Normalized 0-100 metric:

| Component | Max Points | Threshold |
|-----------|-----------|-----------|
| 24h volume | 30 | >$100k = 30, >$10k = 15 |
| 1h price momentum | 25 | >50% = 25, >20% = 15 |
| 1h buy count | 25 | >100 = 25, >30 = 15 |
| Liquidity depth | 20 | >$50k = 20, >$10k = 10 |

### Performance Tracking

Per-strategy expectancy tracked in `strategy_stats`:
```
Expectancy = (win_rate * avg_win) - (loss_rate * avg_loss)
R:R        = avg_win / avg_loss
```

Visible via `/pnl` command with confidence scale, stop adjustment, and strategy status.

---

## Design Decisions

### Why R:R Over Win Rate

Meme-coin return distributions are leptokurtic (heavy-tailed). A 30% win rate with 5:1 R:R produces 4x the expected value of a 60% win rate with 1:1 R:R. This is Taleb's barbell strategy applied to crypto micro-caps.

### Why Graduated Take-Profit

Full exit at a single threshold requires knowing the terminal price — impossible in practice. The 25/25/25/25 staged exit minimizes worst-case regret across all possible outcomes (Savage's minimax regret criterion).

### Why Time-Based Stop Settling

Newly created tokens exhibit a volatility term structure: variance decreases as pool age increases (more participants, deeper liquidity). Linear interpolation from wide to tight stop mirrors this structure.

### Why SQLite

Single-binary deployment, in-process latency, WAL concurrency, portable backup via rsync. Acceptable tradeoff: no horizontal scaling, but the bot runs single-wallet.

### Why Bun

Native `bun:sqlite` (no native compilation), sub-100ms startup, direct `.ts` execution. Tradeoff: smaller ecosystem, occasional compatibility shims.

---

## Configuration Reference

### Trading Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `MAX_POSITION_SIZE_SOL` | 0.5 | Maximum SOL per position |
| `MAX_TOTAL_EXPOSURE_PCT` | 20 | Max % of balance in open positions |
| `MAX_DAILY_LOSS_PCT` | 5 | Daily loss limit (triggers circuit breaker) |
| `MAX_SLIPPAGE_BPS` | 500 | Max acceptable slippage (basis points) |

### Take-Profit Stages

| Stage | Trigger | Sell Amount |
|-------|---------|-------------|
| 1 | +50% | 25% of initial |
| 2 | +100% | 25% of initial |
| 3 | +200% | 25% of initial |
| Final | Trailing stop | Remaining 25% |

---

## Academic References

[1] Lehar, A., & Parlour, C. A. (2021). "Decentralized exchanges." *Working Paper, University of Calgary*. SSRN: 3905316

[2] Kyle, A. S. (1985). "Continuous auctions and insider trading." *Econometrica*, 53(6), 1315-1335.

[3] Capponi, A., & Jia, R. (2021). "The adoption of blockchain-based decentralized exchanges." *arXiv:2103.08842*.

[4] Kelly, J. L. (1956). "A new interpretation of information rate." *Bell System Technical Journal*, 35(4), 917-926.

[5] Jegadeesh, N., & Titman, S. (1993). "Returns to buying winners and selling losers." *The Journal of Finance*, 48(1), 65-91.

[6] Barberis, N., Shleifer, A., & Vishny, R. (1998). "A model of investor sentiment." *Journal of Financial Economics*, 49(3), 307-343.

[7] Campbell, J. Y., Grossman, S. J., & Wang, J. (1993). "Trading volume and serial correlation in stock returns." *QJE*, 108(4), 905-939.

[8] De Bondt, W. F. M., & Thaler, R. (1985). "Does the stock market overreact?" *The Journal of Finance*, 40(3), 793-805.

[9] Sornette, D. (2003). *Why Stock Markets Crash*. Princeton University Press.

[10] Barber, B. M., & Odean, T. (2008). "All that glitters." *The Review of Financial Studies*, 21(2), 785-818.

[11] Ante, L. (2023). "How Elon Musk's Twitter activity moves cryptocurrency markets." *Technological Forecasting and Social Change*, 186, 122112.

[12] Loughran, T., & McDonald, B. (2011). "When is a liability not a liability?" *The Journal of Finance*, 66(1), 35-65.

[13] Baker, M., & Wurgler, J. (2006). "Investor sentiment and the cross-section of stock returns." *The Journal of Finance*, 61(4), 1645-1680.

[14] Shiller, R. J. (2017). "Narrative economics." *American Economic Review*, 107(4), 967-1004.

[15] Wolpert, D. H. (1992). "Stacked generalization." *Neural Networks*, 5(2), 241-259.

[16] Shiryaev, A. N., Xu, Z. Q., & Zhou, X. Y. (2008). "Thou shalt buy and hold." *Quantitative Finance*, 8(8), 765-776.

[17] Grossman, S. J., & Zhou, Z. (1993). "Optimal investment strategies for controlling drawdowns." *Mathematical Finance*, 3(3), 241-276.

[18] Biais, B., Hillion, P., & Spatt, C. (1999). "Price discovery and learning during the preopening period." *JPE*, 107(6), 1218-1248.

[19] Almgren, R., & Chriss, N. (2001). "Optimal execution of portfolio transactions." *Journal of Risk*, 3, 5-39.

[20] Kahneman, D., & Tversky, A. (1979). "Prospect theory." *Econometrica*, 47(2), 263-291.

[21] Bruder, B., & Roncalli, T. (2012). "Managing risk exposures using the risk budgeting approach." *Lyxor Working Paper*. SSRN: 2009778.

[22] Thorp, E. O. (2006). "The Kelly criterion in blackjack, sports betting, and the stock market." *Handbook of ALM*, Vol 1, 385-428.

[23] Subrahmanyam, A. (1994). "Circuit breakers and market volatility." *The Journal of Finance*, 49(1), 237-254.

[24] Page, E. S. (1954). "Continuous inspection schemes." *Biometrika*, 41(1-2), 100-115.

[25] Wilder, J. W. (1978). *New Concepts in Technical Trading Systems*. Trend Research.

[26] Appel, G. (1979). *The Moving Average Convergence-Divergence Trading Method*. Signalert.

[27] Karpoff, J. M. (1987). "The relation between price changes and trading volume." *JFQA*, 22(1), 109-126.

[28] Chordia, T., Roll, R., & Subrahmanyam, A. (2002). "Order imbalance, liquidity, and market returns." *JFE*, 65(1), 111-130.

[29] Bollerslev, T. (1986). "Generalized autoregressive conditional heteroskedasticity." *Journal of Econometrics*, 31(3), 307-327.

[30] Akerlof, G. A. (1970). "The market for 'lemons'." *QJE*, 84(3), 488-500.

[31] Hirshleifer, D., & Teoh, S. H. (2003). "Limited attention, information disclosure, and financial reporting." *JAE*, 36(1-3), 337-386.

[32] Taleb, N. N. (2007). *The Black Swan*. Random House.

[33] Savage, L. J. (1951). "The theory of statistical decision." *JASA*, 46(253), 55-67.

[34] Heston, S. L. (1993). "A closed-form solution for options with stochastic volatility." *RFS*, 6(2), 327-343.

[35] Wald, A. (1945). "Sequential tests of statistical hypotheses." *Annals of Mathematical Statistics*, 16(2), 117-186.

[36] Thompson, W. R. (1933). "On the likelihood that one unknown probability exceeds another." *Biometrika*, 25(3-4), 285-294.

[37] Lo, A. W. (2004). "The adaptive markets hypothesis." *JPM*, 30(5), 15-29.

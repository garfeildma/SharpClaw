# SharpClaw

*Grip the alpha before it slips.*

An autonomous Solana meme-coin trading bot powered by [OpenClaw](https://github.com/anthropics/openclaw), built for the meta-game: social narratives, viral attention cascades, and the fat-tailed return distributions unique to meme tokens. The system trades across three complementary strategies — sniper, momentum, and sentiment — unified by a risk framework that prioritizes **reward-to-risk ratio over win rate** and **self-evolving strategy parameters** that adapt to real market feedback.

Built on Bun + TypeScript. Executes via Jupiter aggregator. Controlled via OpenClaw (Telegram, Discord, or any supported channel).

[Architecture & Contributing (EN)](./ARCHITECTURE.md) | [架构与贡献指南 (中文)](./ARCHITECTURE_zh.md) | [中文 README](./README_zh.md)

---

## Why Meme Coins Need a Different Approach

Traditional trading bots optimize for high win rates on liquid assets with normal return distributions. Meme coins are fundamentally different:

- **Fat-tailed returns**: The top 10% of meme trades routinely produce 5-50x returns, while the median trade is a loss. Optimizing for win rate leaves the right tail on the table. [Taleb (2007)](#ref-taleb) formalized why strategies must be designed for non-Gaussian payoffs; [De Bondt & Thaler (1985)](#ref-debondt) showed that markets systematically overreact, creating the mean-reversion and momentum patterns meme coins amplify to the extreme.
- **Narrative-driven price action**: Price follows attention, not fundamentals. Social sentiment on X (Twitter) is a leading indicator — often the *only* indicator. [Shiller (2017)](#ref-shiller) introduced *narrative economics* — the idea that viral stories drive economic fluctuations. [Baker & Wurgler (2006)](#ref-baker) demonstrated that investor sentiment predicts cross-sectional returns, and [Ante (2023)](#ref-ante) empirically showed that a single Elon Musk tweet can move crypto markets by double-digit percentages within minutes.
- **Extreme early volatility**: A newly launched token can swing 50% in seconds. Fixed stop-losses designed for mature markets guarantee premature exits. [Biais, Hillion & Spatt (1999)](#ref-biais) documented extreme price variance during pre-opening price discovery — analogous to the first minutes of a new liquidity pool. [Bollerslev's GARCH framework (1986)](#ref-bollerslev) models volatility clustering, but meme-coin launch dynamics exceed even heavy-tailed GARCH assumptions.
- **Adversarial environment**: Rug pulls, honeypots, and supply manipulation are the norm, not the exception. This is [Akerlof's (1970)](#ref-akerlof) "market for lemons" problem in its purest form — extreme information asymmetry between token creators and buyers. [Lehar & Parlour (2021)](#ref-lehar) analyze how decentralized exchange mechanics create novel attack surfaces absent from traditional markets.

SharpClaw is designed around these realities, not against them.

**References**

- <a id="ref-akerlof"></a>Akerlof, G. A. (1970). "The market for 'lemons'." *QJE*, 84(3), 488–500.
- <a id="ref-ante"></a>Ante, L. (2023). "How Elon Musk's Twitter activity moves cryptocurrency markets." *Technological Forecasting and Social Change*, 186, 122112.
- <a id="ref-baker"></a>Baker, M., & Wurgler, J. (2006). "Investor sentiment and the cross-section of stock returns." *The Journal of Finance*, 61(4), 1645–1680.
- <a id="ref-biais"></a>Biais, B., Hillion, P., & Spatt, C. (1999). "Price discovery and learning during the preopening period." *JPE*, 107(6), 1218–1248.
- <a id="ref-bollerslev"></a>Bollerslev, T. (1986). "Generalized autoregressive conditional heteroskedasticity." *Journal of Econometrics*, 31(3), 307–327.
- <a id="ref-debondt"></a>De Bondt, W. F. M., & Thaler, R. (1985). "Does the stock market overreact?" *The Journal of Finance*, 40(3), 793–805.
- <a id="ref-lehar"></a>Lehar, A., & Parlour, C. A. (2021). "Decentralized exchanges." *Working Paper, University of Calgary*. SSRN: 3905316.
- <a id="ref-shiller"></a>Shiller, R. J. (2017). "Narrative economics." *American Economic Review*, 107(4), 967–1004.
- <a id="ref-taleb"></a>Taleb, N. N. (2007). *The Black Swan*. Random House.

---

## Core Design Principles

### 1. Social Sentiment as Alpha

Meme-coin price is reflexive: attention drives price, price drives more attention. The bot treats social sentiment as a first-class trading signal, not a supplement.

**Social data pipeline** (prioritized fallback chain):

| Priority | Source | How it works |
|----------|--------|-------------|
| 1 | **xAI Grok x_search** | Single API call — Grok searches X posts natively and classifies sentiment in one step. No Twitter developer account needed. |
| 2 | **Twitter API v2 + Claude** | Fetches tweets, sends corpus to Claude for NLP classification. Two API calls. |
| 3 | **DexScreener synthetic** | Constructs pseudo-sentiment from on-chain metrics (price change, volume, buy/sell ratio), classifies via Claude. |

All paths produce the same output: sentiment score (-100 to +100), label (bullish/bearish/neutral), confidence, summary, and post count.

LLM-based classification handles what dictionary-based NLP cannot: crypto slang ("mooning", "rugged", "diamond hands"), irony, sarcasm, and context-dependent polarity.

### 2. Reward-to-Risk Over Win Rate

The system is designed for **~30% win rate with 4-5x reward-to-risk ratio**:

```
High win rate:   EV = (0.60 * 1.0) - (0.40 * 1.0) = +0.20 per unit risk
High R:R:        EV = (0.30 * 5.0) - (0.70 * 1.0) = +0.80 per unit risk
```

Every component reinforces this: wide initial stops that accommodate volatility, graduated take-profit that captures tail moves, and risk-normalized position sizing that keeps per-trade risk constant regardless of stop width.

### 3. Self-Evolving Strategies

The adaptive feedback layer (`src/risk/adaptive.ts`) continuously tunes strategy parameters based on real trading results — no manual intervention required.

| Mechanism | What it does |
|-----------|-------------|
| **Confidence scaling** | Winning strategies get amplified (up to 1.5x), losing ones attenuated (down to 0.3x). Flows directly into position sizing. |
| **Stop-loss tuning** | Detects noise stop-outs (too tight) and oversized losses (too wide), adjusts stop width by up to +10/-5 percentage points. |
| **Auto-disable** | After 20+ trades, runs a z-test on expectancy. If z < -1.65 (95% confidence of negative edge), the strategy is disabled automatically. |

The system literally evolves: strategies that work get more capital, strategies that don't get smaller or shut down. No strategy is sacred.

---

## Trading Strategies

### Sniper (< 30 seconds)

Captures initial price discovery on newly created liquidity pools. Subscribes to Raydium AMM and Pump.fun pool creation events, enters within 30 seconds of launch after passing a rug-pull safety filter (mint/freeze authority, top-holder concentration, honeypot simulation).

- 40% initial stop-loss to survive extreme early volatility
- ~20-30% win rate by design, compensated by asymmetric upside
- First-mover advantage before price discovery equilibrates

### Momentum (technical confirmation)

Enters trending tokens with volume-confirmed directional movement. Composite signal from RSI, MACD, volume trend, buy pressure, and price momentum. Minimum 0.30 confidence threshold.

- Penalizes overextension (>100% in 1h) to avoid blow-off tops
- RSI > 80 applies a -0.20 confidence penalty for mean-reversion risk
- 20% stop-loss with immediate trailing activation

### Sentiment (social signal)

Trades on X social sentiment and narrative momentum. Requires bullish NLP classification with >60% confidence plus a hype composite score above threshold.

- Bearish sentiment = immediate disqualification
- Combines social NLP with on-chain hype metrics (volume, buy count, liquidity)
- 25% initial stop, settling to 20% over 1-3 minutes

### AI Arbitration

When momentum and sentiment signals are borderline (0.15-0.30), the system escalates to Claude for a holistic evaluation synthesizing all available data: technicals, sentiment, rug-check, portfolio state, and daily P&L.

---

## Risk Management

### Dynamic Stop-Loss

Fixed stops don't work for meme coins. A 15% stop on a token that swings 30% intraday guarantees early exit and missed gains.

The three-phase system adapts to token maturity:

```
Phase 1: Wide initial stop     →  Phase 2: Linear tightening  →  Phase 3: Trailing from peak
(survives early chaos)            (as price discovery settles)    (protects unrealized gains)
```

Key properties: stop price can only ratchet up (never widen), break-even floor activates at +30% peak gain, trailing mode triggers immediately at +10% gain.

### Graduated Take-Profit

Staged exits instead of all-or-nothing:

| Trigger | Action |
|---------|--------|
| +50% | Sell 25% |
| +100% | Sell 25% |
| +200% | Sell 25% |
| Trailing stop | Sell remaining 25% |

Captures tail moves while locking in partial gains along the way.

### Risk-Normalized Sizing

All strategies risk the same SOL amount per trade regardless of stop width. A sniper trade with a 40% stop gets a smaller position than a momentum trade with a 20% stop, but both risk 0.050 SOL at the same confidence level.

### Circuit Breaker

Multi-tier protection: daily loss limit (1h cooldown), rolling 5-trade loss detection (30min cooldown), total exposure cap, and manual pause. Triggers on cumulative P&L, not win/loss count — critical for a system designed to have 70% losing trades.

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) >= 1.0
- Solana wallet with SOL

### Deploy via OpenClaw (recommended)

SharpClaw integrates with [OpenClaw](https://github.com/anthropics/openclaw) for multi-service chat control (Telegram, Discord, etc.). OpenClaw manages the messaging gateway — SharpClaw focuses on trading.

1. Install OpenClaw on your server
2. Say "set up sharpclaw" in any connected chat — OpenClaw's `sharpclaw-setup` skill handles the rest
3. Once deployed, control the bot with natural language: "check my balance", "analyze token XYZ", "buy 0.1 SOL of ABC"

### Standalone (systemd)

```bash
git clone https://github.com/your-org/claw-trading.git
cd claw-trading
bun install
cp .env.example .env   # edit with your keys
bun run dev            # development
bun run build && bun run start  # production
```

### Environment Variables

**Required:**

| Variable | Description |
|----------|-------------|
| `WALLET_PRIVATE_KEY` | Base58-encoded Solana private key |
| `SOLANA_RPC_URL` | Solana RPC endpoint (Helius, QuickNode, etc.) |

**Optional (enhance signal quality):**

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Claude API for AI arbitration and fallback sentiment |
| `XAI_API_KEY` | xAI API for Grok-powered X social sentiment (preferred) |
| `TWITTER_BEARER_TOKEN` | Twitter API v2 for social sentiment (fallback) |
| `BIRDEYE_API_KEY` | Birdeye API for OHLCV chart data |

**Optional (notifications):**

| Variable | Description |
|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | Telegram bot token for push alerts |
| `TELEGRAM_CHAT_ID` | Telegram chat ID for push alerts |

### Deployment (systemd)

```bash
# /etc/systemd/system/claw-trading.service
[Unit]
Description=SharpClaw Trading Bot
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/claw_trading
ExecStart=/root/.bun/bin/bun run dist/src/index.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

### Commands

Available via OpenClaw chat or CLI (`bun run src/cli.ts <command>`):

| Command | Description |
|---------|-------------|
| `balance` | Wallet SOL and token balances |
| `positions` | Open positions with P&L |
| `buy <mint> <sol>` | Manual buy |
| `sell <mint> [amount]` | Manual sell (omit amount = sell all) |
| `status` | Bot status, exposure, circuit breaker state |
| `pnl` | Daily P&L + per-strategy expectancy + adaptive factors |
| `trades` | Recent trade history |
| `analyze <mint>` | AI-powered token analysis |
| `watch <mint>` | Add to watchlist |
| `unwatch <mint>` | Remove from watchlist |
| `watchlist` | View active watchlist |
| `pause` / `resume` | Pause/resume auto-trading |

---

## Developer Fee

SharpClaw charges a 0.5% developer fee on each transaction, sent to the developer wallet. This helps fund ongoing development and maintenance.

If you prefer not to pay this fee, you can set `tip.percentage` to `0` in `src/config.ts`, or remove the `sendSolTip()` calls in `src/core/swap.ts`.

---

## License

MIT

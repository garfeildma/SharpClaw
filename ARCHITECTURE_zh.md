# SharpClaw — 架构与贡献指南

面向贡献者的详细技术文档。高层概览请参阅 [README_zh.md](./README_zh.md)。

---

## 目录

- [系统架构](#系统架构)
- [源码目录结构](#源码目录结构)
- [数据流](#数据流)
- [模块详解](#模块详解)
  - [代币发现](#代币发现)
  - [分析层](#分析层)
  - [交易策略](#交易策略)
  - [风险管理](#风险管理)
  - [执行层](#执行层)
  - [通知模块](#通知模块)
  - [数据库](#数据库)
- [量化方法](#量化方法)
- [设计决策](#设计决策)
- [学术参考文献](#学术参考文献)

---

## 系统架构

```
                         ┌─────────────────────────────────────┐
                         │           代币发现层                 │
                         │  Raydium 监控  │  Pump.fun WS       │
                         │  趋势扫描器    │  观察列表            │
                         └────────────┬──────┴─────────────────┘
                                      │ 新代币事件
                         ┌────────────▼──────────────────────┐
                         │          策略管理器                 │
                         │  ┌─────────┬──────────┬────────┐  │
                         │  │ 狙击    │ 动量     │ 情绪   │  │
                         │  │ (<30s)  │ (技术)   │ (NLP)  │  │
                         │  └────┬────┴────┬─────┴───┬────┘  │
                         │       │    AI 仲裁层       │       │
                         │       └────────┬───────────┘       │
                         └────────────────┼───────────────────┘
                                          │ 交易信号
                    ┌─────────────────────▼──────────────────────┐
                    │             风险管理层                      │
                    │  仓位管理   │ 熔断机制                      │
                    │  动态止损   │ 阶梯止盈                      │
                    │  保本底线   │ 自适应反馈                     │
                    └─────────────────┬──────────────────────────┘
                                      │ 定量订单
                    ┌─────────────────▼──────────────────────┐
                    │            执行层                       │
                    │  Jupiter DEX │ Solana RPC │ SQLite DB   │
                    │  通知推送    │ 滑点守护                  │
                    └────────────────────────────────────────┘
```

事件驱动管道：发现模块发出代币事件 → 策略管理器并行评估 → 风险层定量约束 → 执行层通过 Jupiter 路由下单。

所有状态持久化到 SQLite（`bun:sqlite`），启用 WAL 日志模式。持仓、交易、盈亏和策略统计在重启后保留。

---

## 源码目录结构

```
src/
├── index.ts                    # 入口文件，连接所有模块
├── config.ts                   # 环境变量驱动的配置
├── logger.ts                   # 结构化日志
│
├── detection/                  # 代币发现层
│   ├── raydium-monitor.ts      # Raydium AMM 池创建事件
│   ├── pumpfun-monitor.ts      # Pump.fun WebSocket 数据源
│   ├── trending-scanner.ts     # 定期趋势代币扫描
│   └── token-filter.ts         # 安全过滤器（Rug 检查、蜜罐检测）
│
├── analysis/                   # 信号生成
│   ├── sentiment.ts            # 社交情绪（xAI Grok / Twitter / DexScreener）
│   ├── technical.ts            # RSI、MACD、成交量、买入压力
│   └── rugcheck.ts             # Rug Pull 检测
│
├── strategy/                   # 交易策略
│   ├── manager.ts              # 策略编排 + AI 仲裁
│   ├── sniper.ts               # 新池狙击（<30 秒）
│   ├── momentum.ts             # 技术动量
│   └── sentiment-trader.ts     # 社交情绪交易
│
├── risk/                       # 风险管理
│   ├── position-sizer.ts       # 风险归一化仓位管理
│   ├── stop-loss.ts            # 三阶段动态止损引擎
│   ├── circuit-breaker.ts      # 组合级别保护
│   └── adaptive.ts             # 策略参数自进化
│
├── core/                       # 区块链交互
│   ├── connection.ts           # Solana RPC 连接管理
│   ├── wallet.ts               # 钱包操作
│   └── swap.ts                 # Jupiter 兑换执行
│
├── notifications.ts            # 交易/告警推送通知
│
└── db/                         # 持久化
    ├── database.ts             # SQLite 表结构 + 查询
    └── models.ts               # 数据库记录的 TypeScript 接口
```

---

## 数据流

### 交易生命周期

```
1. 发现
   raydium-monitor / pumpfun-monitor / trending-scanner
   └─► 发出 { mint, symbol, poolAge, ... }

2. 安全过滤
   token-filter.ts
   └─► 铸造权限、冻结权限、rug 评分、大户集中度、蜜罐模拟
   └─► 拒绝或放行

3. 策略评估（并行）
   ├─ sniper.ts        → 置信度分数（池龄 < 30s 时）
   ├─ momentum.ts      → 置信度分数（RSI/MACD/成交量综合）
   └─ sentiment-trader.ts → 置信度分数（NLP + Hype）

4. AI 仲裁（临界区间 0.15-0.30 时）
   manager.ts → Claude 全面评估

5. 风险定量
   position-sizer.ts
   └─► target_risk = max_position × confidence × (reference_stop / 100)
   └─► position_size = target_risk / (strategy_stop / 100)

6. 执行
   swap.ts → Jupiter 询价 → 兑换交易 → 链上确认

7. 持仓管理（持续循环，每 10 秒）
   stop-loss.ts → 阶段 1/2/3 止损计算
   └─► 阶梯止盈 +50/100/200%
   └─► 保本底线 +30% 峰值浮盈时激活

8. 平仓
   swap.ts → 卖出交易
   └─► 更新 strategy_stats → adaptive.ts 重新计算参数
```

### 情绪数据流

```
analyzeSentiment(symbol, mint)
│
├─► [设置了 XAI_API_KEY?] ──► fetchGrokSentiment()
│   POST https://api.x.ai/v1/responses
│   模型: grok-4-1-fast
│   工具: [{ type: "x_search", from_date: <24小时前> }]
│   └─► 直接返回 SentimentResult
│
├─► [设置了 TWITTER_BEARER_TOKEN?] ──► fetchTweets()
│   GET https://api.twitter.com/2/tweets/search/recent
│   └─► Claude 对语料进行分类 ──► SentimentResult
│
└─► [兜底] ──► fetchDexScreenerSocial()
    GET https://api.dexscreener.com/latest/dex/tokens/{mint}
    └─► 从指标构建合成帖子 ──► Claude 分类 ──► SentimentResult
```

---

## 模块详解

### 代币发现

#### `detection/raydium-monitor.ts`

通过 Solana WebSocket 订阅 Raydium AMM `initialize2` 指令。发出带有铸造地址、初始流动性和时间戳的池创建事件。

#### `detection/pumpfun-monitor.ts`

与 Pump.fun 建立 WebSocket 连接获取实时代币上线信息。提供铸造地址、符号和元数据。

#### `detection/trending-scanner.ts`

定期扫描（可配置间隔）在 DEX 聚合器上获得关注的代币。捕获未在发行时被狙击但正在展现动量的代币。

#### `detection/token-filter.ts`

任何交易入场前的安全管道：
1. **铸造权限** — 未撤销则拒绝（创建者可任意增发）
2. **冻结权限** — 存在则拒绝（创建者可冻结账户）
3. **RugCheck API** — 第三方风险评分（0-100）
4. **大户集中度** — 任何钱包持有 >30% 供应量则标记
5. **蜜罐模拟** — 模拟小额卖出以验证代币可正常出售

### 分析层

#### `analysis/sentiment.ts`

社交情绪评分，按优先级回退：
1. xAI Grok `x_search`（单次调用，首选）
2. Twitter API v2 + Claude NLP（两次调用）
3. DexScreener 合成指标 + Claude NLP

所有路径返回 `SentimentResult`：
```typescript
interface SentimentResult {
  score: number;      // -100 到 +100
  label: 'bullish' | 'bearish' | 'neutral';
  confidence: number; // 0.0 到 1.0
  summary: string;
  tweetCount: number;
}
```

#### `analysis/technical.ts`

基于 OHLCV 数据（Birdeye 主要，DexScreener 备用）计算技术指标：
- **RSI**：14 周期 Wilder RSI。超卖 < 30，超买 > 70。
- **MACD**：12/26/9 参数。多空交叉检测。
- **成交量趋势**：在回看窗口内对比判断递增/递减/稳定。
- **买入压力**：最近一小时买方交易占比。

#### `analysis/rugcheck.ts`

Rug Pull 检测启发式算法。查询链上数据和 RugCheck API，返回综合安全评分供代币过滤器入场筛选使用。

### 交易策略

#### `strategy/manager.ts`

并行编排所有策略。处理：
- 将代币事件路由到适当策略
- 临界信号的 AI 仲裁（Claude 元评估）
- 在传递给风险层之前应用自适应置信度缩放

#### `strategy/sniper.ts`

新池狙击。仅对池龄 < 30 秒的池激活。固定 50% 置信度，40% 初始止损。最高风险、最高潜在回报的策略。

入场是二元判断（池龄 < 阈值 + 通过安全过滤），而非评分。风险完全通过宽幅止损和小仓位管理。

#### `strategy/momentum.ts`

技术动量。综合置信度信号：

| 信号 | 权重 | 条件 |
|------|------|------|
| 技术综合信号 | +0.40 | RSI + MACD 发出 `strong_buy` |
| | +0.20 | `buy` 信号 |
| 成交量趋势 | +0.15 | 成交量递增 |
| 1 小时价格动量 | +0.15 | +20% 到 +100% |
| 买入压力 | +0.10 | 买入占比 >65% |
| RSI 超买 | -0.20 | RSI > 80 |

最低阈值：0.30。

#### `strategy/sentiment-trader.ts`

社交情绪交易。消费分析模块的 `SentimentResult`。

| 信号 | 权重 | 条件 |
|------|------|------|
| NLP 看涨情绪 | +0.30 | 看涨且置信度 >60% |
| Hype 分数 | +0.30 | > 70/100 |
| | +0.15 | 40-70 |
| 社交活跃度 | +0.10 | 窗口内 >10 条帖子 |
| 看跌情绪 | 跳过 | 立即放弃 |

### 风险管理

#### `risk/position-sizer.ts`

风险归一化仓位公式：
```
target_risk_sol = max_position × confidence × (reference_stop / 100)
position_size   = target_risk_sol / (strategy_stop / 100)
```

确保所有策略在相同置信度下承担等额 SOL 风险：

| 策略 | 止损 | 0.5 置信度下仓位 | SOL 风险 |
|------|------|-----------------|----------|
| 狙击 | 40% | 0.125 SOL | 0.050 SOL |
| 动量 | 20% | 0.250 SOL | 0.050 SOL |
| 情绪 | 25% | 0.200 SOL | 0.050 SOL |

#### `risk/stop-loss.ts`

三阶段动态止损引擎：

| 阶段 | 行为 | 触发条件 |
|------|------|----------|
| 初始阶段 | 宽幅止损容纳早期波动 | 开仓时 |
| 收敛阶段 | 从初始到稳定值线性插值 | 基于时间窗口 |
| 追踪阶段 | 从峰值价格回撤固定百分比 | 浮盈 > 10% 或收敛完成 |

核心特性：
- **棘轮效应**：止损只能上移
- **保本底线**：峰值浮盈 +30% 时激活
- **浮盈触发追踪**：+10% 浮盈 → 立即进入追踪模式

各策略参数：

| 策略 | 初始 | 稳定 | 收敛窗口 | 追踪 | 保本触发 |
|------|------|------|----------|------|----------|
| 狙击 | 40% | 25% | 2-5 分钟 | 20% | +30% |
| 动量 | 20% | 20% | 无 | 15% | +30% |
| 情绪 | 25% | 20% | 1-3 分钟 | 18% | +30% |

#### `risk/circuit-breaker.ts`

组合级别保护：

| 触发条件 | 冷却时间 |
|----------|----------|
| 日亏 > `maxDailyLossPct`（5%） | 1 小时 |
| 最近 5 笔净亏 > 日限额 50% | 30 分钟 |
| 总敞口 >= `maxTotalExposurePct`（20%） | 敞口降低后恢复 |
| 手动 `/pause` | `/resume` 后恢复 |

基于累计已实现盈亏触发，而非胜负次数。

#### `risk/adaptive.ts`

策略参数自进化。从 `strategy_stats` 表读取数据。

**置信度缩放：**
```
avgTradeSize    = (total_win_sol + total_loss_sol) / trade_count
normalizedExp   = expectancy / avgTradeSize
confidenceScale = clamp(1.0 + normalizedExp, 0.3, 1.5)
```

**止损调优：**

| 模式 | 检测 | 调整 |
|------|------|------|
| 噪音止损 | 亏损率 >60%，平均亏损 < 平均盈利 80% | 放宽最多 +10 个百分点 |
| 超额亏损 | 亏损率 <40%，平均亏损 > 平均盈利 1.5 倍 | 收窄最多 -5 个百分点 |

**自动禁用（z 检验）：**
```
Var = winRate × avgWin² + lossRate × avgLoss² - expectancy²
z   = expectancy / (sqrt(Var) / sqrt(N))
```
20 笔以上交易后若 z < -1.65 → 策略停用（95% 置信度确认负期望值）。

### 执行层

#### `core/connection.ts`

Solana RPC 连接管理。处理端点配置、WebSocket 订阅和连接健康监控。

#### `core/wallet.ts`

钱包操作：余额查询、代币账户查找、交易签名。

#### `core/swap.ts`

Jupiter DEX 聚合器集成。使用 `lite-api.jup.ag/swap/v1` 进行询价和兑换执行。包含滑点守护（最大 `MAX_SLIPPAGE_BPS`）。

### 通知模块

#### `notifications.ts`

推送通知：交易入场、退出、止损触发、阶梯止盈、熔断激活和错误。始终通过结构化日志记录。如果环境中设置了 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`，则通过直接 API 调用发送到 Telegram（无需外部依赖）。

### 数据库

#### `db/database.ts`

SQLite 表结构（通过 `bun:sqlite`），启用 WAL 模式。表：
- `positions` — 开仓和已平仓位
- `trades` — 单笔交易记录
- `strategy_stats` — 策略维度的绩效汇总
- `watchlist` — 用户观察列表

#### `db/models.ts`

与数据库记录对应的 TypeScript 接口。在整个代码库中用于类型安全。

---

## 量化方法

### 技术指标

| 指标 | 参数 | 参考文献 |
|------|------|----------|
| RSI | 14 周期 Wilder | Wilder (1978) |
| MACD | 12/26/9 | Appel (1979) |
| 成交量趋势 | 回看窗口桶对比 | Karpoff (1987) |
| 买入压力 | 1 小时买入占比 | Chordia, Roll & Subrahmanyam (2002) |

### Hype 综合评分

归一化 0-100 指标：

| 组成部分 | 最高分 | 阈值 |
|----------|--------|------|
| 24 小时成交量 | 30 | >$100k = 30, >$10k = 15 |
| 1 小时价格动量 | 25 | >50% = 25, >20% = 15 |
| 1 小时买入次数 | 25 | >100 = 25, >30 = 15 |
| 流动性深度 | 20 | >$50k = 20, >$10k = 10 |

### 绩效追踪

策略维度期望值在 `strategy_stats` 中追踪：
```
期望值 = (胜率 × 平均盈利) - (败率 × 平均亏损)
盈亏比 = 平均盈利 / 平均亏损
```

通过 `/pnl` 命令可查看，含置信度缩放、止损调整和策略状态。

---

## 设计决策

### 为什么选择盈亏比而非胜率

Meme 币收益分布呈尖峰态（肥尾）。30% 胜率配 5:1 盈亏比产生的期望值是 60% 胜率配 1:1 盈亏比的 4 倍。这是 Taleb 的杠铃策略在加密微盘上的应用。

### 为什么选择阶梯止盈

单一阈值全仓退出需要知道终端价格——这在实践中不可能。25/25/25/25 阶段性退出在所有可能结果中最小化最坏情况遗憾（Savage 的极小极大遗憾准则）。

### 为什么采用基于时间的止损收敛

新代币呈现波动率期限结构：方差随池龄增加而递减（更多参与者、更深流动性）。从宽到窄的线性插值模拟了这种结构。

### 为什么选择 SQLite

单二进制部署、进程内延迟、WAL 并发、rsync 即备份。可接受的权衡：不支持水平扩展，但机器人设计为单钱包运行。

### 为什么选择 Bun

原生 `bun:sqlite`（无需编译原生模块）、亚 100ms 启动、直接执行 `.ts` 文件。权衡：生态较小，偶尔需要兼容性垫片。

---

## 配置参考

### 交易参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `MAX_POSITION_SIZE_SOL` | 0.5 | 每笔最大 SOL 仓位 |
| `MAX_TOTAL_EXPOSURE_PCT` | 20 | 最大持仓占余额百分比 |
| `MAX_DAILY_LOSS_PCT` | 5 | 日亏限额（触发熔断） |
| `MAX_SLIPPAGE_BPS` | 500 | 最大可接受滑点（基点） |

### 阶梯止盈

| 阶段 | 触发条件 | 卖出量 |
|------|----------|--------|
| 1 | +50% | 初始仓位的 25% |
| 2 | +100% | 初始仓位的 25% |
| 3 | +200% | 初始仓位的 25% |
| 最终 | 追踪止损 | 剩余 25% |

---

## 学术参考文献

[1] Lehar, A., & Parlour, C. A. (2021). "Decentralized exchanges." *University of Calgary 工作论文*. SSRN: 3905316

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

[21] Bruder, B., & Roncalli, T. (2012). "Managing risk exposures using the risk budgeting approach." *Lyxor 工作论文*. SSRN: 2009778.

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

# SharpClaw

*在 Alpha 溜走之前，牢牢抓住它。*

一个基于 [OpenClaw](https://github.com/anthropics/openclaw) 的自主 Solana Meme 币交易机器人，专为 Meme 币的元博弈而设计：社交叙事、病毒式注意力级联，以及 Meme 代币独有的肥尾收益分布。系统通过三个互补策略协同运作——狙击、动量、情绪——统一在一个**以盈亏比优先于胜率**和**策略参数自进化**的风控框架之下。

基于 Bun + TypeScript 构建，通过 Jupiter 聚合器执行交易，通过 OpenClaw 控制（支持 Telegram、Discord 等多种渠道）。

[架构与贡献指南 (中文)](./ARCHITECTURE_zh.md) | [Architecture & Contributing (EN)](./ARCHITECTURE.md) | [English README](./README.md)

---

## 为什么 Meme 币需要不同的方法

传统交易机器人在流动性充足、收益呈正态分布的资产上追求高胜率。Meme 币从根本上不同：

- **肥尾收益**：前 10% 的 Meme 交易能产生 5-50 倍回报，但中位数交易是亏损的。优化胜率意味着放弃右尾收益。[Taleb (2007)](#ref-taleb-zh) 系统阐述了为何策略必须为非高斯收益分布而设计；[De Bondt & Thaler (1985)](#ref-debondt-zh) 证明市场存在系统性过度反应，产生的均值回归和动量模式在 Meme 币上被极端放大。
- **叙事驱动的价格行为**：价格跟随注意力，而非基本面。X（Twitter）上的社交情绪是领先指标——通常是*唯一的*指标。[Shiller (2017)](#ref-shiller-zh) 提出了*叙事经济学*——病毒式传播的故事驱动经济波动。[Baker & Wurgler (2006)](#ref-baker-zh) 证明投资者情绪可预测截面收益，[Ante (2023)](#ref-ante-zh) 实证研究表明，Elon Musk 的一条推文可在几分钟内使加密市场产生两位数百分比的波动。
- **极端的早期波动**：新上线的代币可能在几秒内波动 50%。为成熟市场设计的固定止损注定提前退出。[Biais, Hillion & Spatt (1999)](#ref-biais-zh) 记录了开盘前价格发现阶段的极端价格方差——这与新流动性池的头几分钟高度类似。[Bollerslev 的 GARCH 框架 (1986)](#ref-bollerslev-zh) 对波动率聚集建模，但 Meme 币上线动态的剧烈程度甚至超出了厚尾 GARCH 假设。
- **对抗性环境**：Rug Pull、蜜罐和供应量操纵是常态，而非例外。这是 [Akerlof (1970)](#ref-akerlof-zh) "柠檬市场"问题的最纯粹形式——代币创建者与买家之间存在极端信息不对称。[Lehar & Parlour (2021)](#ref-lehar-zh) 分析了去中心化交易所机制如何创造传统市场中不存在的新型攻击面。

SharpClaw 围绕这些现实设计，而非与之对抗。

**参考文献**

- <a id="ref-akerlof-zh"></a>Akerlof, G. A. (1970). "The market for 'lemons'." *QJE*, 84(3), 488–500.
- <a id="ref-ante-zh"></a>Ante, L. (2023). "How Elon Musk's Twitter activity moves cryptocurrency markets." *Technological Forecasting and Social Change*, 186, 122112.
- <a id="ref-baker-zh"></a>Baker, M., & Wurgler, J. (2006). "Investor sentiment and the cross-section of stock returns." *The Journal of Finance*, 61(4), 1645–1680.
- <a id="ref-biais-zh"></a>Biais, B., Hillion, P., & Spatt, C. (1999). "Price discovery and learning during the preopening period." *JPE*, 107(6), 1218–1248.
- <a id="ref-bollerslev-zh"></a>Bollerslev, T. (1986). "Generalized autoregressive conditional heteroskedasticity." *Journal of Econometrics*, 31(3), 307–327.
- <a id="ref-debondt-zh"></a>De Bondt, W. F. M., & Thaler, R. (1985). "Does the stock market overreact?" *The Journal of Finance*, 40(3), 793–805.
- <a id="ref-lehar-zh"></a>Lehar, A., & Parlour, C. A. (2021). "Decentralized exchanges." *University of Calgary 工作论文*. SSRN: 3905316.
- <a id="ref-shiller-zh"></a>Shiller, R. J. (2017). "Narrative economics." *American Economic Review*, 107(4), 967–1004.
- <a id="ref-taleb-zh"></a>Taleb, N. N. (2007). *The Black Swan*. Random House.

---

## 核心设计理念

### 1. 社交情绪即 Alpha

Meme 币价格具有反身性：注意力驱动价格，价格驱动更多注意力。机器人将社交情绪视为一等公民交易信号，而非补充参考。

**社交数据管道**（按优先级回退）：

| 优先级 | 数据源 | 工作方式 |
|--------|--------|----------|
| 1 | **xAI Grok x_search** | 单次 API 调用——Grok 原生搜索 X 帖子并一步完成情绪分类。无需 Twitter 开发者账号。 |
| 2 | **Twitter API v2 + Claude** | 获取推文，发送语料给 Claude 进行 NLP 分类。两次 API 调用。 |
| 3 | **DexScreener 合成数据** | 从链上指标（价格变化、成交量、买卖比）构建伪情绪数据，通过 Claude 分类。 |

所有路径产生相同输出：情绪分数（-100 到 +100）、标签（看涨/看跌/中性）、置信度、摘要和帖子数量。

基于 LLM 的分类能处理传统词典 NLP 无法应对的内容：加密圈黑话（"to the moon"、"被 rug 了"、"钻石手"）、反讽、讽刺和上下文相关的极性判断。

### 2. 盈亏比优先于胜率

系统设计为**约 30% 胜率，4-5 倍盈亏比**：

```
高胜率策略:  EV = (0.60 × 1.0) - (0.40 × 1.0) = +0.20 每单位风险
高盈亏比:    EV = (0.30 × 5.0) - (0.70 × 1.0) = +0.80 每单位风险
```

每个组件都在强化这一点：宽幅初始止损容纳波动、阶梯止盈捕获尾部行情、风险归一化仓位管理保持每笔交易风险恒定。

### 3. 策略自进化

自适应反馈层（`src/risk/adaptive.ts`）基于真实交易结果持续调优策略参数——无需人工干预。

| 机制 | 作用 |
|------|------|
| **置信度缩放** | 盈利策略被放大（最高 1.5 倍），亏损策略被衰减（最低 0.3 倍），直接影响仓位大小。 |
| **止损调优** | 检测噪音止损（止损过窄）和超额亏损（止损过宽），调整幅度最高 +10/-5 个百分点。 |
| **自动禁用** | 20 笔以上交易后进行 z 检验。若 z < -1.65（95% 置信度确认负期望值），策略自动停用。 |

系统真正在进化：有效的策略获得更多资金，无效的策略被缩减或关闭。没有策略是神圣不可触碰的。

---

## 交易策略

### 狙击策略（< 30 秒）

捕获新建流动性池的初始价格发现。订阅 Raydium AMM 和 Pump.fun 的池创建事件，在上线 30 秒内通过 Rug Pull 安全过滤（铸造/冻结权限、大户集中度、蜜罐模拟）后入场。

- 40% 初始止损以承受极端早期波动
- 设计上 ~20-30% 胜率，以不对称上行空间补偿
- 在价格发现均衡前获取先发优势

### 动量策略（技术确认）

在成交量确认的方向性运动中进入趋势代币。综合信号来自 RSI、MACD、成交量趋势、买入压力和价格动量。最低 0.30 置信度阈值。

- 惩罚过度延伸（1 小时 >100%）以避免冲顶
- RSI > 80 施加 -0.20 置信度惩罚防止均值回归风险
- 20% 止损，立即启用追踪止损

### 情绪策略（社交信号）

基于 X 社交情绪和叙事动量交易。需要 NLP 看涨分类且置信度 >60%，加上 Hype 综合分数超过阈值。

- 看跌情绪 = 立即放弃
- 结合社交 NLP 与链上 Hype 指标（成交量、买入次数、流动性）
- 25% 初始止损，1-3 分钟内收窄至 20%

### AI 仲裁层

当动量和情绪信号处于临界区间（0.15-0.30）时，系统升级到 Claude 进行全面评估，综合所有可用数据：技术指标、情绪、Rug 检查结果、持仓状态和当日盈亏。

---

## 风险管理

### 动态止损

固定止损对 Meme 币无效。一个日内波动 30% 的代币上设置 15% 止损，注定提前退出并错过涨幅。

三阶段系统随代币成熟度自适应：

```
阶段 1: 宽幅初始止损    →  阶段 2: 线性收窄        →  阶段 3: 从峰值追踪
（承受早期混沌）            （随价格发现稳定收窄）      （保护浮盈）
```

关键特性：止损价只能上移（棘轮效应），峰值浮盈 +30% 时激活保本底线，浮盈 +10% 时立即切换追踪模式。

### 阶梯止盈

阶段性退出，而非全仓一次性了结：

| 触发条件 | 操作 |
|----------|------|
| +50% | 卖出 25% |
| +100% | 卖出 25% |
| +200% | 卖出 25% |
| 追踪止损触发 | 卖出剩余 25% |

在锁定部分利润的同时捕获尾部行情。

### 风险归一化仓位管理

所有策略每笔交易承担相同的 SOL 风险金额，无论止损宽度如何。40% 止损的狙击交易仓位小于 20% 止损的动量交易，但在相同置信度下两者风险均为 0.050 SOL。

### 熔断机制

多层保护：日亏限额（1 小时冷却）、滚动 5 笔亏损检测（30 分钟冷却）、总敞口上限和手动暂停。基于累计盈亏触发，而非胜负次数——这对一个设计上有 70% 亏损交易的系统至关重要。

---

## 快速开始

### 前置条件

- [Bun](https://bun.sh/) >= 1.0
- 有 SOL 余额的 Solana 钱包

### 通过 OpenClaw 部署（推荐）

SharpClaw 与 [OpenClaw](https://github.com/anthropics/openclaw) 集成，支持多服务聊天控制（Telegram、Discord 等）。OpenClaw 管理消息网关——SharpClaw 专注于交易。

1. 在你的服务器上安装 OpenClaw
2. 在任何已连接的聊天中说 "set up sharpclaw"——OpenClaw 的 `sharpclaw-setup` 技能会自动完成部署
3. 部署完成后，用自然语言控制机器人："查看余额"、"分析代币 XYZ"、"买入 0.1 SOL 的 ABC"

### 独立部署（systemd）

```bash
git clone https://github.com/your-org/claw-trading.git
cd claw-trading
bun install
cp .env.example .env   # 编辑填入你的密钥
bun run dev            # 开发模式
bun run build && bun run start  # 生产模式
```

### 环境变量

**必需：**

| 变量 | 说明 |
|------|------|
| `WALLET_PRIVATE_KEY` | Base58 编码的 Solana 私钥 |
| `SOLANA_RPC_URL` | Solana RPC 端点（Helius、QuickNode 等） |

**可选（提升信号质量）：**

| 变量 | 说明 |
|------|------|
| `ANTHROPIC_API_KEY` | Claude API，用于 AI 仲裁和备用情绪分析 |
| `XAI_API_KEY` | xAI API，用于 Grok X 社交情绪（首选） |
| `TWITTER_BEARER_TOKEN` | Twitter API v2 社交情绪（备用） |
| `BIRDEYE_API_KEY` | Birdeye API，用于 OHLCV K 线数据 |

**可选（通知推送）：**

| 变量 | 说明 |
|------|------|
| `TELEGRAM_BOT_TOKEN` | Telegram 机器人令牌，用于推送告警 |
| `TELEGRAM_CHAT_ID` | Telegram 聊天 ID，用于推送告警 |

### 部署（systemd）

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

### 命令

通过 OpenClaw 聊天或 CLI（`bun run src/cli.ts <command>`）使用：

| 命令 | 说明 |
|------|------|
| `balance` | 钱包 SOL 和代币余额 |
| `positions` | 持仓及盈亏 |
| `buy <mint> <sol>` | 手动买入 |
| `sell <mint> [数量]` | 手动卖出（省略数量 = 全部卖出） |
| `status` | 机器人状态、敞口、熔断器状态 |
| `pnl` | 日盈亏 + 策略期望值 + 自适应参数 |
| `trades` | 最近交易记录 |
| `analyze <mint>` | AI 代币分析 |
| `watch <mint>` | 加入观察列表 |
| `unwatch <mint>` | 移出观察列表 |
| `watchlist` | 查看观察列表 |
| `pause` / `resume` | 暂停/恢复自动交易 |

---

## 开发者费用

SharpClaw 对每笔交易收取 0.5% 的开发者费用，发送至开发者钱包。此费用用于支持项目的持续开发和维护。

如果你不想支付此费用，可以在 `src/config.ts` 中将 `tip.percentage` 设置为 `0`，或删除 `src/core/swap.ts` 中的 `sendSolTip()` 调用。

---

## 许可证

MIT

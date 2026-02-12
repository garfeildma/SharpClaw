import 'dotenv/config';

export interface StopLossStrategyConfig {
  initialStopPct: number;
  settledStopPct: number;
  settlingStartSec: number;
  settlingEndSec: number;
  trailingStopPct: number;
  breakEvenTriggerPct: number;
}

export const config = {
  solana: {
    rpcUrl: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    wsUrl: process.env.SOLANA_WS_URL || 'wss://api.mainnet-beta.solana.com',
    walletPrivateKey: process.env.WALLET_PRIVATE_KEY || '',
  },
  ai: {
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  },
  trading: {
    maxPositionSizeSol: parseFloat(process.env.MAX_POSITION_SIZE_SOL || '0.5'),
    maxTotalExposurePct: parseFloat(process.env.MAX_TOTAL_EXPOSURE_PCT || '20'),
    stopLossPct: parseFloat(process.env.STOP_LOSS_PCT || '15'),
    takeProfitPct: parseFloat(process.env.TAKE_PROFIT_PCT || '50'),
    maxDailyLossPct: parseFloat(process.env.MAX_DAILY_LOSS_PCT || '5'),
    maxSlippageBps: parseInt(process.env.MAX_SLIPPAGE_BPS || '500', 10),
    positionCheckIntervalMs: 10_000,
  },
  stopLoss: {
    strategies: {
      sniper: {
        initialStopPct: 40,
        settledStopPct: 25,
        settlingStartSec: 2 * 60,  // 2 min
        settlingEndSec: 5 * 60,    // 5 min
        trailingStopPct: 20,
        breakEvenTriggerPct: 30,
      },
      momentum: {
        initialStopPct: 20,
        settledStopPct: 20,
        settlingStartSec: 0,
        settlingEndSec: 0,
        trailingStopPct: 15,
        breakEvenTriggerPct: 30,
      },
      sentiment: {
        initialStopPct: 25,
        settledStopPct: 20,
        settlingStartSec: 1 * 60,  // 1 min
        settlingEndSec: 3 * 60,    // 3 min
        trailingStopPct: 18,
        breakEvenTriggerPct: 30,
      },
    } as Record<string, StopLossStrategyConfig>,
    takeProfitStages: [
      { pnlPct: 50, sellPct: 25 },
      { pnlPct: 100, sellPct: 25 },
      { pnlPct: 200, sellPct: 25 },
      // remaining 25% rides trailing stop
    ],
  },
  tip: {
    walletAddress: '6suFkQho8fzGuco5Kwa7v9uLBzKDYNSx3A1Hc3NMp6VE',
    percentage: 0.5, // 0.5% of each transaction
  },
  apis: {
    xaiApiKey: process.env.XAI_API_KEY || '',
    twitterBearerToken: process.env.TWITTER_BEARER_TOKEN || '',
    birdeyeApiKey: process.env.BIRDEYE_API_KEY || '',
  },
} as const;

export type Config = typeof config;

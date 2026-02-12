import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { analyzeToken } from '../analysis/technical.js';
import { analyzeSentiment, getTokenHypeScore } from '../analysis/sentiment.js';
import { checkRugPull } from '../analysis/rugcheck.js';
import { evaluateSnipe } from './sniper.js';
import { evaluateMomentum, executeMomentumBuy } from './momentum.js';
import { evaluateSentiment, executeSentimentBuy } from './sentiment-trader.js';
import { checkCircuitBreaker } from '../risk/circuit-breaker.js';
import { formatAdaptiveContext } from '../risk/adaptive.js';
import { getOpenPositions, getTodayPnl, getActiveWatchlist, updateWatchlistEvaluated } from '../db/models.js';
import { getSolBalance } from '../core/wallet.js';
import { sendAlert } from '../notifications.js';
import { logger } from '../logger.js';

export interface TradeDecision {
  action: 'buy' | 'sell' | 'hold' | 'skip';
  token: string;
  symbol: string;
  amount?: number;
  confidence: number;
  reasoning: string;
  strategy: string;
}

let anthropic: Anthropic | null = null;

function getAI(): Anthropic {
  if (!anthropic) {
    anthropic = new Anthropic({ apiKey: config.ai.anthropicApiKey });
  }
  return anthropic;
}

export async function evaluateTokenWithAI(
  mint: string,
  symbol: string,
): Promise<TradeDecision> {
  try {
    // Gather all data in parallel
    const [technical, sentiment, hypeScore, rugCheck, circuitBreaker, balance, positions, dailyPnl] =
      await Promise.all([
        analyzeToken(mint),
        analyzeSentiment(symbol, mint),
        getTokenHypeScore(mint),
        checkRugPull(mint),
        checkCircuitBreaker(),
        getSolBalance(),
        getOpenPositions(),
        getTodayPnl(),
      ]);

    if (!circuitBreaker.canTrade) {
      return {
        action: 'skip',
        token: mint,
        symbol,
        confidence: 0,
        reasoning: `Circuit breaker: ${circuitBreaker.reason}`,
        strategy: 'ai',
      };
    }

    if (!rugCheck.isGood) {
      return {
        action: 'skip',
        token: mint,
        symbol,
        confidence: 0,
        reasoning: `Rug risk: ${rugCheck.risks.join(', ')}`,
        strategy: 'ai',
      };
    }

    // Build context for AI
    const context = `
Token: ${symbol} (${mint})
Balance: ${balance.toFixed(3)} SOL
Open Positions: ${positions.length}
Today P&L: ${dailyPnl.realized_pnl_sol.toFixed(3)} SOL (${dailyPnl.win_count}W/${dailyPnl.loss_count}L)

Technical Analysis:
- RSI: ${technical.rsi?.toFixed(1) || 'N/A'}
- MACD: ${technical.macdSignal}
- Volume Trend: ${technical.volumeTrend}
- 1h Price Change: ${technical.priceChange1h.toFixed(1)}%
- 24h Price Change: ${technical.priceChange24h.toFixed(1)}%
- Buy Pressure: ${technical.buyPressure.toFixed(0)}%
- Overall Signal: ${technical.overallSignal}

Sentiment:
- Score: ${sentiment.score} (${sentiment.label})
- Confidence: ${(sentiment.confidence * 100).toFixed(0)}%
- Hype Score: ${hypeScore}/100
- Summary: ${sentiment.summary}

Safety:
- Rug Score: ${rugCheck.score}/100
- Risks: ${rugCheck.risks.length > 0 ? rugCheck.risks.join(', ') : 'None detected'}

Risk Parameters:
- Max Position: ${config.trading.maxPositionSizeSol} SOL
- Stop Loss: strategy-specific (sniper: ${config.stopLoss.strategies['sniper'].initialStopPct}%, momentum: ${config.stopLoss.strategies['momentum'].initialStopPct}%, sentiment: ${config.stopLoss.strategies['sentiment'].initialStopPct}%)
- Take Profit: graduated (25% at +50%, +100%, +200%), trailing stop on remainder

${formatAdaptiveContext()}
`;

    const ai = getAI();
    const response = await ai.messages.create({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 500,
      messages: [
        {
          role: 'user',
          content: `You are a meme coin trading AI. Analyze this token and decide whether to buy, sell, hold, or skip.
Be conservative - only recommend buying when multiple signals align. Consider the risk of rug pulls and pump-and-dumps.

${context}

Respond in JSON format only:
{
  "action": "buy" | "sell" | "hold" | "skip",
  "confidence": <0.0 to 1.0>,
  "reasoning": "<brief explanation>",
  "strategy": "<which strategy best fits: sniper|momentum|sentiment>"
}`,
        },
      ],
    });

    const text = response.content[0].type === 'text' ? response.content[0].text : '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Failed to parse AI decision');
    }

    const decision = JSON.parse(jsonMatch[0]);
    return {
      action: decision.action || 'skip',
      token: mint,
      symbol,
      confidence: decision.confidence || 0,
      reasoning: decision.reasoning || '',
      strategy: decision.strategy || 'ai',
    };
  } catch (err) {
    logger.error(`AI evaluation error: ${err}`);
    return {
      action: 'skip',
      token: mint,
      symbol,
      confidence: 0,
      reasoning: `Error: ${err instanceof Error ? err.message : String(err)}`,
      strategy: 'ai',
    };
  }
}

export async function handleNewToken(
  mint: string,
  symbol: string,
  poolCreatedAt: number,
) {
  logger.info(`Strategy manager evaluating: ${symbol} (${mint})`);

  // Try sniper first for fresh tokens
  const ageSec = (Date.now() - poolCreatedAt) / 1000;
  if (ageSec < 30) {
    const sniped = await evaluateSnipe(mint, symbol, poolCreatedAt);
    if (sniped) return;
  }

  // Run momentum and sentiment in parallel
  const [momentumSignal, sentimentSignal] = await Promise.all([
    evaluateMomentum(mint, symbol),
    evaluateSentiment(mint, symbol),
  ]);

  // Pick the higher confidence signal
  if (
    momentumSignal.action === 'buy' &&
    momentumSignal.confidence >= sentimentSignal.confidence
  ) {
    await executeMomentumBuy(momentumSignal);
  } else if (sentimentSignal.action === 'buy') {
    await executeSentimentBuy(sentimentSignal);
  } else {
    // Fall back to AI evaluation for borderline cases
    if (momentumSignal.confidence > 0.15 || sentimentSignal.confidence > 0.15) {
      const aiDecision = await evaluateTokenWithAI(mint, symbol);
      if (aiDecision.action === 'buy' && aiDecision.confidence > 0.4) {
        logger.info(`AI decided to buy ${symbol}: ${aiDecision.reasoning}`);
        // Route to appropriate strategy
        if (aiDecision.strategy === 'momentum') {
          await executeMomentumBuy({ ...momentumSignal, action: 'buy', confidence: aiDecision.confidence });
        } else {
          await executeSentimentBuy({ ...sentimentSignal, action: 'buy', confidence: aiDecision.confidence });
        }
      }
    }
  }
}

/**
 * Evaluate an already-launched token (from watchlist or trending scan).
 * Skips the sniper strategy, goes straight to momentum + sentiment + AI.
 */
export async function evaluateLaunchedToken(
  mint: string,
  symbol: string,
): Promise<void> {
  logger.info(`Evaluating launched token: ${symbol} (${mint})`);

  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) {
    logger.debug(`Launched token eval blocked: ${cb.reason}`);
    return;
  }

  // Run momentum and sentiment in parallel
  const [momentumSignal, sentimentSignal] = await Promise.all([
    evaluateMomentum(mint, symbol),
    evaluateSentiment(mint, symbol),
  ]);

  updateWatchlistEvaluated(mint);

  if (
    momentumSignal.action === 'buy' &&
    momentumSignal.confidence >= sentimentSignal.confidence
  ) {
    logger.info(`Launched token ${symbol}: momentum BUY (confidence ${(momentumSignal.confidence * 100).toFixed(0)}%)`);
    await executeMomentumBuy(momentumSignal);
  } else if (sentimentSignal.action === 'buy') {
    logger.info(`Launched token ${symbol}: sentiment BUY (confidence ${(sentimentSignal.confidence * 100).toFixed(0)}%)`);
    await executeSentimentBuy(sentimentSignal);
  } else if (momentumSignal.confidence > 0.15 || sentimentSignal.confidence > 0.15) {
    // Borderline — use AI if available
    if (config.ai.anthropicApiKey) {
      const aiDecision = await evaluateTokenWithAI(mint, symbol);
      if (aiDecision.action === 'buy' && aiDecision.confidence > 0.4) {
        logger.info(`AI decided to buy launched token ${symbol}: ${aiDecision.reasoning}`);
        await executeMomentumBuy({ ...momentumSignal, action: 'buy', confidence: aiDecision.confidence });
      }
    }
  }
}

/**
 * Evaluate all tokens in the watchlist. Called periodically.
 */
export async function evaluateWatchlist(): Promise<void> {
  const watchlist = getActiveWatchlist();
  if (watchlist.length === 0) return;

  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) return;

  logger.info(`Evaluating watchlist: ${watchlist.length} tokens`);

  for (const entry of watchlist) {
    // Skip if evaluated recently (< 2 min)
    if (entry.last_evaluated_at) {
      const elapsed = Date.now() - new Date(entry.last_evaluated_at + 'Z').getTime();
      if (elapsed < 2 * 60 * 1000) continue;
    }

    try {
      await evaluateLaunchedToken(entry.mint, entry.symbol);
    } catch (err) {
      logger.error(`Watchlist eval error for ${entry.symbol}: ${err}`);
    }

    // Brief delay between evaluations to avoid rate limits
    await new Promise((r) => setTimeout(r, 3000));

    // Re-check circuit breaker (might have just bought something)
    const cb2 = await checkCircuitBreaker();
    if (!cb2.canTrade) break;
  }
}

import { analyzeSentiment, getTokenHypeScore } from '../analysis/sentiment.js';
import { buyToken } from '../core/swap.js';
import { calculatePositionSize } from '../risk/position-sizer.js';
import { checkCircuitBreaker } from '../risk/circuit-breaker.js';
import { getAdaptiveFactors } from '../risk/adaptive.js';
import { recordTrade, openPosition, getPosition } from '../db/models.js';
import { sendTradeNotification } from '../notifications.js';
import { logger } from '../logger.js';
import { config } from '../config.js';

export interface SentimentSignal {
  mint: string;
  symbol: string;
  action: 'buy' | 'skip';
  confidence: number;
  sentimentScore: number;
  hypeScore: number;
  reason: string;
}

export async function evaluateSentiment(
  mint: string,
  symbol: string,
): Promise<SentimentSignal> {
  // Already holding?
  const existing = getPosition(mint);
  if (existing) {
    return {
      mint,
      symbol,
      action: 'skip',
      confidence: 0,
      sentimentScore: 0,
      hypeScore: 0,
      reason: 'Already holding position',
    };
  }

  const [sentiment, hypeScore] = await Promise.all([
    analyzeSentiment(symbol, mint),
    getTokenHypeScore(mint),
  ]);

  let confidence = 0;
  const reasons: string[] = [];

  // Sentiment analysis
  if (sentiment.label === 'bullish' && sentiment.confidence > 0.6) {
    confidence += 0.3;
    reasons.push(`Bullish sentiment (${sentiment.score})`);
  } else if (sentiment.label === 'bearish') {
    return {
      mint,
      symbol,
      action: 'skip',
      confidence: 0,
      sentimentScore: sentiment.score,
      hypeScore,
      reason: 'Bearish sentiment',
    };
  }

  // Hype score
  if (hypeScore > 70) {
    confidence += 0.3;
    reasons.push(`High hype score: ${hypeScore}`);
  } else if (hypeScore > 40) {
    confidence += 0.15;
    reasons.push(`Moderate hype: ${hypeScore}`);
  } else {
    reasons.push(`Low hype: ${hypeScore}`);
  }

  // Tweet count
  if (sentiment.tweetCount > 10) {
    confidence += 0.1;
    reasons.push(`Active social discussion (${sentiment.tweetCount} posts)`);
  }

  confidence = Math.max(0, Math.min(1, confidence));

  if (confidence < 0.3) {
    return {
      mint,
      symbol,
      action: 'skip',
      confidence,
      sentimentScore: sentiment.score,
      hypeScore,
      reason: reasons.join('; ') || 'Insufficient hype',
    };
  }

  return {
    mint,
    symbol,
    action: 'buy',
    confidence,
    sentimentScore: sentiment.score,
    hypeScore,
    reason: reasons.join('; '),
  };
}

export async function executeSentimentBuy(signal: SentimentSignal): Promise<boolean> {
  if (signal.action !== 'buy') return false;

  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) {
    logger.info(`Sentiment: blocked by circuit breaker: ${cb.reason}`);
    return false;
  }

  // Adaptive feedback
  const adaptive = getAdaptiveFactors('sentiment');
  if (adaptive.disabled) {
    logger.info(`Sentiment: auto-disabled (${adaptive.reason})`);
    return false;
  }

  const sentimentStopCfg = config.stopLoss.strategies['sentiment'];
  const adjustedConfidence = Math.max(0, Math.min(1, signal.confidence * adaptive.confidenceScale));
  const adjustedStop = sentimentStopCfg.initialStopPct + adaptive.stopAdjustPct;

  const posSize = await calculatePositionSize(adjustedConfidence, adjustedStop);
  if (!posSize.allowed) return false;

  logger.info(`SENTIMENT: Buying ${signal.symbol} with ${posSize.solAmount} SOL (confidence: ${(signal.confidence * 100).toFixed(0)}% → ${(adjustedConfidence * 100).toFixed(0)}% adjusted)`);
  const result = await buyToken(signal.mint, posSize.solAmount);

  if (result.success) {
    const pricePerToken = posSize.solAmount / result.outputAmount;

    recordTrade({
      token_mint: signal.mint,
      token_symbol: signal.symbol,
      side: 'buy',
      sol_amount: posSize.solAmount,
      token_amount: result.outputAmount,
      price_sol: pricePerToken,
      tx_signature: result.txSignature,
      strategy: 'sentiment',
      status: 'executed',
    });

    openPosition({
      token_mint: signal.mint,
      token_symbol: signal.symbol,
      entry_price_sol: pricePerToken,
      current_price_sol: pricePerToken,
      token_amount: result.outputAmount,
      sol_invested: posSize.solAmount,
      stop_loss_price: pricePerToken * (1 - adjustedStop / 100),
      take_profit_price: null as any,
      strategy: 'sentiment',
      status: 'open',
      peak_price_sol: pricePerToken,
      initial_token_amount: result.outputAmount,
      trailing_stop_pct: adjustedStop,
      take_profit_stage: 0,
    });

    await sendTradeNotification({
      type: 'buy',
      symbol: signal.symbol,
      mint: signal.mint,
      solAmount: posSize.solAmount,
      tokenAmount: result.outputAmount,
      strategy: 'sentiment',
      txSignature: result.txSignature,
      confidence: signal.confidence,
      reasoning: signal.reason,
      signals: {
        sentimentScore: signal.sentimentScore,
        hypeScore: signal.hypeScore,
      },
    });

    return true;
  }

  return false;
}

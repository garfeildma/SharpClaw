import { analyzeToken, TechnicalSignals } from '../analysis/technical.js';
import { buyToken } from '../core/swap.js';
import { calculatePositionSize } from '../risk/position-sizer.js';
import { checkCircuitBreaker } from '../risk/circuit-breaker.js';
import { getAdaptiveFactors } from '../risk/adaptive.js';
import { recordTrade, openPosition, getPosition } from '../db/models.js';
import { sendTradeNotification } from '../notifications.js';
import { logger } from '../logger.js';
import { config } from '../config.js';

export interface MomentumSignal {
  mint: string;
  symbol: string;
  action: 'buy' | 'hold' | 'skip';
  confidence: number;
  signals: TechnicalSignals;
  reason: string;
}

export async function evaluateMomentum(
  mint: string,
  symbol: string,
): Promise<MomentumSignal> {
  const signals = await analyzeToken(mint);

  // Already have a position?
  const existing = getPosition(mint);
  if (existing) {
    return {
      mint,
      symbol,
      action: 'hold',
      confidence: 0,
      signals,
      reason: 'Already holding position',
    };
  }

  // Evaluate momentum
  let confidence = 0;
  const reasons: string[] = [];

  if (signals.overallSignal === 'strong_buy') {
    confidence += 0.4;
    reasons.push('Strong technical buy signal');
  } else if (signals.overallSignal === 'buy') {
    confidence += 0.2;
    reasons.push('Technical buy signal');
  } else if (signals.overallSignal === 'sell' || signals.overallSignal === 'strong_sell') {
    return {
      mint,
      symbol,
      action: 'skip',
      confidence: 0,
      signals,
      reason: 'Technical sell signal',
    };
  }

  // Volume surge
  if (signals.volumeTrend === 'increasing') {
    confidence += 0.15;
    reasons.push('Volume increasing');
  }

  // Price momentum
  if (signals.priceChange1h > 20 && signals.priceChange1h < 100) {
    confidence += 0.15;
    reasons.push(`Strong 1h momentum: +${signals.priceChange1h.toFixed(1)}%`);
  } else if (signals.priceChange1h > 100) {
    confidence -= 0.1;
    reasons.push('Possible overextension');
  }

  // Buy pressure
  if (signals.buyPressure > 65) {
    confidence += 0.1;
    reasons.push(`High buy pressure: ${signals.buyPressure.toFixed(0)}%`);
  }

  // RSI check
  if (signals.rsi !== null && signals.rsi > 80) {
    confidence -= 0.2;
    reasons.push('RSI overbought');
  }

  confidence = Math.max(0, Math.min(1, confidence));

  if (confidence < 0.3) {
    return {
      mint,
      symbol,
      action: 'skip',
      confidence,
      signals,
      reason: reasons.join('; ') || 'Insufficient confidence',
    };
  }

  return {
    mint,
    symbol,
    action: 'buy',
    confidence,
    signals,
    reason: reasons.join('; '),
  };
}

export async function executeMomentumBuy(signal: MomentumSignal): Promise<boolean> {
  if (signal.action !== 'buy') return false;

  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) {
    logger.info(`Momentum: blocked by circuit breaker: ${cb.reason}`);
    return false;
  }

  // Adaptive feedback
  const adaptive = getAdaptiveFactors('momentum');
  if (adaptive.disabled) {
    logger.info(`Momentum: auto-disabled (${adaptive.reason})`);
    return false;
  }

  const momentumStopCfg = config.stopLoss.strategies['momentum'];
  const adjustedConfidence = Math.max(0, Math.min(1, signal.confidence * adaptive.confidenceScale));
  const adjustedStop = momentumStopCfg.initialStopPct + adaptive.stopAdjustPct;

  const posSize = await calculatePositionSize(adjustedConfidence, adjustedStop);
  if (!posSize.allowed) return false;

  logger.info(`MOMENTUM: Buying ${signal.symbol} with ${posSize.solAmount} SOL (confidence: ${(signal.confidence * 100).toFixed(0)}% → ${(adjustedConfidence * 100).toFixed(0)}% adjusted)`);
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
      strategy: 'momentum',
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
      strategy: 'momentum',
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
      strategy: 'momentum',
      txSignature: result.txSignature,
      confidence: signal.confidence,
      reasoning: signal.reason,
      signals: {
        rsi: signal.signals.rsi,
        macdSignal: signal.signals.macdSignal,
        volumeTrend: signal.signals.volumeTrend,
        priceChange1h: signal.signals.priceChange1h,
        buyPressure: signal.signals.buyPressure,
      },
    });

    return true;
  }

  return false;
}

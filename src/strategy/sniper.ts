import { filterToken } from '../detection/token-filter.js';
import { buyToken } from '../core/swap.js';
import { calculatePositionSize } from '../risk/position-sizer.js';
import { checkCircuitBreaker } from '../risk/circuit-breaker.js';
import { getAdaptiveFactors } from '../risk/adaptive.js';
import { recordTrade, openPosition } from '../db/models.js';
import { sendTradeNotification } from '../notifications.js';
import { logger } from '../logger.js';
import { config } from '../config.js';

export interface SniperConfig {
  enabled: boolean;
  maxAgeSec: number; // max seconds since pool creation to snipe
  minLiquiditySol: number;
  maxBuySol: number;
  autoSell: boolean;
}

const DEFAULT_SNIPER_CONFIG: SniperConfig = {
  enabled: true,
  maxAgeSec: 30,
  minLiquiditySol: 5,
  maxBuySol: config.trading.maxPositionSizeSol,
  autoSell: true,
};

export async function evaluateSnipe(
  mint: string,
  symbol: string,
  poolCreatedAt: number,
  sniperConfig: SniperConfig = DEFAULT_SNIPER_CONFIG,
): Promise<boolean> {
  if (!sniperConfig.enabled) return false;

  const ageSec = (Date.now() - poolCreatedAt) / 1000;
  if (ageSec > sniperConfig.maxAgeSec) {
    logger.debug(`Sniper: ${symbol} too old (${ageSec.toFixed(0)}s)`);
    return false;
  }

  // Circuit breaker check
  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) {
    logger.info(`Sniper: blocked by circuit breaker: ${cb.reason}`);
    return false;
  }

  // Safety filter
  const filter = await filterToken(mint, {
    minLiquiditySol: sniperConfig.minLiquiditySol,
    maxTopHolderPct: 50, // More lenient for new tokens
    requireMintDisabled: false, // New tokens may still have mint authority
    requireFreezeDisabled: true,
    maxRugScore: 60,
  });

  if (!filter.passed) {
    logger.info(`Sniper: ${symbol} failed filter: ${filter.reasons.join(', ')}`);
    return false;
  }

  // Adaptive feedback
  const adaptive = getAdaptiveFactors('sniper');
  if (adaptive.disabled) {
    logger.info(`Sniper: auto-disabled (${adaptive.reason})`);
    return false;
  }

  const sniperStopCfg = config.stopLoss.strategies['sniper'];
  const adjustedConfidence = Math.max(0, Math.min(1, 0.5 * adaptive.confidenceScale));
  const adjustedStop = sniperStopCfg.initialStopPct + adaptive.stopAdjustPct;

  // Position sizing
  const posSize = await calculatePositionSize(adjustedConfidence, adjustedStop);
  if (!posSize.allowed) {
    logger.info(`Sniper: position not allowed: ${posSize.reason}`);
    return false;
  }

  const buyAmount = Math.min(posSize.solAmount, sniperConfig.maxBuySol);

  // Execute buy
  logger.info(`SNIPER: Buying ${symbol} (${mint}) with ${buyAmount} SOL`);
  const result = await buyToken(mint, buyAmount);

  if (result.success) {
    const pricePerToken = buyAmount / result.outputAmount;

    recordTrade({
      token_mint: mint,
      token_symbol: symbol,
      side: 'buy',
      sol_amount: buyAmount,
      token_amount: result.outputAmount,
      price_sol: pricePerToken,
      tx_signature: result.txSignature,
      strategy: 'sniper',
      status: 'executed',
    });

    openPosition({
      token_mint: mint,
      token_symbol: symbol,
      entry_price_sol: pricePerToken,
      current_price_sol: pricePerToken,
      token_amount: result.outputAmount,
      sol_invested: buyAmount,
      stop_loss_price: pricePerToken * (1 - adjustedStop / 100),
      take_profit_price: null as any,
      strategy: 'sniper',
      status: 'open',
      peak_price_sol: pricePerToken,
      initial_token_amount: result.outputAmount,
      trailing_stop_pct: adjustedStop,
      take_profit_stage: 0,
    });

    const ageSec = (Date.now() - poolCreatedAt) / 1000;
    await sendTradeNotification({
      type: 'buy',
      symbol,
      mint,
      solAmount: buyAmount,
      tokenAmount: result.outputAmount,
      strategy: 'sniper',
      txSignature: result.txSignature,
      confidence: 0.5,
      reasoning: `New token sniped ${ageSec.toFixed(0)}s after pool creation. Passed safety filter (rug score: ${filter.rugScore ?? 'N/A'}/100). Position sized at 50% confidence.`,
      signals: {
        rugScore: filter.rugScore,
      },
    });

    return true;
  }

  return false;
}

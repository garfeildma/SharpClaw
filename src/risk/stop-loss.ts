import { config, StopLossStrategyConfig } from '../config.js';
import {
  getOpenPositions,
  updatePositionPrice,
  updatePositionPeakPrice,
  updatePositionTrailingStop,
  applyPositionExitDelta,
  applyTakeProfitStage,
  closePosition,
  updateDailyPnl,
  updateStrategyStats,
  recordTrade,
  Position,
} from '../db/models.js';
import { sellToken, getTokenPrice } from '../core/swap.js';
import { logger } from '../logger.js';
import { sendTradeNotification } from '../notifications.js';

export interface StopLossCheck {
  tokenMint: string;
  action: 'hold' | 'stop_loss' | 'take_profit_stage';
  currentPriceSol: number;
  entryPriceSol: number;
  pnlPct: number;
}

const DEFAULT_STOP_CONFIG: StopLossStrategyConfig = {
  initialStopPct: config.trading.stopLossPct,
  settledStopPct: config.trading.stopLossPct,
  settlingStartSec: 0,
  settlingEndSec: 0,
  trailingStopPct: config.trading.stopLossPct,
  breakEvenTriggerPct: 30,
};

function getStrategyConfig(strategy?: string): StopLossStrategyConfig {
  if (strategy && config.stopLoss.strategies[strategy]) {
    return config.stopLoss.strategies[strategy];
  }
  return DEFAULT_STOP_CONFIG;
}

/**
 * Calculate the current stop-loss percentage based on position age and gains.
 * - Before settling: use wide initialStopPct
 * - During settling window: linear interpolation from initial → settled
 * - After settling or if gain > 10%: use trailingStopPct (relative to peak)
 */
function calculateCurrentStopPct(
  posAgeSec: number,
  peakGainPct: number,
  cfg: StopLossStrategyConfig,
): number {
  // If significant gains, switch to trailing immediately
  if (peakGainPct > 10) {
    return cfg.trailingStopPct;
  }

  // No settling window configured — use initial as the fixed stop
  if (cfg.settlingEndSec <= 0) {
    return cfg.initialStopPct;
  }

  if (posAgeSec < cfg.settlingStartSec) {
    return cfg.initialStopPct;
  }

  if (posAgeSec >= cfg.settlingEndSec) {
    return cfg.settledStopPct;
  }

  // Linear interpolation between settling start and end
  const progress = (posAgeSec - cfg.settlingStartSec) / (cfg.settlingEndSec - cfg.settlingStartSec);
  return cfg.initialStopPct + (cfg.settledStopPct - cfg.initialStopPct) * progress;
}

/**
 * Calculate the stop-loss price given peak, entry, and current stop %.
 * Implements break-even protection and ratchet (stop can only move up).
 */
function calculateStopLossPrice(
  peakPrice: number,
  entryPrice: number,
  currentStopPct: number,
  peakGainPct: number,
  breakEvenTriggerPct: number,
  previousStopPrice: number | undefined,
): number {
  // Base stop: percentage below peak
  let stopPrice = peakPrice * (1 - currentStopPct / 100);

  // Break-even protection: if we've gained enough, floor stop at entry price
  if (peakGainPct >= breakEvenTriggerPct) {
    stopPrice = Math.max(stopPrice, entryPrice);
  }

  // Ratchet: stop can only move up, never down
  if (previousStopPrice != null && previousStopPrice > 0) {
    stopPrice = Math.max(stopPrice, previousStopPrice);
  }

  return stopPrice;
}

/**
 * Handle graduated take-profit: sell 25% of initial position at each stage.
 * Returns true if a partial sell was executed.
 */
async function handleGraduatedTakeProfit(
  pos: Position,
  pnlPct: number,
  price: number,
): Promise<boolean> {
  const stages = config.stopLoss.takeProfitStages;
  const currentStage = pos.take_profit_stage ?? 0;

  if (currentStage >= stages.length) return false;

  const nextStage = stages[currentStage];
  if (pnlPct < nextStage.pnlPct) return false;

  // Calculate sell amount as % of initial position
  const initialAmount = pos.initial_token_amount || pos.token_amount;
  const sellAmount = initialAmount * (nextStage.sellPct / 100);

  // Don't sell more than we have
  const actualSellAmount = Math.min(sellAmount, pos.token_amount);
  if (actualSellAmount <= 0) return false;

  const stageNum = currentStage + 1;
  logger.info(
    `TAKE PROFIT stage ${stageNum}/${stages.length} for ${pos.token_symbol || pos.token_mint}: ` +
    `+${pnlPct.toFixed(1)}% — selling ${nextStage.sellPct}% (${actualSellAmount.toFixed(2)} tokens)`,
  );

  const remainingTokensBefore = pos.token_amount;
  const remainingCostBasisBefore = pos.sol_invested;

  const result = await sellToken(pos.token_mint, actualSellAmount);
  if (!result.success) return false;

  const newStage = currentStage + 1;
  const remainingTokens = remainingTokensBefore - actualSellAmount;

  // Realized P&L for this partial exit, using proportional cost basis.
  const costBasisSold = remainingTokensBefore > 0
    ? remainingCostBasisBefore * (actualSellAmount / remainingTokensBefore)
    : 0;
  const remainingCostBasis = Math.max(0, remainingCostBasisBefore - costBasisSold);
  const realizedPnlSol = result.outputAmount - costBasisSold;

  applyTakeProfitStage(pos.token_mint, {
    stage: newStage,
    tokenAmount: Math.max(0, remainingTokens),
    solInvested: remainingCostBasis,
    realizedPnlDeltaSol: realizedPnlSol,
  });

  recordTrade({
    token_mint: pos.token_mint,
    token_symbol: pos.token_symbol,
    side: 'sell',
    sol_amount: result.outputAmount,
    token_amount: actualSellAmount,
    price_sol: actualSellAmount > 0 ? result.outputAmount / actualSellAmount : undefined,
    tx_signature: result.txSignature,
    strategy: pos.strategy,
    status: 'executed',
  });

  updateDailyPnl(realizedPnlSol, realizedPnlSol >= 0);

  await sendTradeNotification({
    type: 'take_profit_partial',
    symbol: pos.token_symbol || pos.token_mint.slice(0, 8),
    mint: pos.token_mint,
    pnlPct,
    pnlSol: realizedPnlSol,
    strategy: pos.strategy,
    txSignature: result.txSignature,
    tpStage: stageNum,
    tpTotal: stages.length,
  });

  return true;
}

export async function checkAllPositions(): Promise<StopLossCheck[]> {
  const positions = getOpenPositions();
  const results: StopLossCheck[] = [];

  for (const pos of positions) {
    try {
      const price = await getTokenPrice(pos.token_mint);
      if (price === null) continue;

      updatePositionPrice(pos.token_mint, price);

      // --- Update peak price (only ratchets up) ---
      const previousPeak = pos.peak_price_sol || pos.entry_price_sol;
      const newPeak = Math.max(previousPeak, price);
      if (newPeak > previousPeak) {
        updatePositionPeakPrice(pos.token_mint, newPeak);
      }

      // --- Calculate dynamic stop ---
      const cfg = getStrategyConfig(pos.strategy);
      const posAgeSec = pos.opened_at
        ? (Date.now() - new Date(pos.opened_at + 'Z').getTime()) / 1000
        : 0;
      const peakGainPct = ((newPeak - pos.entry_price_sol) / pos.entry_price_sol) * 100;
      const pnlPct = ((price - pos.entry_price_sol) / pos.entry_price_sol) * 100;

      const currentStopPct = calculateCurrentStopPct(posAgeSec, peakGainPct, cfg);
      const stopPrice = calculateStopLossPrice(
        newPeak,
        pos.entry_price_sol,
        currentStopPct,
        peakGainPct,
        cfg.breakEvenTriggerPct,
        pos.stop_loss_price ?? undefined,
      );

      // Persist trailing stop to DB
      updatePositionTrailingStop(pos.token_mint, currentStopPct, stopPrice);

      // --- Check stop loss ---
      if (price <= stopPrice) {
        logger.warn(
          `STOP LOSS triggered for ${pos.token_symbol || pos.token_mint}: ` +
          `${pnlPct.toFixed(1)}% (trailing ${currentStopPct.toFixed(0)}% from peak, strategy: ${pos.strategy || 'default'})`,
        );

        const soldTokens = pos.token_amount;
        const result = await sellToken(pos.token_mint, soldTokens);
        if (result.success) {
          const pnlSolFinal = result.outputAmount - pos.sol_invested; // remaining cost basis
          const totalPnlSol = (pos.realized_pnl_sol || 0) + pnlSolFinal;

          // Persist the final exit: remaining position → 0
          const exitPriceSol = soldTokens > 0 ? result.outputAmount / soldTokens : price;
          updatePositionPrice(pos.token_mint, exitPriceSol);
          applyPositionExitDelta(pos.token_mint, {
            tokenAmount: 0,
            solInvested: 0,
            realizedPnlDeltaSol: pnlSolFinal,
          });

          const closeStatus = totalPnlSol >= 0 ? 'closed' : 'stopped';
          closePosition(pos.token_mint, closeStatus);

          // Daily P&L tracks realized cashflow (include partial exits immediately)
          updateDailyPnl(pnlSolFinal, pnlSolFinal >= 0);

          // Strategy stats should evaluate the whole position outcome (partials + final)
          updateStrategyStats(pos.strategy || 'unknown', totalPnlSol, totalPnlSol >= 0);

          recordTrade({
            token_mint: pos.token_mint,
            token_symbol: pos.token_symbol,
            side: 'sell',
            sol_amount: result.outputAmount,
            token_amount: soldTokens,
            price_sol: soldTokens > 0 ? result.outputAmount / soldTokens : undefined,
            tx_signature: result.txSignature,
            strategy: pos.strategy,
            status: 'executed',
          });

          const initialInvested = pos.entry_price_sol * (pos.initial_token_amount || soldTokens || 1);
          const totalPnlPct = initialInvested > 0 ? (totalPnlSol / initialInvested) * 100 : pnlPct;

          await sendTradeNotification({
            type: totalPnlSol >= 0 ? 'take_profit_full' : 'stop_loss',
            symbol: pos.token_symbol || pos.token_mint.slice(0, 8),
            mint: pos.token_mint,
            pnlPct: totalPnlPct,
            pnlSol: totalPnlSol,
            strategy: pos.strategy,
            txSignature: result.txSignature,
            trailingStopPct: currentStopPct,
          });
        }

        results.push({ tokenMint: pos.token_mint, action: 'stop_loss', currentPriceSol: price, entryPriceSol: pos.entry_price_sol, pnlPct });
        continue;
      }

      // --- Check graduated take-profit ---
      const tpExecuted = await handleGraduatedTakeProfit(pos, pnlPct, price);

      results.push({
        tokenMint: pos.token_mint,
        action: tpExecuted ? 'take_profit_stage' : 'hold',
        currentPriceSol: price,
        entryPriceSol: pos.entry_price_sol,
        pnlPct,
      });
    } catch (err) {
      logger.error(`Error checking position ${pos.token_mint}: ${err}`);
    }
  }

  return results;
}

export function startPositionMonitor(intervalMs?: number): ReturnType<typeof setInterval> {
  const ms = intervalMs ?? config.trading.positionCheckIntervalMs;
  logger.info(`Starting position monitor (every ${ms / 1000}s)`);
  return setInterval(() => {
    checkAllPositions().catch((err) =>
      logger.error(`Position monitor error: ${err}`),
    );
  }, ms);
}

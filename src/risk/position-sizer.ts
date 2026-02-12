import { config } from '../config.js';
import { getSolBalance } from '../core/wallet.js';
import { getOpenPositions, getTodayPnl } from '../db/models.js';
import { logger } from '../logger.js';

export interface PositionSize {
  allowed: boolean;
  solAmount: number;
  reason?: string;
}

/**
 * Calculate position size with risk-normalization.
 *
 * When stopLossPct is provided, sizes the position so that the maximum SOL
 * at risk (positionSize * stopPct/100) is equalized across strategies.
 * Wider stops → smaller positions. Tighter stops → larger positions.
 *
 * Without stopLossPct, falls back to the original confidence-based sizing.
 */
export async function calculatePositionSize(
  confidence: number, // 0-1
  stopLossPct?: number, // strategy's initial stop loss %
): Promise<PositionSize> {
  const balance = await getSolBalance();
  const openPositions = getOpenPositions();

  // Check total exposure
  const totalExposed = openPositions.reduce((sum, p) => sum + p.sol_invested, 0);
  const maxExposure = balance * (config.trading.maxTotalExposurePct / 100);

  if (totalExposed >= maxExposure) {
    return {
      allowed: false,
      solAmount: 0,
      reason: `Max exposure reached: ${totalExposed.toFixed(3)} SOL / ${maxExposure.toFixed(3)} SOL`,
    };
  }

  // Check daily loss limit
  const dailyPnl = getTodayPnl();
  const maxDailyLoss = balance * (config.trading.maxDailyLossPct / 100);
  if (dailyPnl.realized_pnl_sol < -maxDailyLoss) {
    return {
      allowed: false,
      solAmount: 0,
      reason: `Daily loss limit hit: ${dailyPnl.realized_pnl_sol.toFixed(3)} SOL`,
    };
  }

  const maxPosition = config.trading.maxPositionSizeSol;
  const remainingExposure = maxExposure - totalExposed;

  let size: number;

  if (stopLossPct && stopLossPct > 0) {
    // Risk-normalized sizing:
    // targetRiskSol = maxPosition * confidence * (referenceStopPct / 100)
    // Use 20% as the reference stop (momentum's stop) — all strategies risk the same SOL
    const referenceStopPct = 20;
    const targetRiskSol = maxPosition * confidence * (referenceStopPct / 100);
    size = targetRiskSol / (stopLossPct / 100);

    logger.info(
      `Risk-normalized sizing: stop=${stopLossPct}%, targetRisk=${targetRiskSol.toFixed(4)} SOL → position=${size.toFixed(4)} SOL`,
    );
  } else {
    // Fallback: original confidence-based sizing
    size = maxPosition * confidence;
  }

  size = Math.min(size, remainingExposure);
  size = Math.min(size, maxPosition); // Never exceed max position regardless of normalization
  size = Math.min(size, balance * 0.9); // Never use more than 90% of balance
  size = Math.max(size, 0.01); // Min 0.01 SOL

  if (size < 0.01) {
    return {
      allowed: false,
      solAmount: 0,
      reason: 'Calculated position too small',
    };
  }

  logger.info(
    `Position size: ${size.toFixed(4)} SOL (confidence: ${(confidence * 100).toFixed(0)}%${stopLossPct ? `, stop: ${stopLossPct}%` : ''}, balance: ${balance.toFixed(3)} SOL)`,
  );

  return {
    allowed: true,
    solAmount: parseFloat(size.toFixed(4)),
  };
}

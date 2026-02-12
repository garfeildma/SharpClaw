import { config } from '../config.js';
import { getSolBalance } from '../core/wallet.js';
import { getTodayPnl, getOpenPositions, getRecentClosedPnl } from '../db/models.js';
import { logger } from '../logger.js';

export interface CircuitBreakerState {
  isTripped: boolean;
  reason?: string;
  canTrade: boolean;
  dailyLoss: number;
  dailyLossLimit: number;
  totalExposure: number;
  maxExposure: number;
}

let manuallyPaused = false;
let trippedUntil: Date | null = null;

export async function checkCircuitBreaker(): Promise<CircuitBreakerState> {
  const balance = await getSolBalance();
  const dailyPnl = getTodayPnl();
  const positions = getOpenPositions();

  const dailyLossLimit = balance * (config.trading.maxDailyLossPct / 100);
  const totalExposure = positions.reduce((sum, p) => sum + p.sol_invested, 0);
  const maxExposure = balance * (config.trading.maxTotalExposurePct / 100);

  logger.debug(`Circuit breaker: balance=${balance.toFixed(4)}, exposure=${totalExposure.toFixed(4)}/${maxExposure.toFixed(4)}, positions=${positions.length}`);

  // Check manual pause
  if (manuallyPaused) {
    return {
      isTripped: true,
      reason: 'Manually paused',
      canTrade: false,
      dailyLoss: dailyPnl.realized_pnl_sol,
      dailyLossLimit,
      totalExposure,
      maxExposure,
    };
  }

  // Check time-based trip
  if (trippedUntil && new Date() < trippedUntil) {
    return {
      isTripped: true,
      reason: `Circuit breaker tripped until ${trippedUntil.toISOString()}`,
      canTrade: false,
      dailyLoss: dailyPnl.realized_pnl_sol,
      dailyLossLimit,
      totalExposure,
      maxExposure,
    };
  }

  // Reset time trip if expired
  if (trippedUntil && new Date() >= trippedUntil) {
    trippedUntil = null;
  }

  // Check daily loss
  if (dailyPnl.realized_pnl_sol < -dailyLossLimit) {
    // Trip for 1 hour
    trippedUntil = new Date(Date.now() + 60 * 60 * 1000);
    logger.error(
      `CIRCUIT BREAKER: Daily loss ${dailyPnl.realized_pnl_sol.toFixed(3)} SOL exceeds limit ${dailyLossLimit.toFixed(3)} SOL`,
    );
    return {
      isTripped: true,
      reason: `Daily loss limit exceeded (${dailyPnl.realized_pnl_sol.toFixed(3)} SOL)`,
      canTrade: false,
      dailyLoss: dailyPnl.realized_pnl_sol,
      dailyLossLimit,
      totalExposure,
      maxExposure,
    };
  }

  // Check rolling cumulative loss: if last 5 closed trades net negative beyond 50% of daily limit, cool off
  const recentPnl = getRecentClosedPnl(5);
  if (recentPnl.count >= 5 && recentPnl.totalPnlSol < -(dailyLossLimit * 0.5)) {
    trippedUntil = new Date(Date.now() + 30 * 60 * 1000); // 30 min
    logger.warn(
      `CIRCUIT BREAKER: Last ${recentPnl.count} trades net ${recentPnl.totalPnlSol.toFixed(4)} SOL — cooling off 30min`,
    );
    return {
      isTripped: true,
      reason: `Recent trades net ${recentPnl.totalPnlSol.toFixed(4)} SOL — cooling off`,
      canTrade: false,
      dailyLoss: dailyPnl.realized_pnl_sol,
      dailyLossLimit,
      totalExposure,
      maxExposure,
    };
  }

  // Check total exposure (skip if maxExposure is ~0 due to RPC error)
  if (maxExposure > 0.001 && totalExposure >= maxExposure) {
    return {
      isTripped: false,
      reason: 'Max exposure reached - no new positions',
      canTrade: false,
      dailyLoss: dailyPnl.realized_pnl_sol,
      dailyLossLimit,
      totalExposure,
      maxExposure,
    };
  }

  return {
    isTripped: false,
    canTrade: true,
    dailyLoss: dailyPnl.realized_pnl_sol,
    dailyLossLimit,
    totalExposure,
    maxExposure,
  };
}

export function pauseTrading() {
  manuallyPaused = true;
  logger.warn('Trading manually paused');
}

export function resumeTrading() {
  manuallyPaused = false;
  trippedUntil = null;
  logger.info('Trading resumed');
}

export function isPaused(): boolean {
  return manuallyPaused;
}

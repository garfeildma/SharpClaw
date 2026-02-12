import { getAllStrategyStats, StrategyStats } from '../db/models.js';

export interface AdaptiveFactors {
  confidenceScale: number;  // multiply raw confidence [0.0 – 1.5]
  stopAdjustPct: number;    // add to initialStopPct [-5 to +10]
  disabled: boolean;        // block new entries
  reason: string;
}

// --- Constants ---
const MIN_SAMPLE_SIZE = 10;
const CONFIDENCE_FLOOR = 0.3;
const CONFIDENCE_CEILING = 1.5;
const STOP_ADJUST_MAX = 10;   // max stop widening (pct pts)
const STOP_ADJUST_MIN = -5;   // max stop tightening (pct pts)
const DISABLE_THRESHOLD = 20; // min trades for auto-disable
const DISABLE_Z_SCORE = -1.65; // one-tailed 95% significance

const NEUTRAL: AdaptiveFactors = {
  confidenceScale: 1.0,
  stopAdjustPct: 0,
  disabled: false,
  reason: 'insufficient data',
};

/**
 * Compute adaptive scaling factors for a strategy based on its historical performance.
 * Pure computation — no DB writes.
 */
export function getAdaptiveFactors(strategy: string): AdaptiveFactors {
  const allStats = getAllStrategyStats();
  const stats = allStats.find((s) => s.strategy === strategy);

  if (!stats || stats.trade_count < MIN_SAMPLE_SIZE) {
    return { ...NEUTRAL };
  }

  const { trade_count, win_count, loss_count, total_win_sol, total_loss_sol } = stats;
  const winRate = win_count / trade_count;
  const lossRate = 1 - winRate;
  const avgWin = win_count > 0 ? total_win_sol / win_count : 0;
  const avgLoss = loss_count > 0 ? total_loss_sol / loss_count : 0;
  const expectancy = (total_win_sol - total_loss_sol) / trade_count;

  // --- Confidence scaling ---
  // Normalize expectancy by average trade size to get a [-1, +1] range
  const avgTradeSize = (total_win_sol + total_loss_sol) / trade_count;
  const normalizedExpectancy = avgTradeSize > 0 ? expectancy / avgTradeSize : 0;
  let confidenceScale = clamp(1.0 + normalizedExpectancy, CONFIDENCE_FLOOR, CONFIDENCE_CEILING);

  // --- Auto-disable (z-test on expectancy) ---
  let disabled = false;
  let reason = '';

  if (trade_count >= DISABLE_THRESHOLD) {
    // Variance from mixed win/loss distribution
    const variance = winRate * avgWin * avgWin + lossRate * avgLoss * avgLoss - expectancy * expectancy;
    const stdErr = variance > 0 ? Math.sqrt(variance) / Math.sqrt(trade_count) : 0;
    const z = stdErr > 0 ? expectancy / stdErr : (expectancy < 0 ? -Infinity : Infinity);

    if (z < DISABLE_Z_SCORE) {
      disabled = true;
      confidenceScale = 0;
      reason = `z=${z.toFixed(2)} < ${DISABLE_Z_SCORE} (${trade_count} trades, exp=${expectancy.toFixed(4)})`;
      return { confidenceScale, stopAdjustPct: 0, disabled, reason };
    }
  }

  // --- Stop-loss tuning ---
  let stopAdjustPct = 0;

  if (lossRate > 0.6 && avgLoss > 0 && avgLoss < avgWin * 0.8) {
    // Many small losses — likely noise stop-outs → widen stop
    // Scale: lossRate from 0.6→1.0 maps to 0→STOP_ADJUST_MAX
    const widenFactor = (lossRate - 0.6) / 0.4;
    stopAdjustPct = clamp(widenFactor * STOP_ADJUST_MAX, 0, STOP_ADJUST_MAX);
  } else if (lossRate < 0.4 && avgLoss > avgWin * 1.5) {
    // Few but oversized losses → tighten stop
    // Scale: lossRate from 0.4→0.0 maps to 0→STOP_ADJUST_MIN
    const tightenFactor = (0.4 - lossRate) / 0.4;
    stopAdjustPct = clamp(tightenFactor * STOP_ADJUST_MIN, STOP_ADJUST_MIN, 0);
  }

  reason = `exp=${expectancy >= 0 ? '+' : ''}${expectancy.toFixed(4)}, wr=${(winRate * 100).toFixed(0)}%`;

  return {
    confidenceScale: round2(confidenceScale),
    stopAdjustPct: round1(stopAdjustPct),
    disabled,
    reason,
  };
}

/**
 * Format per-strategy adaptive data as a multi-line string for AI context.
 */
export function formatAdaptiveContext(): string {
  const allStats = getAllStrategyStats();
  if (allStats.length === 0) return '';

  const lines = ['Strategy Adaptive Feedback:'];

  for (const stats of allStats) {
    const factors = getAdaptiveFactors(stats.strategy);
    const winRate = stats.trade_count > 0 ? (stats.win_count / stats.trade_count) * 100 : 0;
    const avgWin = stats.win_count > 0 ? stats.total_win_sol / stats.win_count : 0;
    const avgLoss = stats.loss_count > 0 ? stats.total_loss_sol / stats.loss_count : 0;
    const expectancy = stats.trade_count > 0
      ? (stats.total_win_sol - stats.total_loss_sol) / stats.trade_count
      : 0;

    const status = factors.disabled ? 'DISABLED' : 'Active';
    lines.push(
      `- ${stats.strategy}: ${stats.trade_count} trades | WR ${winRate.toFixed(0)}% | ` +
      `Exp ${expectancy >= 0 ? '+' : ''}${expectancy.toFixed(4)} SOL | ` +
      `AvgW +${avgWin.toFixed(4)} / AvgL -${avgLoss.toFixed(4)} | ` +
      `Conf ${factors.confidenceScale.toFixed(2)}x | Stop ${factors.stopAdjustPct >= 0 ? '+' : ''}${factors.stopAdjustPct.toFixed(1)}% | ${status}`,
    );
  }

  return lines.join('\n');
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

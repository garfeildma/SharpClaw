import { config } from './config.js';
import { logger } from './logger.js';
import { getDb } from './db/database.js';
import {
  addToWatchlist,
  applyPositionExitDelta,
  closePosition,
  getActiveWatchlist,
  getAllStrategyStats,
  getOpenPositions,
  getPosition,
  getRecentTrades,
  getTodayPnl,
  openPosition,
  recordTrade,
  removeFromWatchlist,
  updateDailyPnl,
  updatePositionPrice,
  updateStrategyStats,
} from './db/models.js';
import { getAllTokenBalances, getKeypair, getSolBalance } from './core/wallet.js';
import { buyToken, sellToken } from './core/swap.js';
import { checkCircuitBreaker, isPaused, pauseTrading, resumeTrading } from './risk/circuit-breaker.js';
import { getAdaptiveFactors } from './risk/adaptive.js';
import { analyzeToken } from './analysis/technical.js';
import { analyzeSentiment, getTokenHypeScore } from './analysis/sentiment.js';
import { checkRugPull, getTokenMetadata } from './analysis/rugcheck.js';
import { filterToken } from './detection/token-filter.js';
import { evaluateTokenWithAI } from './strategy/manager.js';

function usage(exitCode: number = 1) {
  console.log(`
SharpClaw CLI

Usage:
  bun run src/cli.ts <command> [args...]

Commands:
  balance
  positions
  trades
  pnl
  status
  analyze <mint>
  buy <mint> <sol>
  sell <mint> [tokenAmount]
  watch <mint> [symbol]
  unwatch <mint>
  watchlist
  pause
  resume
`);
  process.exit(exitCode);
}

function requireArg(value: string | undefined, name: string): string {
  if (!value) {
    console.error(`Missing required argument: ${name}`);
    usage(1);
  }
  return value!;
}

function parseNumber(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`Invalid ${name}: ${value}`);
    process.exit(1);
  }
  return n;
}

async function cmdBalance() {
  getDb();
  const kp = getKeypair();
  const sol = await getSolBalance();
  const tokens = await getAllTokenBalances();

  console.log(`Wallet: ${kp.publicKey.toBase58()}`);
  console.log(`SOL: ${sol.toFixed(6)}`);
  console.log('');

  if (tokens.length === 0) {
    console.log('Tokens: (none)');
    return;
  }

  console.log('Tokens:');
  for (const t of tokens) {
    console.log(`- ${t.mint}  ${t.amount.toFixed(6)} (decimals=${t.decimals})`);
  }
}

async function cmdPositions() {
  getDb();
  const positions = getOpenPositions();
  if (positions.length === 0) {
    console.log('No open positions.');
    return;
  }

  console.log(`Open positions: ${positions.length}\n`);
  for (const p of positions) {
    const current = p.current_price_sol ?? p.entry_price_sol;
    const pnlPct = ((current - p.entry_price_sol) / p.entry_price_sol) * 100;
    console.log(
      `- ${p.token_symbol || p.token_mint.slice(0, 8)} ` +
      `mint=${p.token_mint} ` +
      `strategy=${p.strategy || 'unknown'} ` +
      `invested=${p.sol_invested.toFixed(4)} SOL ` +
      `tokens=${p.token_amount.toFixed(4)} ` +
      `entry=${p.entry_price_sol.toExponential(6)} ` +
      `current=${current.toExponential(6)} ` +
      `pnl=${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}% ` +
      `stop=${(p.stop_loss_price ?? 0).toExponential(6)} ` +
      `tpStage=${p.take_profit_stage ?? 0}`,
    );
  }
}

async function cmdTrades() {
  getDb();
  const trades = getRecentTrades(20);
  if (trades.length === 0) {
    console.log('No trades recorded.');
    return;
  }

  for (const t of trades) {
    console.log(
      `${t.created_at || ''} ` +
      `${t.side.toUpperCase()} ` +
      `${t.token_symbol || t.token_mint.slice(0, 8)} ` +
      `sol=${t.sol_amount.toFixed(4)} ` +
      `token=${t.token_amount.toFixed(4)} ` +
      `strategy=${t.strategy || 'unknown'} ` +
      `${t.tx_signature ? `tx=${t.tx_signature}` : ''}`.trim(),
    );
  }
}

async function cmdPnl() {
  getDb();
  const daily = getTodayPnl();
  const stats = getAllStrategyStats();

  console.log(`Date: ${daily.date}`);
  console.log(`Realized PnL: ${daily.realized_pnl_sol >= 0 ? '+' : ''}${daily.realized_pnl_sol.toFixed(4)} SOL`);
  console.log(`Trades: ${daily.trade_count} (${daily.win_count}W/${daily.loss_count}L)`);

  if (stats.length === 0) return;

  console.log('\nStrategy stats:');
  for (const s of stats) {
    const winRate = s.trade_count > 0 ? (s.win_count / s.trade_count) * 100 : 0;
    const avgWin = s.win_count > 0 ? s.total_win_sol / s.win_count : 0;
    const avgLoss = s.loss_count > 0 ? s.total_loss_sol / s.loss_count : 0;
    const expectancy = s.trade_count > 0 ? (s.total_win_sol - s.total_loss_sol) / s.trade_count : 0;
    const rr = avgLoss > 0 ? avgWin / avgLoss : 0;

    const adaptive = getAdaptiveFactors(s.strategy);
    const status = adaptive.disabled ? `DISABLED (${adaptive.reason})` : adaptive.reason;

    console.log(
      `- ${s.strategy}: trades=${s.trade_count} WR=${winRate.toFixed(0)}% ` +
      `exp=${expectancy >= 0 ? '+' : ''}${expectancy.toFixed(4)} ` +
      `avgW=+${avgWin.toFixed(4)} avgL=-${avgLoss.toFixed(4)} R:R=${rr.toFixed(2)} ` +
      `conf=${adaptive.confidenceScale.toFixed(2)}x stop=${adaptive.stopAdjustPct >= 0 ? '+' : ''}${adaptive.stopAdjustPct.toFixed(1)}% ` +
      `${status}`,
    );
  }
}

async function cmdStatus() {
  getDb();
  const balance = await getSolBalance();
  const cb = await checkCircuitBreaker();
  const positions = getOpenPositions();
  const exposure = positions.reduce((sum, p) => sum + p.sol_invested, 0);

  console.log(`Paused: ${isPaused() ? 'YES' : 'NO'}`);
  console.log(`Can trade: ${cb.canTrade ? 'YES' : 'NO'}${cb.reason ? ` (${cb.reason})` : ''}`);
  console.log(`Balance: ${balance.toFixed(4)} SOL`);
  console.log(`Exposure: ${exposure.toFixed(4)} / ${cb.maxExposure.toFixed(4)} SOL`);
  console.log(`Daily PnL: ${cb.dailyLoss.toFixed(4)} / -${cb.dailyLossLimit.toFixed(4)} SOL`);
  console.log(`Open positions: ${positions.length}`);
}

async function cmdAnalyze(mint: string) {
  getDb();

  const meta = await getTokenMetadata(mint);
  const symbol = meta?.symbol && meta.symbol !== '???' ? meta.symbol : mint.slice(0, 8);

  console.log(`Token: ${symbol} (${mint})\n`);

  const [rug, filter, technical, hype, sentiment] = await Promise.all([
    checkRugPull(mint),
    filterToken(mint),
    analyzeToken(mint),
    getTokenHypeScore(mint),
    analyzeSentiment(symbol, mint),
  ]);

  console.log(`RugCheck: score=${rug.score}/100 good=${rug.isGood} risks=${rug.risks.length ? rug.risks.join(', ') : 'none'}`);
  console.log(`Filter: passed=${filter.passed} reasons=${filter.reasons.length ? filter.reasons.join('; ') : 'none'}`);
  console.log('');
  console.log(`Technical: RSI=${technical.rsi ?? 'N/A'} MACD=${technical.macdSignal} vol=${technical.volumeTrend} buyPressure=${technical.buyPressure.toFixed(0)}% 1h=${technical.priceChange1h.toFixed(1)}% 24h=${technical.priceChange24h.toFixed(1)}% signal=${technical.overallSignal}`);
  console.log(`Sentiment: ${sentiment.label} score=${sentiment.score} conf=${(sentiment.confidence * 100).toFixed(0)}% posts=${sentiment.tweetCount}`);
  console.log(`Hype: ${hype}/100`);

  if (!config.ai.anthropicApiKey) return;

  console.log('\nAI decision:');
  const decision = await evaluateTokenWithAI(mint, symbol);
  console.log(JSON.stringify(decision, null, 2));
}

async function cmdBuy(mint: string, solStr: string) {
  getDb();

  const sol = parseNumber(solStr, 'SOL amount');

  const cb = await checkCircuitBreaker();
  if (!cb.canTrade) {
    console.error(`Blocked by circuit breaker: ${cb.reason || 'cannot trade'}`);
    process.exit(1);
  }

  if (sol > config.trading.maxPositionSizeSol) {
    console.error(`SOL amount exceeds MAX_POSITION_SIZE_SOL (${config.trading.maxPositionSizeSol}).`);
    process.exit(1);
  }

  const result = await buyToken(mint, sol);
  if (!result.success) {
    console.error(`Buy failed: ${result.error}`);
    process.exit(1);
  }

  const symbol = mint.slice(0, 8);
  const pricePerToken = sol / result.outputAmount;

  recordTrade({
    token_mint: mint,
    token_symbol: symbol,
    side: 'buy',
    sol_amount: sol,
    token_amount: result.outputAmount,
    price_sol: pricePerToken,
    tx_signature: result.txSignature,
    strategy: 'manual',
    status: 'executed',
  });

  openPosition({
    token_mint: mint,
    token_symbol: symbol,
    entry_price_sol: pricePerToken,
    current_price_sol: pricePerToken,
    token_amount: result.outputAmount,
    sol_invested: sol,
    realized_pnl_sol: 0,
    stop_loss_price: pricePerToken * (1 - config.trading.stopLossPct / 100),
    strategy: 'manual',
    status: 'open',
    peak_price_sol: pricePerToken,
    initial_token_amount: result.outputAmount,
    trailing_stop_pct: config.trading.stopLossPct,
    take_profit_stage: 0,
  });

  console.log(`Bought ${result.outputAmount.toFixed(6)} tokens for ${sol.toFixed(4)} SOL (tx: ${result.txSignature})`);
}

async function cmdSell(mint: string, tokenAmountStr?: string) {
  getDb();

  const pos = getPosition(mint);
  if (!pos) {
    console.error('No open position for this mint.');
    process.exit(1);
  }

  const sellTokens = tokenAmountStr ? parseNumber(tokenAmountStr, 'token amount') : pos.token_amount;
  if (sellTokens > pos.token_amount) {
    console.error(`Cannot sell ${sellTokens} tokens; only ${pos.token_amount} available.`);
    process.exit(1);
  }

  const result = await sellToken(mint, sellTokens);
  if (!result.success) {
    console.error(`Sell failed: ${result.error}`);
    process.exit(1);
  }

  const exitPriceSol = sellTokens > 0 ? result.outputAmount / sellTokens : pos.current_price_sol ?? pos.entry_price_sol;
  updatePositionPrice(mint, exitPriceSol);

  const costBasisSold = pos.token_amount > 0
    ? pos.sol_invested * (sellTokens / pos.token_amount)
    : 0;
  const remainingTokens = Math.max(0, pos.token_amount - sellTokens);
  const remainingCostBasis = Math.max(0, pos.sol_invested - costBasisSold);
  const pnlSol = result.outputAmount - costBasisSold;

  const isFinal = remainingTokens <= 0;

  applyPositionExitDelta(mint, {
    tokenAmount: remainingTokens,
    solInvested: remainingCostBasis,
    realizedPnlDeltaSol: pnlSol,
  });

  recordTrade({
    token_mint: mint,
    token_symbol: pos.token_symbol,
    side: 'sell',
    sol_amount: result.outputAmount,
    token_amount: sellTokens,
    price_sol: exitPriceSol,
    tx_signature: result.txSignature,
    strategy: pos.strategy || 'manual',
    status: 'executed',
  });

  updateDailyPnl(pnlSol, pnlSol >= 0);

  if (isFinal) {
    const totalPnlSol = (pos.realized_pnl_sol || 0) + pnlSol;
    const status = totalPnlSol >= 0 ? 'closed' : 'stopped';
    closePosition(mint, status);
    updateStrategyStats(pos.strategy || 'manual', totalPnlSol, totalPnlSol >= 0);
  }

  console.log(`Sold ${sellTokens.toFixed(6)} tokens for ${result.outputAmount.toFixed(6)} SOL (tx: ${result.txSignature})`);
  console.log(`Realized: ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(6)} SOL`);
}

async function cmdWatch(mint: string, symbol?: string) {
  getDb();
  addToWatchlist(mint, symbol || mint.slice(0, 8), 'manual');
  console.log(`Watching ${symbol || mint.slice(0, 8)} (${mint})`);
}

async function cmdUnwatch(mint: string) {
  getDb();
  removeFromWatchlist(mint);
  console.log(`Unwatched ${mint}`);
}

async function cmdWatchlist() {
  getDb();
  const w = getActiveWatchlist();
  if (w.length === 0) {
    console.log('Watchlist empty.');
    return;
  }
  for (const e of w) {
    console.log(`${e.symbol} ${e.mint} (source=${e.source}) last=${e.last_evaluated_at || 'never'}`);
  }
}

async function cmdPause() {
  getDb();
  pauseTrading();
  console.log('Trading paused.');
}

async function cmdResume() {
  getDb();
  resumeTrading();
  console.log('Trading resumed.');
}

async function main() {
  const [, , cmdRaw, ...args] = process.argv;
  const cmd = cmdRaw?.toLowerCase();

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    usage(0);
  }

  try {
    switch (cmd) {
      case 'balance':
        await cmdBalance();
        break;
      case 'positions':
        await cmdPositions();
        break;
      case 'trades':
        await cmdTrades();
        break;
      case 'pnl':
        await cmdPnl();
        break;
      case 'status':
        await cmdStatus();
        break;
      case 'analyze':
        await cmdAnalyze(requireArg(args[0], 'mint'));
        break;
      case 'buy':
        await cmdBuy(requireArg(args[0], 'mint'), requireArg(args[1], 'sol'));
        break;
      case 'sell':
        await cmdSell(requireArg(args[0], 'mint'), args[1]);
        break;
      case 'watch':
        await cmdWatch(requireArg(args[0], 'mint'), args[1]);
        break;
      case 'unwatch':
        await cmdUnwatch(requireArg(args[0], 'mint'));
        break;
      case 'watchlist':
        await cmdWatchlist();
        break;
      case 'pause':
        await cmdPause();
        break;
      case 'resume':
        await cmdResume();
        break;
      default:
        console.error(`Unknown command: ${cmd}`);
        usage(1);
    }
  } catch (err) {
    logger.error(err);
    process.exit(1);
  }
}

main();

import { getDb } from './database.js';

export interface Trade {
  id?: number;
  token_mint: string;
  token_symbol?: string;
  side: 'buy' | 'sell';
  sol_amount: number;
  token_amount: number;
  price_sol?: number;
  tx_signature?: string;
  strategy?: string;
  status: string;
  created_at?: string;
}

export interface Position {
  id?: number;
  token_mint: string;
  token_symbol?: string;
  entry_price_sol: number;
  current_price_sol?: number;
  token_amount: number;
  sol_invested: number;
  realized_pnl_sol?: number;
  stop_loss_price?: number;
  take_profit_price?: number;
  strategy?: string;
  status: 'open' | 'closed' | 'stopped';
  opened_at?: string;
  closed_at?: string;
  peak_price_sol?: number;
  trailing_stop_pct?: number;
  take_profit_stage?: number;
  initial_token_amount?: number;
}

export interface DailyPnl {
  date: string;
  realized_pnl_sol: number;
  trade_count: number;
  win_count: number;
  loss_count: number;
}

function lastInsertId(): number {
  const db = getDb();
  const row = db.prepare('SELECT last_insert_rowid() as id').get() as { id: number };
  return row.id;
}

export function recordTrade(trade: Omit<Trade, 'id' | 'created_at'>): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO trades (token_mint, token_symbol, side, sol_amount, token_amount, price_sol, tx_signature, strategy, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    trade.token_mint,
    trade.token_symbol || null,
    trade.side,
    trade.sol_amount,
    trade.token_amount,
    trade.price_sol || null,
    trade.tx_signature || null,
    trade.strategy || null,
    trade.status,
  );
  return lastInsertId();
}

export function openPosition(pos: Omit<Position, 'id' | 'opened_at' | 'closed_at'>): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO positions (token_mint, token_symbol, entry_price_sol, current_price_sol, token_amount, sol_invested, realized_pnl_sol, stop_loss_price, take_profit_price, strategy, status, peak_price_sol, trailing_stop_pct, take_profit_stage, initial_token_amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(token_mint) DO UPDATE SET
      token_amount = token_amount + excluded.token_amount,
      sol_invested = sol_invested + excluded.sol_invested,
      current_price_sol = excluded.current_price_sol
  `).run(
    pos.token_mint,
    pos.token_symbol || null,
    pos.entry_price_sol,
    pos.current_price_sol || pos.entry_price_sol,
    pos.token_amount,
    pos.sol_invested,
    pos.realized_pnl_sol ?? 0,
    pos.stop_loss_price || null,
    pos.take_profit_price || null,
    pos.strategy || null,
    pos.status,
    pos.peak_price_sol || pos.entry_price_sol,
    pos.trailing_stop_pct || null,
    pos.take_profit_stage ?? 0,
    pos.initial_token_amount || pos.token_amount,
  );
  return lastInsertId();
}

export function closePosition(tokenMint: string, status: 'closed' | 'stopped' = 'closed') {
  const db = getDb();
  db.prepare(`
    UPDATE positions SET status = ?, closed_at = datetime('now') WHERE token_mint = ? AND status = 'open'
  `).run(status, tokenMint);
}

export function getOpenPositions(): Position[] {
  const db = getDb();
  return db.prepare('SELECT * FROM positions WHERE status = ?').all('open') as Position[];
}

export function getPosition(tokenMint: string): Position | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM positions WHERE token_mint = ? AND status = ?').get(tokenMint, 'open') as Position | undefined;
}

export function updatePositionPrice(tokenMint: string, price: number) {
  const db = getDb();
  db.prepare('UPDATE positions SET current_price_sol = ? WHERE token_mint = ? AND status = ?').run(price, tokenMint, 'open');
}

export function updatePositionPeakPrice(tokenMint: string, peakPrice: number) {
  const db = getDb();
  db.prepare('UPDATE positions SET peak_price_sol = ? WHERE token_mint = ? AND status = ?').run(peakPrice, tokenMint, 'open');
}

export function updatePositionTrailingStop(tokenMint: string, trailingStopPct: number, stopLossPrice: number) {
  const db = getDb();
  db.prepare('UPDATE positions SET trailing_stop_pct = ?, stop_loss_price = ? WHERE token_mint = ? AND status = ?').run(trailingStopPct, stopLossPrice, tokenMint, 'open');
}

export function updateTakeProfitStage(tokenMint: string, stage: number) {
  const db = getDb();
  db.prepare('UPDATE positions SET take_profit_stage = ? WHERE token_mint = ? AND status = ?').run(stage, tokenMint, 'open');
}

export function updatePositionTokenAmount(tokenMint: string, tokenAmount: number) {
  const db = getDb();
  db.prepare('UPDATE positions SET token_amount = ? WHERE token_mint = ? AND status = ?').run(tokenAmount, tokenMint, 'open');
}

export function applyPositionExitDelta(
  tokenMint: string,
  next: { tokenAmount: number; solInvested: number; realizedPnlDeltaSol: number },
) {
  const db = getDb();
  db.prepare(`
    UPDATE positions
    SET token_amount = ?,
        sol_invested = ?,
        realized_pnl_sol = COALESCE(realized_pnl_sol, 0) + ?
    WHERE token_mint = ? AND status = 'open'
  `).run(
    next.tokenAmount,
    next.solInvested,
    next.realizedPnlDeltaSol,
    tokenMint,
  );
}

export function applyTakeProfitStage(
  tokenMint: string,
  next: { stage: number; tokenAmount: number; solInvested: number; realizedPnlDeltaSol: number },
) {
  const db = getDb();
  db.prepare(`
    UPDATE positions
    SET take_profit_stage = ?,
        token_amount = ?,
        sol_invested = ?,
        realized_pnl_sol = COALESCE(realized_pnl_sol, 0) + ?
    WHERE token_mint = ? AND status = 'open'
  `).run(
    next.stage,
    next.tokenAmount,
    next.solInvested,
    next.realizedPnlDeltaSol,
    tokenMint,
  );
}

export function getRecentTrades(limit: number = 20): Trade[] {
  const db = getDb();
  return db.prepare('SELECT * FROM trades ORDER BY created_at DESC LIMIT ?').all(limit) as Trade[];
}

export function getTodayPnl(): DailyPnl {
  const db = getDb();
  const today = new Date().toISOString().split('T')[0];
  const row = db.prepare('SELECT * FROM daily_pnl WHERE date = ?').get(today) as DailyPnl | undefined;
  return row || { date: today, realized_pnl_sol: 0, trade_count: 0, win_count: 0, loss_count: 0 };
}

export function updateDailyPnl(pnlSol: number, isWin: boolean) {
  const db = getDb();
  const today = new Date().toISOString().split('T')[0];
  db.prepare(`
    INSERT INTO daily_pnl (date, realized_pnl_sol, trade_count, win_count, loss_count)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      realized_pnl_sol = realized_pnl_sol + excluded.realized_pnl_sol,
      trade_count = trade_count + 1,
      win_count = win_count + excluded.win_count,
      loss_count = loss_count + excluded.loss_count
  `).run(today, pnlSol, isWin ? 1 : 0, isWin ? 0 : 1);
}

// --- Strategy Stats ---

export interface StrategyStats {
  strategy: string;
  trade_count: number;
  win_count: number;
  loss_count: number;
  total_win_sol: number;
  total_loss_sol: number;
}

export function updateStrategyStats(strategy: string, pnlSol: number, isWin: boolean) {
  const db = getDb();
  db.prepare(`
    INSERT INTO strategy_stats (strategy, trade_count, win_count, loss_count, total_win_sol, total_loss_sol)
    VALUES (?, 1, ?, ?, ?, ?)
    ON CONFLICT(strategy) DO UPDATE SET
      trade_count = trade_count + 1,
      win_count = win_count + excluded.win_count,
      loss_count = loss_count + excluded.loss_count,
      total_win_sol = total_win_sol + excluded.total_win_sol,
      total_loss_sol = total_loss_sol + excluded.total_loss_sol
  `).run(
    strategy,
    isWin ? 1 : 0,
    isWin ? 0 : 1,
    isWin ? pnlSol : 0,
    isWin ? 0 : Math.abs(pnlSol),
  );
}

export function getAllStrategyStats(): StrategyStats[] {
  const db = getDb();
  return db.prepare('SELECT * FROM strategy_stats ORDER BY trade_count DESC').all() as StrategyStats[];
}

export function getRecentClosedPnl(limit: number = 5): { count: number; totalPnlSol: number } {
  const db = getDb();
  const closedPositions = db.prepare(`
    SELECT realized_pnl_sol FROM positions
    WHERE status IN ('closed', 'stopped')
    ORDER BY closed_at DESC LIMIT ?
  `).all(limit) as { realized_pnl_sol: number }[];

  const totalPnl = closedPositions.reduce((sum, p) => sum + (p.realized_pnl_sol || 0), 0);
  return { count: closedPositions.length, totalPnlSol: totalPnl };
}

export function cacheToken(mint: string, data: { symbol?: string; name?: string; decimals?: number; is_safe?: boolean; rug_score?: number }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO token_cache (mint, symbol, name, decimals, is_safe, rug_score)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(mint) DO UPDATE SET
      symbol = COALESCE(excluded.symbol, symbol),
      name = COALESCE(excluded.name, name),
      decimals = COALESCE(excluded.decimals, decimals),
      is_safe = COALESCE(excluded.is_safe, is_safe),
      rug_score = COALESCE(excluded.rug_score, rug_score),
      checked_at = datetime('now')
  `).run(mint, data.symbol || null, data.name || null, data.decimals || null, data.is_safe ? 1 : 0, data.rug_score || null);
}

export function getCachedToken(mint: string) {
  const db = getDb();
  return db.prepare('SELECT * FROM token_cache WHERE mint = ?').get(mint) as {
    mint: string; symbol: string; name: string; decimals: number; is_safe: number; rug_score: number; checked_at: string;
  } | undefined;
}

// --- Watchlist ---

export interface WatchlistEntry {
  mint: string;
  symbol: string;
  source: string;
  added_at: string;
  last_evaluated_at: string | null;
  active: number;
}

export function addToWatchlist(mint: string, symbol: string, source: string = 'manual') {
  const db = getDb();
  db.prepare(`
    INSERT INTO watchlist (mint, symbol, source) VALUES (?, ?, ?)
    ON CONFLICT(mint) DO UPDATE SET symbol = excluded.symbol, active = 1
  `).run(mint, symbol, source);
}

export function removeFromWatchlist(mint: string) {
  const db = getDb();
  db.prepare('UPDATE watchlist SET active = 0 WHERE mint = ?').run(mint);
}

export function getActiveWatchlist(): WatchlistEntry[] {
  const db = getDb();
  return db.prepare('SELECT * FROM watchlist WHERE active = 1').all() as WatchlistEntry[];
}

export function updateWatchlistEvaluated(mint: string) {
  const db = getDb();
  db.prepare("UPDATE watchlist SET last_evaluated_at = datetime('now') WHERE mint = ?").run(mint);
}

export function clearWatchlistBySource(source: string) {
  const db = getDb();
  db.prepare('UPDATE watchlist SET active = 0 WHERE source = ?').run(source);
}

import { Database } from 'bun:sqlite';
import fs from 'fs';
import path from 'path';
import { logger } from '../logger.js';

let db: Database | null = null;

export function getDb(): Database {
  if (!db) {
    const dbPath = path.resolve(process.cwd(), 'data', 'trading.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new Database(dbPath, { create: true });
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    initTables(db);
    migratePositionsTable(db);
    logger.info(`Database initialized at ${dbPath}`);
  }
  return db;
}

function migratePositionsTable(db: Database) {
  const newColumns = [
    { name: 'peak_price_sol', def: 'REAL' },
    { name: 'trailing_stop_pct', def: 'REAL' },
    { name: 'take_profit_stage', def: 'INTEGER DEFAULT 0' },
    { name: 'initial_token_amount', def: 'REAL' },
    { name: 'realized_pnl_sol', def: 'REAL NOT NULL DEFAULT 0' },
  ];
  for (const col of newColumns) {
    try {
      db.exec(`ALTER TABLE positions ADD COLUMN ${col.name} ${col.def}`);
      logger.info(`Added column positions.${col.name}`);
    } catch {
      // Column already exists — ignore
    }
  }
}

function initTables(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_mint TEXT NOT NULL,
      token_symbol TEXT,
      side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
      sol_amount REAL NOT NULL,
      token_amount REAL NOT NULL,
      price_sol REAL,
      tx_signature TEXT,
      strategy TEXT,
      status TEXT NOT NULL DEFAULT 'executed',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_mint TEXT NOT NULL UNIQUE,
      token_symbol TEXT,
      entry_price_sol REAL NOT NULL,
      current_price_sol REAL,
      token_amount REAL NOT NULL,
      sol_invested REAL NOT NULL,
      realized_pnl_sol REAL NOT NULL DEFAULT 0,
      stop_loss_price REAL,
      take_profit_price REAL,
      strategy TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed', 'stopped')),
      opened_at TEXT NOT NULL DEFAULT (datetime('now')),
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS daily_pnl (
      date TEXT PRIMARY KEY,
      realized_pnl_sol REAL NOT NULL DEFAULT 0,
      trade_count INTEGER NOT NULL DEFAULT 0,
      win_count INTEGER NOT NULL DEFAULT 0,
      loss_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS token_cache (
      mint TEXT PRIMARY KEY,
      symbol TEXT,
      name TEXT,
      decimals INTEGER,
      is_safe INTEGER DEFAULT 0,
      rug_score REAL,
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      mint TEXT PRIMARY KEY,
      symbol TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_evaluated_at TEXT,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS strategy_stats (
      strategy TEXT PRIMARY KEY,
      trade_count INTEGER NOT NULL DEFAULT 0,
      win_count INTEGER NOT NULL DEFAULT 0,
      loss_count INTEGER NOT NULL DEFAULT 0,
      total_win_sol REAL NOT NULL DEFAULT 0,
      total_loss_sol REAL NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_trades_token ON trades(token_mint);
    CREATE INDEX IF NOT EXISTS idx_trades_created ON trades(created_at);
    CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
    CREATE INDEX IF NOT EXISTS idx_watchlist_active ON watchlist(active);
  `);
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Smoke tests: validates that key modules load,
 * DB initializes, and core external dependencies are reachable.
 *
 * Note: these tests hit real network endpoints (Solana RPC + public APIs).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import fs from 'fs';
import os from 'os';
import path from 'path';

let tmpDir = '';
const originalCwd = process.cwd();
const networkEnabled = process.env.SMOKE_NETWORK === '1';

beforeAll(() => {
  // Generate a throwaway wallet if none is configured
  if (!process.env.WALLET_PRIVATE_KEY) {
    const kp = Keypair.generate();
    process.env.WALLET_PRIVATE_KEY = bs58.encode(kp.secretKey);
    console.log(`[test] Generated test wallet: ${kp.publicKey.toBase58()}`);
  }

  // Ensure we don't accidentally start Telegram notifications during tests
  delete process.env.TELEGRAM_BOT_TOKEN;

  // Isolate any sqlite files under a temp directory
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sharpclaw-smoke-'));
  process.chdir(tmpDir);
});

afterAll(() => {
  process.chdir(originalCwd);
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Config loads', async () => {
  const { config } = await import('../src/config.js');
  expect(config.solana.rpcUrl).toBeTruthy();
});

test('Logger works', async () => {
  const { logger } = await import('../src/logger.js');
  expect(typeof logger.info).toBe('function');
});

test('Database initializes', async () => {
  const { getDb, closeDb } = await import('../src/db/database.js');
  const db = getDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  const names = tables.map((t) => t.name);
  closeDb();
  expect(names).toContain('trades');
  expect(names).toContain('positions');
});

test('Solana RPC reachable', async () => {
  if (!networkEnabled) return;
  const { checkConnection } = await import('../src/core/connection.js');
  const connected = await checkConnection();
  expect(connected).toBe(true);
});

test('Wallet loads + balance query works', async () => {
  const { getKeypair, getSolBalance } = await import('../src/core/wallet.js');
  const kp = getKeypair();
  expect(kp.publicKey.toBase58()).toBeTruthy();

  if (!networkEnabled) return;
  const balance = await getSolBalance();
  expect(Number.isFinite(balance)).toBe(true);
});

test('DB models load', async () => {
  const { getOpenPositions, getRecentTrades, getTodayPnl } = await import('../src/db/models.js');
  const positions = getOpenPositions();
  const trades = getRecentTrades(5);
  const pnl = getTodayPnl();
  expect(Array.isArray(positions)).toBe(true);
  expect(Array.isArray(trades)).toBe(true);
  expect(typeof pnl.realized_pnl_sol).toBe('number');
});

test('RugCheck API reachable', async () => {
  if (!networkEnabled) return;
  const resp = await fetch('https://api.rugcheck.xyz/v1/tokens/So11111111111111111111111111111111111111112/report/summary');
  expect(resp.ok).toBe(true);
});

test('Jupiter API reachable', async () => {
  if (!networkEnabled) return;
  const jupApi = process.env.JUPITER_API_URL || 'https://lite-api.jup.ag/swap/v1';
  const resp = await fetch(`${jupApi}/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&slippageBps=50`);
  expect(resp.ok).toBe(true);
});

test('DexScreener API reachable', async () => {
  if (!networkEnabled) return;
  const resp = await fetch('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112');
  expect(resp.ok).toBe(true);
});

test('Circuit breaker loads', async () => {
  if (!networkEnabled) return;
  const { checkCircuitBreaker } = await import('../src/risk/circuit-breaker.js');
  const cb = await checkCircuitBreaker();
  expect(typeof cb.canTrade).toBe('boolean');
});

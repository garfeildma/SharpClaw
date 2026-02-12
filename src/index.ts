import { config } from './config.js';
import { logger } from './logger.js';
import { checkConnection } from './core/connection.js';
import { getKeypair, getSolBalance } from './core/wallet.js';
import { getDb } from './db/database.js';
import { RaydiumMonitor } from './detection/raydium-monitor.js';
import { PumpfunMonitor } from './detection/pumpfun-monitor.js';
import { handleNewToken, evaluateWatchlist } from './strategy/manager.js';
import { scanTrendingTokens } from './detection/trending-scanner.js';
import { startPositionMonitor } from './risk/stop-loss.js';
import { sendAlert } from './notifications.js';

async function main() {
  logger.info('=== Claw Trading Bot Starting ===');

  // 1. Validate config
  if (!config.solana.walletPrivateKey) {
    logger.error('WALLET_PRIVATE_KEY not set. Create a .env file from .env.example');
    process.exit(1);
  }

  // 2. Initialize database
  getDb();
  logger.info('Database initialized');

  // 3. Check Solana connection
  const connected = await checkConnection();
  if (!connected) {
    logger.error('Failed to connect to Solana RPC');
    process.exit(1);
  }

  // 4. Load wallet
  const keypair = getKeypair();
  const balance = await getSolBalance();
  logger.info(`Wallet: ${keypair.publicKey.toBase58()}`);
  logger.info(`Balance: ${balance.toFixed(4)} SOL`);

  if (balance < 0.01) {
    logger.warn('Very low SOL balance. Fund your wallet before trading.');
  }

  // 5. Send startup notification
  await sendAlert(
    `Bot started!\nWallet: \`${keypair.publicKey.toBase58().slice(0, 8)}...\`\nBalance: ${balance.toFixed(4)} SOL`,
  );

  // 6. Start position monitor (stop-loss / take-profit)
  const posMonitor = startPositionMonitor();

  // 7. Start new token detectors
  const raydiumMonitor = new RaydiumMonitor();
  const pumpfunMonitor = new PumpfunMonitor();

  raydiumMonitor.on('newPool', async (event) => {
    try {
      logger.info(`New Raydium pool: ${event.baseMint}`);
      await handleNewToken(event.baseMint, event.baseMint.slice(0, 8), event.timestamp);
    } catch (err) {
      logger.error(`Error handling new Raydium pool: ${err}`);
    }
  });

  pumpfunMonitor.on('newToken', async (event) => {
    try {
      logger.info(`New Pump.fun token: ${event.symbol} (${event.mint})`);
      await handleNewToken(event.mint, event.symbol, event.timestamp);
    } catch (err) {
      logger.error(`Error handling new Pump.fun token: ${err}`);
    }
  });

  await raydiumMonitor.start();
  await pumpfunMonitor.start();

  // 8. Start trending scanner (every 5 minutes) and watchlist evaluator (every 2 minutes)
  const trendingScanInterval = setInterval(async () => {
    try {
      await scanTrendingTokens();
    } catch (err) {
      logger.error(`Trending scan error: ${err}`);
    }
  }, 5 * 60 * 1000);

  const watchlistEvalInterval = setInterval(async () => {
    try {
      await evaluateWatchlist();
    } catch (err) {
      logger.error(`Watchlist eval error: ${err}`);
    }
  }, 2 * 60 * 1000);

  // Run initial trending scan after 30s startup delay
  setTimeout(async () => {
    try {
      await scanTrendingTokens();
    } catch (err) {
      logger.error(`Initial trending scan error: ${err}`);
    }
  }, 30_000);

  logger.info('=== All systems online ===');
  logger.info('Monitoring for new tokens + trending scanner active...');

  // Graceful shutdown
  const shutdown = async () => {
    logger.info('Shutting down...');
    clearInterval(posMonitor);
    clearInterval(trendingScanInterval);
    clearInterval(watchlistEvalInterval);
    await raydiumMonitor.stop();
    await pumpfunMonitor.stop();
    logger.info('Goodbye!');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error(`Fatal error: ${err}`);
  process.exit(1);
});

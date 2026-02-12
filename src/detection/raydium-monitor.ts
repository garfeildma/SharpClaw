import { PublicKey } from '@solana/web3.js';
import { getConnection } from '../core/connection.js';
import { logger } from '../logger.js';
import { EventEmitter } from 'events';

const RAYDIUM_AMM_PROGRAM = new PublicKey('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8');

export interface NewPoolEvent {
  poolId: string;
  baseMint: string;
  quoteMint: string;
  lpMint: string;
  baseDecimals: number;
  quoteDecimals: number;
  timestamp: number;
}

export class RaydiumMonitor extends EventEmitter {
  private subscriptionId: number | null = null;
  private running = false;

  async start() {
    if (this.running) return;
    this.running = true;
    logger.info('Starting Raydium pool monitor...');

    const conn = getConnection();

    this.subscriptionId = conn.onLogs(
      RAYDIUM_AMM_PROGRAM,
      (logInfo) => {
        if (logInfo.err) return;

        const logs = logInfo.logs.join('\n');
        if (logs.includes('initialize2') || logs.includes('InitializeInstruction2')) {
          this.parseNewPool(logInfo.signature).catch((err) =>
            logger.error(`Failed to parse new pool: ${err}`),
          );
        }
      },
      'confirmed',
    );

    logger.info('Raydium monitor subscribed to AMM program logs');
  }

  private async parseNewPool(signature: string) {
    const conn = getConnection();

    // Brief delay to ensure tx is indexed
    await new Promise((r) => setTimeout(r, 2000));

    const tx = await conn.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
    });

    if (!tx || !tx.meta) return;

    const accounts = tx.transaction.message.accountKeys;
    if (accounts.length < 10) return;

    // Raydium AMM initialize2 account layout:
    // [0] token program, [1] system program, ... [4] amm, [8] baseMint, [9] quoteMint
    // The exact indices depend on the instruction, try to extract mint addresses
    const postTokenBalances = tx.meta.postTokenBalances || [];
    const mints = new Set<string>();
    for (const bal of postTokenBalances) {
      if (bal.mint) mints.add(bal.mint);
    }

    // Filter out known mints (SOL wrapper, USDC, etc.)
    const SOL_MINT = 'So11111111111111111111111111111111111111112';
    const unknownMints = [...mints].filter(
      (m) => m !== SOL_MINT && m !== 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    );

    if (unknownMints.length === 0) return;

    const event: NewPoolEvent = {
      poolId: signature,
      baseMint: unknownMints[0] || '',
      quoteMint: SOL_MINT,
      lpMint: '',
      baseDecimals: 9,
      quoteDecimals: 9,
      timestamp: Date.now(),
    };

    logger.info(`New Raydium pool detected: base=${event.baseMint}`);
    this.emit('newPool', event);
  }

  async stop() {
    if (this.subscriptionId !== null) {
      const conn = getConnection();
      await conn.removeOnLogsListener(this.subscriptionId);
      this.subscriptionId = null;
    }
    this.running = false;
    logger.info('Raydium monitor stopped');
  }

  isRunning(): boolean {
    return this.running;
  }
}

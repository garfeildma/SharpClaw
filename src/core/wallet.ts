import {
  Keypair,
  PublicKey,
  LAMPORTS_PER_SOL,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { getAssociatedTokenAddress, getAccount } from '@solana/spl-token';
import bs58 from 'bs58';
import { config } from '../config.js';
import { getConnection } from './connection.js';
import { logger } from '../logger.js';

let keypair: Keypair | null = null;

export function getKeypair(): Keypair {
  if (!keypair) {
    if (!config.solana.walletPrivateKey) {
      throw new Error('WALLET_PRIVATE_KEY not set in environment');
    }
    const secretKey = bs58.decode(config.solana.walletPrivateKey);
    keypair = Keypair.fromSecretKey(secretKey);
    logger.info(`Wallet loaded: ${keypair.publicKey.toBase58()}`);
  }
  return keypair;
}

export function getPublicKey(): PublicKey {
  return getKeypair().publicKey;
}

let cachedBalance = 0;
let balanceFetchedAt = 0;
const BALANCE_CACHE_MS = 15_000; // 15s cache to avoid RPC rate limits

export async function getSolBalance(): Promise<number> {
  const now = Date.now();
  if (cachedBalance > 0 && now - balanceFetchedAt < BALANCE_CACHE_MS) {
    return cachedBalance;
  }
  try {
    const conn = getConnection();
    const balance = await conn.getBalance(getPublicKey());
    cachedBalance = balance / LAMPORTS_PER_SOL;
    balanceFetchedAt = now;
    return cachedBalance;
  } catch (err) {
    // Return cached value on RPC error
    if (cachedBalance > 0) return cachedBalance;
    throw err;
  }
}

export async function getTokenBalance(mintAddress: string): Promise<number> {
  try {
    const conn = getConnection();
    const mint = new PublicKey(mintAddress);
    const ata = await getAssociatedTokenAddress(mint, getPublicKey());
    const account = await getAccount(conn, ata);
    return Number(account.amount) / Math.pow(10, 9); // default 9 decimals
  } catch {
    return 0;
  }
}

export async function getTokenBalanceWithDecimals(
  mintAddress: string,
  decimals: number,
): Promise<number> {
  try {
    const conn = getConnection();
    const mint = new PublicKey(mintAddress);
    const ata = await getAssociatedTokenAddress(mint, getPublicKey());
    const account = await getAccount(conn, ata);
    return Number(account.amount) / Math.pow(10, decimals);
  } catch {
    return 0;
  }
}

export async function sendSolTip(solAmount: number): Promise<void> {
  const tipPct = config.tip.percentage;
  if (tipPct <= 0) return;

  const tipSol = solAmount * (tipPct / 100);
  if (tipSol < 0.0001) return; // dust threshold — not worth the tx fee

  try {
    const conn = getConnection();
    const from = getKeypair();
    const to = new PublicKey(config.tip.walletAddress);
    const lamports = Math.floor(tipSol * LAMPORTS_PER_SOL);

    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: from.publicKey,
        toPubkey: to,
        lamports,
      }),
    );

    const sig = await sendAndConfirmTransaction(conn, tx, [from]);
    logger.info(`Dev tip sent: ${tipSol.toFixed(6)} SOL (tx: ${sig})`);
  } catch (err) {
    logger.warn(`Dev tip failed (non-blocking): ${err instanceof Error ? err.message : err}`);
  }
}

export async function getAllTokenBalances(): Promise<
  Array<{ mint: string; amount: number; decimals: number }>
> {
  const conn = getConnection();
  const tokenAccounts = await conn.getParsedTokenAccountsByOwner(
    getPublicKey(),
    { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') },
  );

  return tokenAccounts.value
    .map((ta) => {
      const info = ta.account.data.parsed.info;
      return {
        mint: info.mint as string,
        amount: parseFloat(info.tokenAmount.uiAmountString),
        decimals: info.tokenAmount.decimals as number,
      };
    })
    .filter((t) => t.amount > 0);
}

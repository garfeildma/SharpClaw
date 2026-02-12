import {
  VersionedTransaction,
  TransactionMessage,
  AddressLookupTableAccount,
  PublicKey,
} from '@solana/web3.js';
import { config } from '../config.js';
import { getConnection } from './connection.js';
import { getKeypair, sendSolTip } from './wallet.js';
import { logger } from '../logger.js';

const JUPITER_API = process.env.JUPITER_API_URL || 'https://lite-api.jup.ag/swap/v1';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

// --- Token decimals cache ---
const decimalsCache = new Map<string, number>();

export async function getTokenDecimals(mint: string): Promise<number> {
  if (decimalsCache.has(mint)) return decimalsCache.get(mint)!;

  // Pump.fun tokens always have 6 decimals
  if (mint.endsWith('pump')) {
    decimalsCache.set(mint, 6);
    return 6;
  }

  try {
    const conn = getConnection();
    const info = await conn.getParsedAccountInfo(new PublicKey(mint));
    if (info.value?.data && 'parsed' in info.value.data) {
      const decimals: number = info.value.data.parsed.info.decimals;
      decimalsCache.set(mint, decimals);
      return decimals;
    }
  } catch (err) {
    logger.warn(`Failed to fetch decimals for ${mint}: ${err}`);
  }

  // Default to 9
  decimalsCache.set(mint, 9);
  return 9;
}

export interface SwapResult {
  success: boolean;
  txSignature?: string;
  inputAmount: number;
  outputAmount: number; // whole tokens (human-readable), not raw
  decimals?: number;
  error?: string;
}

export interface QuoteResponse {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
}

async function getQuote(
  inputMint: string,
  outputMint: string,
  amount: number,
  slippageBps: number = config.trading.maxSlippageBps,
): Promise<QuoteResponse> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amount.toString(),
    slippageBps: slippageBps.toString(),
    onlyDirectRoutes: 'false',
    asLegacyTransaction: 'false',
  });

  const resp = await fetch(`${JUPITER_API}/quote?${params}`);
  if (!resp.ok) {
    throw new Error(`Jupiter quote failed: ${resp.status} ${await resp.text()}`);
  }
  return resp.json() as Promise<QuoteResponse>;
}

async function executeSwap(quote: QuoteResponse): Promise<string> {
  const kp = getKeypair();

  const swapResp = await fetch(`${JUPITER_API}/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: kp.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: 'auto',
    }),
  });

  if (!swapResp.ok) {
    throw new Error(`Jupiter swap failed: ${swapResp.status} ${await swapResp.text()}`);
  }

  const { swapTransaction } = (await swapResp.json()) as { swapTransaction: string };
  const txBuf = Buffer.from(swapTransaction, 'base64');
  const tx = VersionedTransaction.deserialize(txBuf);

  tx.sign([kp]);

  const conn = getConnection();
  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });

  const confirmation = await conn.confirmTransaction(sig, 'confirmed');
  if (confirmation.value.err) {
    throw new Error(`Transaction failed: ${JSON.stringify(confirmation.value.err)}`);
  }

  return sig;
}

export async function buyToken(
  tokenMint: string,
  solAmount: number,
): Promise<SwapResult> {
  try {
    const lamports = Math.floor(solAmount * 1e9);
    const decimals = await getTokenDecimals(tokenMint);
    logger.info(`Buying token ${tokenMint} with ${solAmount} SOL (decimals: ${decimals})`);

    const quote = await getQuote(SOL_MINT, tokenMint, lamports);
    const priceImpact = parseFloat(quote.priceImpactPct);
    if (priceImpact > 10) {
      return {
        success: false,
        inputAmount: solAmount,
        outputAmount: 0,
        decimals,
        error: `Price impact too high: ${priceImpact}%`,
      };
    }

    const sig = await executeSwap(quote);
    const rawOutput = parseInt(quote.outAmount, 10);
    const outputAmount = rawOutput / Math.pow(10, decimals); // Convert raw → whole tokens

    logger.info(`Buy executed: ${sig}, got ${outputAmount} tokens (raw: ${rawOutput})`);

    // Non-blocking dev tip
    sendSolTip(solAmount).catch(() => {});

    return {
      success: true,
      txSignature: sig,
      inputAmount: solAmount,
      outputAmount,
      decimals,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Buy failed: ${errMsg}`);
    return {
      success: false,
      inputAmount: solAmount,
      outputAmount: 0,
      error: errMsg,
    };
  }
}

export async function sellToken(
  tokenMint: string,
  tokenAmount: number, // whole tokens (human-readable)
  decimals?: number,
): Promise<SwapResult> {
  try {
    const dec = decimals ?? await getTokenDecimals(tokenMint);
    const rawAmount = Math.floor(tokenAmount * Math.pow(10, dec));
    logger.info(`Selling ${tokenAmount} tokens (raw: ${rawAmount}) of ${tokenMint}`);

    const quote = await getQuote(tokenMint, SOL_MINT, rawAmount);
    const priceImpact = parseFloat(quote.priceImpactPct);
    if (priceImpact > 15) {
      return {
        success: false,
        inputAmount: tokenAmount,
        outputAmount: 0,
        error: `Price impact too high: ${priceImpact}%`,
      };
    }

    const sig = await executeSwap(quote);
    const outputLamports = parseInt(quote.outAmount, 10);
    const outputSol = outputLamports / 1e9;

    logger.info(`Sell executed: ${sig}, received ${outputSol} SOL`);

    // Non-blocking dev tip
    sendSolTip(outputSol).catch(() => {});

    return {
      success: true,
      txSignature: sig,
      inputAmount: tokenAmount,
      outputAmount: outputSol,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error(`Sell failed: ${errMsg}`);
    return {
      success: false,
      inputAmount: tokenAmount,
      outputAmount: 0,
      error: errMsg,
    };
  }
}

export async function getTokenPrice(tokenMint: string): Promise<number | null> {
  try {
    const decimals = await getTokenDecimals(tokenMint);
    const oneWholeToken = Math.pow(10, decimals); // raw amount for 1 whole token
    const quote = await getQuote(tokenMint, SOL_MINT, oneWholeToken);
    return parseInt(quote.outAmount, 10) / 1e9; // SOL per whole token
  } catch {
    return null;
  }
}

import { PublicKey } from '@solana/web3.js';
import { getConnection } from '../core/connection.js';
import { checkRugPull } from '../analysis/rugcheck.js';
import { getCachedToken, cacheToken } from '../db/models.js';
import { logger } from '../logger.js';

export interface TokenFilterResult {
  passed: boolean;
  mint: string;
  symbol?: string;
  name?: string;
  decimals?: number;
  reasons: string[];
  rugScore?: number;
}

export interface FilterCriteria {
  minLiquiditySol?: number;
  maxTopHolderPct?: number;
  requireMintDisabled?: boolean;
  requireFreezeDisabled?: boolean;
  maxRugScore?: number;
  requireSellSimulation?: boolean;
}

const DEFAULT_CRITERIA: FilterCriteria = {
  minLiquiditySol: 5,
  maxTopHolderPct: 30,
  requireMintDisabled: true,
  requireFreezeDisabled: true,
  maxRugScore: 50,
  requireSellSimulation: true,
};

export async function filterToken(
  mint: string,
  criteria: FilterCriteria = DEFAULT_CRITERIA,
): Promise<TokenFilterResult> {
  const reasons: string[] = [];
  const result: TokenFilterResult = {
    passed: true,
    mint,
    reasons,
  };

  // Check cache first
  const cached = getCachedToken(mint);
  if (cached) {
    const cacheAge = Date.now() - new Date(cached.checked_at).getTime();
    if (cacheAge < 30 * 60 * 1000) {
      // 30 min cache
      result.symbol = cached.symbol;
      result.name = cached.name;
      result.decimals = cached.decimals;
      result.rugScore = cached.rug_score;
      result.passed = cached.is_safe === 1;
      if (!result.passed) reasons.push('Previously flagged as unsafe');
      return result;
    }
  }

  try {
    // 1. Check mint account info
    const conn = getConnection();
    const mintPubkey = new PublicKey(mint);
    const mintInfo = await conn.getParsedAccountInfo(mintPubkey);

    if (!mintInfo.value) {
      reasons.push('Mint account not found');
      result.passed = false;
      return result;
    }

    const data = (mintInfo.value.data as any)?.parsed?.info;
    if (data) {
      result.decimals = data.decimals;

      // Check mint authority (should be null = disabled)
      if (criteria.requireMintDisabled && data.mintAuthority) {
        reasons.push('Mint authority still active (can mint more tokens)');
        result.passed = false;
      }

      // Check freeze authority
      if (criteria.requireFreezeDisabled && data.freezeAuthority) {
        reasons.push('Freeze authority active (can freeze accounts)');
        result.passed = false;
      }
    }

    // 2. Check rug pull risk
    const rugResult = await checkRugPull(mint);
    result.rugScore = rugResult.score;
    if (!rugResult.isGood) {
      reasons.push(`RugCheck failed: ${rugResult.risks.join(', ') || 'Unknown risk'}`);
      result.passed = false;
    } else if (rugResult.score > (criteria.maxRugScore || 50)) {
      reasons.push(`High rug score: ${rugResult.score} (${rugResult.risks.join(', ')})`);
      result.passed = false;
    }

    // 3. Check liquidity (DexScreener-based)
    if (criteria.minLiquiditySol && criteria.minLiquiditySol > 0) {
      const solPriceUsd = await getSolPriceUsd();
      const minLiquidityUsd = solPriceUsd ? criteria.minLiquiditySol * solPriceUsd : null;
      const liquidityUsd = await getTokenLiquidityUsd(mint);

      if (liquidityUsd == null) {
        reasons.push('Liquidity unavailable (DexScreener)');
        result.passed = false;
      } else if (minLiquidityUsd != null && liquidityUsd < minLiquidityUsd) {
        reasons.push(
          `Liquidity too low: ~$${liquidityUsd.toFixed(0)} (min ~${criteria.minLiquiditySol} SOL ≈ $${minLiquidityUsd.toFixed(0)})`,
        );
        result.passed = false;
      }
    }

    // 3. Check top holders concentration
    const topHolderPct = await checkTopHolders(mint);
    if (topHolderPct > (criteria.maxTopHolderPct || 30)) {
      reasons.push(`Top holder owns ${topHolderPct.toFixed(1)}% of supply`);
      result.passed = false;
    }

    // 4. Honeypot / sell simulation: verify we can get a sell quote
    if (criteria.requireSellSimulation) {
      const ok = await simulateSell(mint, result.decimals);
      if (!ok) {
        reasons.push('Sell simulation failed (no Jupiter sell route / quote)');
        result.passed = false;
      }
    }

    // Cache result
    cacheToken(mint, {
      symbol: result.symbol,
      name: result.name,
      decimals: result.decimals,
      is_safe: result.passed,
      rug_score: result.rugScore,
    });

    if (result.passed) {
      logger.info(`Token ${mint} passed safety filter`);
    } else {
      logger.warn(`Token ${mint} failed filter: ${reasons.join('; ')}`);
    }
  } catch (err) {
    reasons.push(`Filter error: ${err instanceof Error ? err.message : String(err)}`);
    result.passed = false;
  }

  return result;
}

async function checkTopHolders(mint: string): Promise<number> {
  try {
    const conn = getConnection();
    const mintPubkey = new PublicKey(mint);

    const largest = await conn.getTokenLargestAccounts(mintPubkey);
    if (largest.value.length === 0) return 100;

    const supplyResp = await conn.getTokenSupply(mintPubkey);
    const totalSupply = parseFloat(supplyResp.value.uiAmountString || '0');
    if (totalSupply === 0) return 100;

    const topAmount = parseFloat(largest.value[0].uiAmountString || '0');
    return (topAmount / totalSupply) * 100;
  } catch {
    return 0; // Unable to check, don't block
  }
}

type DexScreenerTokenResp = {
  pairs?: Array<{
    liquidity?: { usd?: number };
    priceUsd?: string;
  }>;
};

let cachedSolPriceUsd: number | null = null;
let solPriceFetchedAt = 0;
const SOL_PRICE_CACHE_MS = 60_000;

async function getSolPriceUsd(): Promise<number | null> {
  const now = Date.now();
  if (cachedSolPriceUsd != null && now - solPriceFetchedAt < SOL_PRICE_CACHE_MS) {
    return cachedSolPriceUsd;
  }

  try {
    const resp = await fetch('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112');
    if (!resp.ok) return null;
    const data = (await resp.json()) as DexScreenerTokenResp;
    const price = parseFloat(data.pairs?.[0]?.priceUsd || '0');
    if (!Number.isFinite(price) || price <= 0) return null;
    cachedSolPriceUsd = price;
    solPriceFetchedAt = now;
    return price;
  } catch {
    return null;
  }
}

async function getTokenLiquidityUsd(mint: string): Promise<number | null> {
  try {
    const resp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!resp.ok) return null;
    const data = (await resp.json()) as DexScreenerTokenResp;
    const liq = data.pairs?.[0]?.liquidity?.usd;
    if (liq == null || !Number.isFinite(liq)) return null;
    return liq;
  } catch {
    return null;
  }
}

export async function simulateSell(mint: string, decimals?: number): Promise<boolean> {
  // Honeypot check: try to get a sell quote
  try {
    const dec = decimals ?? 6;
    // Quote a tiny amount (~0.01 tokens) to verify sellability without moving the market.
    const rawAmount = Math.max(1, Math.floor(0.01 * Math.pow(10, dec)));
    const params = new URLSearchParams({
      inputMint: mint,
      outputMint: 'So11111111111111111111111111111111111111112',
      amount: String(rawAmount),
      slippageBps: '1000',
    });
    const jupApi = process.env.JUPITER_API_URL || 'https://lite-api.jup.ag/swap/v1';
    const resp = await fetch(`${jupApi}/quote?${params}`);
    if (!resp.ok) return false;
    const quote = (await resp.json()) as { outAmount?: string };
    return !!quote.outAmount && parseInt(quote.outAmount, 10) > 0;
  } catch {
    return false;
  }
}

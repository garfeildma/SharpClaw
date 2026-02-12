import { logger } from '../logger.js';
import { addToWatchlist, clearWatchlistBySource, getPosition } from '../db/models.js';

export interface TrendingToken {
  mint: string;
  symbol: string;
  priceUsd: number;
  priceChange1h: number;
  priceChange24h: number;
  volume24h: number;
  liquidity: number;
  buys1h: number;
  sells1h: number;
}

export async function fetchTrendingSolanaTokens(): Promise<TrendingToken[]> {
  const tokens: TrendingToken[] = [];

  try {
    // DexScreener boosted tokens on Solana
    const resp = await fetch('https://api.dexscreener.com/token-boosts/top/v1');
    if (!resp.ok) {
      logger.warn(`DexScreener boosted API returned ${resp.status}`);
      return tokens;
    }

    const data = (await resp.json()) as any[];
    for (const item of data) {
      if (item.chainId !== 'solana' || !item.tokenAddress) continue;
      // Fetch pair data for each
      try {
        const pairResp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${item.tokenAddress}`);
        if (!pairResp.ok) continue;
        const pairData = (await pairResp.json()) as any;
        const pair = pairData.pairs?.[0];
        if (!pair) continue;

        tokens.push({
          mint: item.tokenAddress,
          symbol: pair.baseToken?.symbol || '???',
          priceUsd: parseFloat(pair.priceUsd || '0'),
          priceChange1h: pair.priceChange?.h1 || 0,
          priceChange24h: pair.priceChange?.h24 || 0,
          volume24h: pair.volume?.h24 || 0,
          liquidity: pair.liquidity?.usd || 0,
          buys1h: pair.txns?.h1?.buys || 0,
          sells1h: pair.txns?.h1?.sells || 0,
        });
      } catch {}

      // Rate limit: max 10 tokens per scan
      if (tokens.length >= 10) break;
    }
  } catch (err) {
    logger.error(`Failed to fetch trending tokens: ${err}`);
  }

  return tokens;
}

export async function fetchGainersOnSolana(): Promise<TrendingToken[]> {
  const tokens: TrendingToken[] = [];

  try {
    const resp = await fetch(
      'https://api.dexscreener.com/latest/dex/search?q=sol%20meme&sort=priceChange',
    );
    if (!resp.ok) return tokens;
    const data = (await resp.json()) as any;

    for (const pair of (data.pairs || []).slice(0, 15)) {
      if (pair.chainId !== 'solana') continue;
      if ((pair.liquidity?.usd || 0) < 5000) continue; // Skip illiquid
      if ((pair.volume?.h24 || 0) < 1000) continue; // Skip no volume

      tokens.push({
        mint: pair.baseToken?.address || '',
        symbol: pair.baseToken?.symbol || '???',
        priceUsd: parseFloat(pair.priceUsd || '0'),
        priceChange1h: pair.priceChange?.h1 || 0,
        priceChange24h: pair.priceChange?.h24 || 0,
        volume24h: pair.volume?.h24 || 0,
        liquidity: pair.liquidity?.usd || 0,
        buys1h: pair.txns?.h1?.buys || 0,
        sells1h: pair.txns?.h1?.sells || 0,
      });

      if (tokens.length >= 10) break;
    }
  } catch (err) {
    logger.error(`Failed to fetch gainers: ${err}`);
  }

  return tokens;
}

function filterCandidates(tokens: TrendingToken[]): TrendingToken[] {
  return tokens.filter((t) => {
    if (!t.mint) return false;
    if (t.liquidity < 5000) return false;
    if (t.volume24h < 1000) return false;
    // Already holding? skip
    if (getPosition(t.mint)) return false;
    // Reasonable price action (not already 1000x)
    if (t.priceChange1h > 500) return false;
    return true;
  });
}

export async function scanTrendingTokens(): Promise<TrendingToken[]> {
  logger.info('Scanning trending Solana tokens...');

  const [boosted, gainers] = await Promise.all([
    fetchTrendingSolanaTokens(),
    fetchGainersOnSolana(),
  ]);

  // Merge and deduplicate
  const seen = new Set<string>();
  const all: TrendingToken[] = [];
  for (const t of [...boosted, ...gainers]) {
    if (!seen.has(t.mint)) {
      seen.add(t.mint);
      all.push(t);
    }
  }

  const candidates = filterCandidates(all);
  logger.info(`Trending scan: ${all.length} found, ${candidates.length} candidates after filter`);

  // Update watchlist
  clearWatchlistBySource('trending');
  for (const t of candidates) {
    addToWatchlist(t.mint, t.symbol, 'trending');
  }

  return candidates;
}

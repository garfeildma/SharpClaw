import { logger } from '../logger.js';
import { config } from '../config.js';

export interface OHLCV {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: number;
}

export interface TechnicalSignals {
  rsi: number | null;
  macdSignal: 'bullish' | 'bearish' | 'neutral';
  macdHistogram: number | null;
  volumeTrend: 'increasing' | 'decreasing' | 'stable';
  priceChange1h: number;
  priceChange24h: number;
  volatility: number;
  buyPressure: number; // 0-100
  overallSignal: 'strong_buy' | 'buy' | 'neutral' | 'sell' | 'strong_sell';
}

export async function analyzeToken(mint: string): Promise<TechnicalSignals> {
  const candles = await fetchOHLCV(mint, '15m', 50);

  if (candles.length < 14) {
    return defaultSignals();
  }

  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const rsi = calculateRSI(closes, 14);
  const { signal: macdSignal, histogram: macdHistogram } = calculateMACD(closes);
  const volumeTrend = analyzeVolumeTrend(volumes);
  const volatility = calculateVolatility(closes);
  const buyPressure = await getBuyPressure(mint);

  const latest = candles[candles.length - 1];
  const h1Ago = candles[Math.max(0, candles.length - 5)]?.close || latest.close; // ~1h at 15m candles
  const h24Ago = candles[0]?.close || latest.close;

  const priceChange1h = ((latest.close - h1Ago) / h1Ago) * 100;
  const priceChange24h = ((latest.close - h24Ago) / h24Ago) * 100;

  // Generate overall signal
  let score = 0;
  if (rsi !== null) {
    if (rsi < 30) score += 2; // oversold = buy
    else if (rsi < 45) score += 1;
    else if (rsi > 70) score -= 2; // overbought = sell
    else if (rsi > 60) score -= 1;
  }
  if (macdSignal === 'bullish') score += 1;
  if (macdSignal === 'bearish') score -= 1;
  if (volumeTrend === 'increasing') score += 1;
  if (priceChange1h > 10) score += 1;
  if (priceChange1h < -10) score -= 1;
  if (buyPressure > 60) score += 1;
  if (buyPressure < 40) score -= 1;

  let overallSignal: TechnicalSignals['overallSignal'] = 'neutral';
  if (score >= 3) overallSignal = 'strong_buy';
  else if (score >= 1) overallSignal = 'buy';
  else if (score <= -3) overallSignal = 'strong_sell';
  else if (score <= -1) overallSignal = 'sell';

  return {
    rsi,
    macdSignal,
    macdHistogram,
    volumeTrend,
    priceChange1h,
    priceChange24h,
    volatility,
    buyPressure,
    overallSignal,
  };
}

async function fetchOHLCV(
  mint: string,
  interval: string = '15m',
  limit: number = 50,
): Promise<OHLCV[]> {
  try {
    // Try Birdeye API first
    if (config.apis.birdeyeApiKey) {
      return fetchBirdeyeOHLCV(mint, interval, limit);
    }
    // Fallback to DexScreener
    return fetchDexScreenerOHLCV(mint);
  } catch (err) {
    logger.error(`Failed to fetch OHLCV for ${mint}: ${err}`);
    return [];
  }
}

async function fetchBirdeyeOHLCV(
  mint: string,
  interval: string,
  limit: number,
): Promise<OHLCV[]> {
  const typeMap: Record<string, string> = {
    '1m': '1m',
    '5m': '5m',
    '15m': '15m',
    '1h': '1H',
    '4h': '4H',
    '1d': '1D',
  };

  const now = Math.floor(Date.now() / 1000);
  const intervalSeconds: Record<string, number> = {
    '1m': 60,
    '5m': 300,
    '15m': 900,
    '1h': 3600,
    '4h': 14400,
    '1d': 86400,
  };
  const from = now - (intervalSeconds[interval] || 900) * limit;

  const resp = await fetch(
    `https://public-api.birdeye.so/defi/ohlcv?address=${mint}&type=${typeMap[interval] || '15m'}&time_from=${from}&time_to=${now}`,
    {
      headers: { 'X-API-KEY': config.apis.birdeyeApiKey },
    },
  );

  if (!resp.ok) return [];
  const data = (await resp.json()) as any;

  return (data.data?.items || []).map((item: any) => ({
    open: item.o,
    high: item.h,
    low: item.l,
    close: item.c,
    volume: item.v,
    timestamp: item.unixTime * 1000,
  }));
}

async function fetchDexScreenerOHLCV(mint: string): Promise<OHLCV[]> {
  // DexScreener doesn't provide raw OHLCV, so we use pair data as approximation
  try {
    const resp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!resp.ok) return [];
    const data = (await resp.json()) as any;
    const pair = data.pairs?.[0];
    if (!pair) return [];

    // Create synthetic candle from available data
    const price = parseFloat(pair.priceNative || '0');
    if (price === 0) return [];

    return [
      {
        open: price,
        high: price * 1.01,
        low: price * 0.99,
        close: price,
        volume: pair.volume?.h24 || 0,
        timestamp: Date.now(),
      },
    ];
  } catch {
    return [];
  }
}

function calculateRSI(prices: number[], period: number = 14): number | null {
  if (prices.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = prices[i] - prices[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < prices.length; i++) {
    const change = prices[i] - prices[i - 1];
    if (change > 0) {
      avgGain = (avgGain * (period - 1) + change) / period;
      avgLoss = (avgLoss * (period - 1)) / period;
    } else {
      avgGain = (avgGain * (period - 1)) / period;
      avgLoss = (avgLoss * (period - 1) - change) / period;
    }
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calculateMACD(
  prices: number[],
  fast: number = 12,
  slow: number = 26,
  signal: number = 9,
): { signal: 'bullish' | 'bearish' | 'neutral'; histogram: number | null } {
  if (prices.length < slow + signal) {
    return { signal: 'neutral', histogram: null };
  }

  const emaFast = calculateEMA(prices, fast);
  const emaSlow = calculateEMA(prices, slow);

  if (emaFast.length === 0 || emaSlow.length === 0) {
    return { signal: 'neutral', histogram: null };
  }

  const macdLine = emaFast[emaFast.length - 1] - emaSlow[emaSlow.length - 1];
  const prevMacd = emaFast[emaFast.length - 2] - emaSlow[emaSlow.length - 2];

  const histogram = macdLine - prevMacd;

  if (macdLine > 0 && histogram > 0) return { signal: 'bullish', histogram };
  if (macdLine < 0 && histogram < 0) return { signal: 'bearish', histogram };
  return { signal: 'neutral', histogram };
}

function calculateEMA(prices: number[], period: number): number[] {
  if (prices.length < period) return [];
  const k = 2 / (period + 1);
  const ema: number[] = [];

  // SMA for first value
  let sum = 0;
  for (let i = 0; i < period; i++) sum += prices[i];
  ema.push(sum / period);

  for (let i = period; i < prices.length; i++) {
    ema.push(prices[i] * k + ema[ema.length - 1] * (1 - k));
  }

  return ema;
}

function analyzeVolumeTrend(volumes: number[]): 'increasing' | 'decreasing' | 'stable' {
  if (volumes.length < 5) return 'stable';
  const recent = volumes.slice(-5);
  const older = volumes.slice(-10, -5);

  if (older.length === 0) return 'stable';

  const recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const olderAvg = older.reduce((a, b) => a + b, 0) / older.length;

  if (olderAvg === 0) return recentAvg > 0 ? 'increasing' : 'stable';
  const ratio = recentAvg / olderAvg;

  if (ratio > 1.5) return 'increasing';
  if (ratio < 0.5) return 'decreasing';
  return 'stable';
}

function calculateVolatility(prices: number[]): number {
  if (prices.length < 2) return 0;
  const returns = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i - 1] > 0) {
      returns.push((prices[i] - prices[i - 1]) / prices[i - 1]);
    }
  }
  if (returns.length === 0) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance) * 100;
}

async function getBuyPressure(mint: string): Promise<number> {
  try {
    const resp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!resp.ok) return 50;
    const data = (await resp.json()) as any;
    const pair = data.pairs?.[0];
    if (!pair?.txns?.h1) return 50;

    const buys = pair.txns.h1.buys || 0;
    const sells = pair.txns.h1.sells || 0;
    const total = buys + sells;
    if (total === 0) return 50;
    return (buys / total) * 100;
  } catch {
    return 50;
  }
}

function defaultSignals(): TechnicalSignals {
  return {
    rsi: null,
    macdSignal: 'neutral',
    macdHistogram: null,
    volumeTrend: 'stable',
    priceChange1h: 0,
    priceChange24h: 0,
    volatility: 0,
    buyPressure: 50,
    overallSignal: 'neutral',
  };
}

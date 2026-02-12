import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { logger } from '../logger.js';

export interface SentimentResult {
  score: number; // -100 (very bearish) to +100 (very bullish)
  label: 'bullish' | 'bearish' | 'neutral';
  confidence: number; // 0-1
  summary: string;
  tweetCount: number;
}

let anthropic: Anthropic | null = null;

function getAI(): Anthropic {
  if (!anthropic) {
    anthropic = new Anthropic({ apiKey: config.ai.anthropicApiKey });
  }
  return anthropic;
}

export async function analyzeSentiment(
  tokenSymbol: string,
  tokenMint: string,
): Promise<SentimentResult> {
  // 1. Try xAI Grok x_search (single call: search + classify)
  if (config.apis.xaiApiKey) {
    try {
      return await fetchGrokSentiment(tokenSymbol, tokenMint);
    } catch (err) {
      logger.warn(`Grok sentiment failed, falling back: ${err}`);
    }
  }

  // 2. Fall back to Twitter API + Claude, or DexScreener + Claude
  try {
    const tweets = await fetchTweets(tokenSymbol, tokenMint);

    if (tweets.length === 0) {
      return {
        score: 0,
        label: 'neutral',
        confidence: 0.1,
        summary: 'No social data found',
        tweetCount: 0,
      };
    }

    const ai = getAI();
    const response = await ai.messages.create({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 500,
      messages: [
        {
          role: 'user',
          content: `Analyze the sentiment of these social media posts about the cryptocurrency token "${tokenSymbol}" (${tokenMint}).

Posts:
${tweets.map((t, i) => `${i + 1}. ${t}`).join('\n')}

Respond in JSON format only:
{
  "score": <number from -100 to 100>,
  "label": "<bullish|bearish|neutral>",
  "confidence": <number from 0 to 1>,
  "summary": "<brief summary of overall sentiment>"
}`,
        },
      ],
    });

    const text = response.content[0].type === 'text' ? response.content[0].text : '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Failed to parse AI sentiment response');
    }

    const parsed = JSON.parse(jsonMatch[0]);
    return {
      score: parsed.score || 0,
      label: parsed.label || 'neutral',
      confidence: parsed.confidence || 0.5,
      summary: parsed.summary || '',
      tweetCount: tweets.length,
    };
  } catch (err) {
    logger.error(`Sentiment analysis error: ${err}`);
    return {
      score: 0,
      label: 'neutral',
      confidence: 0,
      summary: 'Analysis failed',
      tweetCount: 0,
    };
  }
}

async function fetchGrokSentiment(symbol: string, mint: string): Promise<SentimentResult> {
  const fromDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const resp = await fetch('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apis.xaiApiKey}`,
    },
    body: JSON.stringify({
      model: 'grok-4-1-fast',
      tools: [{ type: 'x_search', from_date: fromDate }],
      instructions: `Search X for recent posts about the cryptocurrency token "$${symbol}" (contract: ${mint}) from the last 24 hours.

Analyze the sentiment of the posts you find. Respond in JSON only:
{
  "score": <-100 to 100, overall sentiment>,
  "label": "<bullish|bearish|neutral>",
  "confidence": <0.0 to 1.0>,
  "summary": "<brief summary>",
  "tweetCount": <number of posts found>
}

If no posts are found, return score 0, label "neutral", confidence 0.1, tweetCount 0.`,
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`xAI API ${resp.status}: ${body.slice(0, 200)}`);
  }

  const data = (await resp.json()) as any;

  // Extract text from xAI Responses API output
  const textItems = (data.output || []).filter(
    (item: any) => item.type === 'message' && item.role === 'assistant',
  );
  const text = textItems
    .map((item: any) =>
      (item.content || [])
        .filter((c: any) => c.type === 'output_text')
        .map((c: any) => c.text)
        .join(''),
    )
    .join('');

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error('Failed to parse Grok sentiment response');
  }

  const parsed = JSON.parse(jsonMatch[0]);
  logger.info(`Grok sentiment for ${symbol}: score=${parsed.score} label=${parsed.label} tweets=${parsed.tweetCount}`);

  return {
    score: parsed.score ?? 0,
    label: parsed.label || 'neutral',
    confidence: parsed.confidence ?? 0.5,
    summary: parsed.summary || '',
    tweetCount: parsed.tweetCount ?? 0,
  };
}

async function fetchTweets(symbol: string, mint: string): Promise<string[]> {
  if (!config.apis.twitterBearerToken) {
    return fetchDexScreenerSocial(mint);
  }

  try {
    const query = encodeURIComponent(`${symbol} OR ${mint} -is:retweet lang:en`);
    const resp = await fetch(
      `https://api.twitter.com/2/tweets/search/recent?query=${query}&max_results=20&tweet.fields=public_metrics`,
      {
        headers: {
          Authorization: `Bearer ${config.apis.twitterBearerToken}`,
        },
      },
    );

    if (!resp.ok) {
      logger.warn(`Twitter API returned ${resp.status}`);
      return fetchDexScreenerSocial(mint);
    }

    const data = (await resp.json()) as any;
    return (data.data || []).map((t: any) => t.text);
  } catch {
    return fetchDexScreenerSocial(mint);
  }
}

async function fetchDexScreenerSocial(mint: string): Promise<string[]> {
  try {
    const resp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!resp.ok) return [];
    const data = (await resp.json()) as any;
    const pairs = data.pairs || [];
    if (pairs.length === 0) return [];

    const pair = pairs[0];
    const posts: string[] = [];

    if (pair.priceChange?.h1) {
      posts.push(`Price changed ${pair.priceChange.h1}% in the last hour`);
    }
    if (pair.priceChange?.h24) {
      posts.push(`24h price change: ${pair.priceChange.h24}%`);
    }
    if (pair.volume?.h24) {
      posts.push(`24h volume: $${pair.volume.h24}`);
    }
    if (pair.txns?.h1) {
      posts.push(`Last hour: ${pair.txns.h1.buys} buys, ${pair.txns.h1.sells} sells`);
    }

    return posts;
  } catch {
    return [];
  }
}

export async function getTokenHypeScore(mint: string): Promise<number> {
  try {
    const resp = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
    if (!resp.ok) return 0;
    const data = (await resp.json()) as any;
    const pair = data.pairs?.[0];
    if (!pair) return 0;

    let hype = 0;
    // Volume factor
    if (pair.volume?.h24 > 100000) hype += 30;
    else if (pair.volume?.h24 > 10000) hype += 15;

    // Price momentum
    if (pair.priceChange?.h1 > 50) hype += 25;
    else if (pair.priceChange?.h1 > 20) hype += 15;
    else if (pair.priceChange?.h1 > 0) hype += 5;

    // Transaction count
    const buys1h = pair.txns?.h1?.buys || 0;
    if (buys1h > 100) hype += 25;
    else if (buys1h > 30) hype += 15;

    // Liquidity
    if (pair.liquidity?.usd > 50000) hype += 20;
    else if (pair.liquidity?.usd > 10000) hype += 10;

    return Math.min(hype, 100);
  } catch {
    return 0;
  }
}

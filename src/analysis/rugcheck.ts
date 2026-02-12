import { logger } from '../logger.js';

const RUGCHECK_API = 'https://api.rugcheck.xyz/v1';

export interface RugCheckResult {
  score: number; // 0-100, higher = more risky
  risks: string[];
  isGood: boolean;
  details: Record<string, unknown>;
}

export async function checkRugPull(mint: string): Promise<RugCheckResult> {
  try {
    const resp = await fetch(`${RUGCHECK_API}/tokens/${mint}/report/summary`);

    if (!resp.ok) {
      logger.warn(`RugCheck API returned ${resp.status} for ${mint}`);
      return {
        score: 50,
        risks: ['RugCheck API unavailable'],
        isGood: false,
        details: {},
      };
    }

    const data = (await resp.json()) as any;
    const risks: string[] = [];
    let score = 0;

    // Parse risks from response
    if (data.risks && Array.isArray(data.risks)) {
      for (const risk of data.risks) {
        risks.push(risk.name || risk.description || 'Unknown risk');
        score += risk.score || 10;
      }
    }

    // Cap score at 100
    score = Math.min(score, 100);

    const isGood = data.score === 'Good' || data.score === 'Great' || score < 30;

    logger.info(`RugCheck for ${mint}: score=${score}, risks=${risks.length}, good=${isGood}`);

    return {
      score,
      risks,
      isGood,
      details: data,
    };
  } catch (err) {
    logger.error(`RugCheck error for ${mint}: ${err}`);
    return {
      score: 75,
      risks: ['Failed to check'],
      isGood: false,
      details: {},
    };
  }
}

export async function getTokenMetadata(mint: string): Promise<{
  symbol: string;
  name: string;
  decimals: number;
} | null> {
  try {
    const resp = await fetch(`${RUGCHECK_API}/tokens/${mint}/report`);
    if (!resp.ok) return null;
    const data = (await resp.json()) as any;
    return {
      symbol: data.tokenMeta?.symbol || '???',
      name: data.tokenMeta?.name || 'Unknown',
      decimals: data.token?.decimals || 9,
    };
  } catch {
    return null;
  }
}

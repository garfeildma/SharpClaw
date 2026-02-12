import { logger } from './logger.js';

export interface TradeNotificationData {
  type: 'buy' | 'sell' | 'stop_loss' | 'take_profit_partial' | 'take_profit_full' | 'alert';
  symbol: string;
  mint: string;
  solAmount?: number;
  tokenAmount?: number;
  pnlPct?: number;
  pnlSol?: number;
  strategy?: string;
  txSignature?: string;
  message?: string;
  reasoning?: string;
  confidence?: number;
  trailingStopPct?: number;
  tpStage?: number;
  tpTotal?: number;
  signals?: {
    rsi?: number | null;
    macdSignal?: string;
    volumeTrend?: string;
    priceChange1h?: number;
    buyPressure?: number;
    sentimentScore?: number;
    hypeScore?: number;
    rugScore?: number;
  };
}

function formatSignals(data: TradeNotificationData): string {
  if (!data.signals) return '';
  const s = data.signals;
  const lines: string[] = [];
  if (s.rsi != null) lines.push(`  RSI: ${s.rsi.toFixed(1)}`);
  if (s.macdSignal) lines.push(`  MACD: ${s.macdSignal}`);
  if (s.volumeTrend) lines.push(`  Volume: ${s.volumeTrend}`);
  if (s.priceChange1h != null) lines.push(`  1h Change: ${s.priceChange1h > 0 ? '+' : ''}${s.priceChange1h.toFixed(1)}%`);
  if (s.buyPressure != null) lines.push(`  Buy Pressure: ${s.buyPressure.toFixed(0)}%`);
  if (s.sentimentScore != null) lines.push(`  Sentiment: ${s.sentimentScore > 0 ? '+' : ''}${s.sentimentScore}`);
  if (s.hypeScore != null) lines.push(`  Hype: ${s.hypeScore}/100`);
  if (s.rugScore != null) lines.push(`  Rug Score: ${s.rugScore}/100`);
  return lines.join('\n');
}

export async function sendTradeNotification(data: TradeNotificationData) {
  const solscanUrl = data.txSignature
    ? `https://solscan.io/tx/${data.txSignature}`
    : '';

  let text = '';

  switch (data.type) {
    case 'buy': {
      const sigLines = formatSignals(data);
      text = [
        `BUY ${data.symbol}`,
        ``,
        `Amount: ${data.solAmount?.toFixed(4)} SOL`,
        `Tokens: ${data.tokenAmount?.toFixed(2)}`,
        `Strategy: ${data.strategy || 'manual'}`,
        data.confidence ? `Confidence: ${(data.confidence * 100).toFixed(0)}%` : '',
        ``,
        data.reasoning ? `Reason: ${data.reasoning}` : '',
        sigLines ? `\nSignals:\n${sigLines}` : '',
        ``,
        `Mint: \`${data.mint}\``,
        solscanUrl ? `TX: ${solscanUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      break;
    }

    case 'sell': {
      const pnlEmoji = (data.pnlSol ?? 0) >= 0 ? '+' : '';
      text = [
        `SELL ${data.symbol}`,
        ``,
        `Received: ${data.solAmount?.toFixed(4)} SOL`,
        data.pnlPct !== undefined ? `PnL: ${data.pnlPct > 0 ? '+' : ''}${data.pnlPct.toFixed(1)}%` : '',
        data.pnlSol !== undefined ? `PnL: ${pnlEmoji}${data.pnlSol.toFixed(4)} SOL` : '',
        data.reasoning ? `\nReason: ${data.reasoning}` : '',
        solscanUrl ? `\nTX: ${solscanUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      break;
    }

    case 'stop_loss': {
      const stopPctLabel = data.trailingStopPct != null
        ? `trailing stop ${data.trailingStopPct.toFixed(0)}%`
        : 'stop-loss';
      const strategyLabel = data.strategy ? ` [${data.strategy}]` : '';
      text = [
        `STOP LOSS ${data.symbol}${strategyLabel}`,
        ``,
        `Loss: ${data.pnlPct?.toFixed(1)}% (${data.pnlSol?.toFixed(4)} SOL)`,
        `Reason: Price hit ${stopPctLabel} from peak`,
        solscanUrl ? `\nTX: ${solscanUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      break;
    }

    case 'take_profit_partial': {
      const stageLabel = data.tpStage != null && data.tpTotal != null
        ? `stage ${data.tpStage}/${data.tpTotal}`
        : '50%';
      const strategyLabel = data.strategy ? ` [${data.strategy}]` : '';
      text = [
        `TAKE PROFIT (${stageLabel}) ${data.symbol}${strategyLabel}`,
        ``,
        `PnL: +${data.pnlPct?.toFixed(1)}% (+${data.pnlSol?.toFixed(4)} SOL)`,
        `Reason: Hit +${data.pnlPct?.toFixed(0)}% target, selling 25% to lock gains`,
        solscanUrl ? `\nTX: ${solscanUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      break;
    }

    case 'take_profit_full': {
      const strategyLabel = data.strategy ? ` [${data.strategy}]` : '';
      text = [
        `TAKE PROFIT (full) ${data.symbol}${strategyLabel}`,
        ``,
        `PnL: +${data.pnlPct?.toFixed(1)}% (+${data.pnlSol?.toFixed(4)} SOL)`,
        `Reason: Trailing stop hit after graduated take-profit`,
        solscanUrl ? `\nTX: ${solscanUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      break;
    }

    case 'alert':
      text = `ALERT: ${data.message || data.symbol}`;
      break;
  }

  if (!text) return;

  logger.info(`Notification: ${data.type} ${data.symbol} — ${text.split('\n')[0]}`);

  // Optional Telegram push via direct API (no grammy dependency)
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (botToken && chatId) {
    try {
      await fetch(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: 'Markdown',
            disable_web_page_preview: true,
          }),
        },
      );
    } catch (err) {
      logger.error(`Telegram notification failed: ${err}`);
    }
  }
}

export async function sendAlert(message: string) {
  await sendTradeNotification({
    type: 'alert',
    symbol: '',
    mint: '',
    message,
  });
}

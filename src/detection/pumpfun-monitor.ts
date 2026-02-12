import { logger } from '../logger.js';
import { EventEmitter } from 'events';
import WebSocket from 'ws';

const PUMPFUN_WS_URL = 'wss://pumpportal.fun/api/data';

export interface PumpfunTokenEvent {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  creator: string;
  initialBuy: number;
  marketCapSol: number;
  timestamp: number;
}

export class PumpfunMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private running = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  async start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  private connect() {
    logger.info('Connecting to Pump.fun WebSocket...');

    this.ws = new WebSocket(PUMPFUN_WS_URL);

    this.ws.on('open', () => {
      logger.info('Pump.fun WebSocket connected');
      // Subscribe to new token events
      this.ws?.send(
        JSON.stringify({
          method: 'subscribeNewToken',
        }),
      );
    });

    this.ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.mint) {
          const event: PumpfunTokenEvent = {
            mint: msg.mint,
            name: msg.name || 'Unknown',
            symbol: msg.symbol || '???',
            uri: msg.uri || '',
            creator: msg.traderPublicKey || msg.creator || '',
            initialBuy: msg.initialBuy || 0,
            marketCapSol: msg.marketCapSol || msg.vSolInBondingCurve || 0,
            timestamp: Date.now(),
          };
          this.emit('newToken', event);
        }
      } catch (err) {
        logger.debug(`Pump.fun WS parse error: ${err}`);
      }
    });

    this.ws.on('close', () => {
      logger.warn('Pump.fun WebSocket disconnected');
      if (this.running) {
        this.scheduleReconnect();
      }
    });

    this.ws.on('error', (err) => {
      logger.error(`Pump.fun WebSocket error: ${err.message}`);
    });
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (this.running) {
        logger.info('Reconnecting to Pump.fun...');
        this.connect();
      }
    }, 5000);
  }

  async stop() {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    logger.info('Pump.fun monitor stopped');
  }

  isRunning(): boolean {
    return this.running;
  }
}

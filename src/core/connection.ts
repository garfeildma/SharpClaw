import { Connection, Commitment } from '@solana/web3.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

const RPC_ENDPOINTS = [
  config.solana.rpcUrl,
  'https://api.mainnet-beta.solana.com',
];

let currentIndex = 0;
let connection: Connection | null = null;

export function getConnection(commitment: Commitment = 'confirmed'): Connection {
  if (!connection) {
    connection = new Connection(RPC_ENDPOINTS[currentIndex], {
      commitment,
      wsEndpoint: config.solana.wsUrl,
    });
  }
  return connection;
}

export function failoverConnection(): Connection {
  currentIndex = (currentIndex + 1) % RPC_ENDPOINTS.length;
  logger.warn(`RPC failover to: ${RPC_ENDPOINTS[currentIndex]}`);
  connection = new Connection(RPC_ENDPOINTS[currentIndex], {
    commitment: 'confirmed',
    wsEndpoint: config.solana.wsUrl,
  });
  return connection;
}

export async function checkConnection(): Promise<boolean> {
  try {
    const conn = getConnection();
    const slot = await conn.getSlot();
    logger.info(`Connected to Solana RPC, current slot: ${slot}`);
    return true;
  } catch (err) {
    logger.error(`RPC connection failed: ${err}`);
    return false;
  }
}

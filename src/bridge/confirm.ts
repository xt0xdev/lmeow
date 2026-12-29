// Confirmation bars the bridge waits for before it mints or releases USDC.
// Solana must finalize the deposit. LMEOW must bury the burn past the reorg limit.

export const SOLANA_CONFIRMATIONS_NEEDED = 32;
export const LMEOW_CONFIRMATIONS_NEEDED = 11;

export interface SolanaStatus {
  confirmations?: number | null;
  confirmationStatus?: string | null;
  err?: unknown;
}

export interface ConfirmationView {
  seen: boolean;
  confirmations: number;
  needed: number;
  ready: boolean;
  status: string;
}

export function readSolanaConfirmations(status: SolanaStatus | null | undefined): ConfirmationView {
  if (!status || status.err) {
    return { seen: false, confirmations: 0, needed: SOLANA_CONFIRMATIONS_NEEDED, ready: false, status: status?.err ? 'failed' : 'missing' };
  }
  const label = status.confirmationStatus || (status.confirmations === null ? 'finalized' : 'confirmed');
  if (label === 'finalized' || status.confirmations === null) {
    return { seen: true, confirmations: SOLANA_CONFIRMATIONS_NEEDED, needed: SOLANA_CONFIRMATIONS_NEEDED, ready: true, status: 'finalized' };
  }
  const raw = typeof status.confirmations === 'number' ? status.confirmations : label === 'confirmed' ? 1 : 0;
  return {
    seen: true,
    confirmations: Math.max(0, Math.min(raw, SOLANA_CONFIRMATIONS_NEEDED - 1)),
    needed: SOLANA_CONFIRMATIONS_NEEDED,
    ready: false,
    status: label,
  };
}

export function readLmeowConfirmations(confirmations: number, mempool: boolean): ConfirmationView {
  const count = mempool ? 0 : Math.max(0, confirmations);
  return {
    seen: count > 0 || mempool,
    confirmations: count,
    needed: LMEOW_CONFIRMATIONS_NEEDED,
    ready: count >= LMEOW_CONFIRMATIONS_NEEDED,
    status: mempool ? 'mempool' : count >= LMEOW_CONFIRMATIONS_NEEDED ? 'confirmed' : count > 0 ? 'confirming' : 'missing',
  };
}

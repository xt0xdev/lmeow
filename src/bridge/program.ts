// Builds and sends instructions for the LMEOW SPL vault program.
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { associatedTokenAddress, solanaRpc } from './solana.ts';

const TOKEN_PROGRAM = base58.decode('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = base58.decode('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = new Uint8Array(32);

export function instructionDiscriminator(name: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(`global:${name}`).digest().subarray(0, 8));
}

function onCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

export function findProgramAddress(seeds: Uint8Array[], programId: Uint8Array): { address: Uint8Array; bump: number } {
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash('sha256');
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.of(bump));
    hash.update(programId);
    hash.update(Buffer.from('ProgramDerivedAddress'));
    const address = new Uint8Array(hash.digest());
    if (!onCurve(address)) return { address, bump };
  }
  throw new Error('could not derive a program address');
}

export function bridgePdas(programId: string, mint: string): {
  programId: Uint8Array;
  mint: Uint8Array;
  config: Uint8Array;
  vault: Uint8Array;
  vaultToken: Uint8Array;
} {
  const program = base58.decode(programId);
  const mintKey = base58.decode(mint);
  const config = findProgramAddress([Buffer.from('config'), mintKey], program).address;
  const vault = findProgramAddress([Buffer.from('vault'), mintKey], program).address;
  const vaultToken = associatedTokenAddress(vault, mintKey);
  return { programId: program, mint: mintKey, config, vault, vaultToken };
}

function compact(n: number): Uint8Array {
  const out: number[] = [];
  let value = n;
  for (;;) {
    let byte = value & 0x7f;
    value >>= 7;
    if (value) out.push(byte | 0x80);
    else {
      out.push(byte);
      return Uint8Array.from(out);
    }
  }
}

function message(keys: Uint8Array[], header: [number, number, number], blockhash: Uint8Array, instructions: { program: number; accounts: number[]; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.from(header), compact(keys.length), ...keys, blockhash, compact(instructions.length)];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(ix.program), compact(ix.accounts.length), Uint8Array.from(ix.accounts), compact(ix.data.length), ix.data);
  }
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function unsignedTx(body: Uint8Array, signatures = 1): Uint8Array {
  const tx = new Uint8Array(1 + signatures * 64 + body.length);
  tx[0] = signatures;
  tx.set(body, 1 + signatures * 64);
  return tx;
}

function borshString(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}

async function latestBlockhash(rpcUrl: string): Promise<Uint8Array> {
  return base58.decode(((await solanaRpc(rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }])) as { value: { blockhash: string } }).value.blockhash);
}

async function accountExists(rpcUrl: string, address: string): Promise<boolean> {
  const info = (await solanaRpc(rpcUrl, 'getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }])) as { value: unknown };
  return Boolean(info?.value);
}

export async function buildProgramDeposit(opts: {
  rpcUrl: string;
  payer: string;
  programId: string;
  usdcMint: string;
  amount: bigint;
  lmeowAddress: string;
}): Promise<{ transaction: string; vaultAta: string; userAta: string; memo: string; vaultOwner: string }> {
  const pdas = bridgePdas(opts.programId, opts.usdcMint);
  const payer = base58.decode(opts.payer);
  const userAta = associatedTokenAddress(payer, pdas.mint);
  if (!(await accountExists(opts.rpcUrl, base58.encode(userAta)))) throw new Error('this Solana wallet has no USDC account');
  if (!(await accountExists(opts.rpcUrl, base58.encode(pdas.vaultToken)))) throw new Error('the vault USDC account is not created yet');
  const data = Buffer.concat([
    instructionDiscriminator('deposit'),
    (() => {
      const amount = Buffer.alloc(8);
      amount.writeBigUInt64LE(opts.amount);
      return amount;
    })(),
    borshString(opts.lmeowAddress),
  ]);
  const keys = [payer, userAta, pdas.vaultToken, pdas.mint, pdas.config, TOKEN_PROGRAM, pdas.programId];
  const body = message(keys, [1, 0, 4], await latestBlockhash(opts.rpcUrl), [
    { program: 6, accounts: [0, 1, 2, 3, 4, 5], data: new Uint8Array(data) },
  ]);
  return {
    transaction: base58.encode(unsignedTx(body)),
    vaultAta: base58.encode(pdas.vaultToken),
    userAta: base58.encode(userAta),
    memo: 'LMEOW1 ' + opts.lmeowAddress,
    vaultOwner: base58.encode(pdas.vault),
  };
}

export async function initializeVault(opts: {
  rpcUrl: string;
  payerSecret: Uint8Array;
  authoritySecret: Uint8Array;
  programId: string;
  usdcMint: string;
}): Promise<{ config: string; vault: string; vaultToken: string; signature: string }> {
  const pdas = bridgePdas(opts.programId, opts.usdcMint);
  const payer = ed25519.getPublicKey(opts.payerSecret);
  const authority = ed25519.getPublicKey(opts.authoritySecret);
  const same = Buffer.from(payer).equals(Buffer.from(authority));
  const keys = same
    ? [payer, pdas.config, pdas.vaultToken, pdas.vault, pdas.mint, TOKEN_PROGRAM, ATA_PROGRAM, SYSTEM_PROGRAM, pdas.programId]
    : [payer, authority, pdas.config, pdas.vaultToken, pdas.vault, pdas.mint, TOKEN_PROGRAM, ATA_PROGRAM, SYSTEM_PROGRAM, pdas.programId];
  const header: [number, number, number] = same ? [1, 0, 6] : [2, 0, 6];
  const programIndex = keys.length - 1;
  // Instruction order: payer, authority, mint, config, vault, vault token, token, ata, system.
  const accounts = same ? [0, 0, 4, 1, 3, 2, 5, 6, 7] : [0, 1, 5, 2, 4, 3, 6, 7, 8];
  const body = message(keys, header, await latestBlockhash(opts.rpcUrl), [
    { program: programIndex, accounts, data: instructionDiscriminator('initialize') },
  ]);
  const tx = unsignedTx(body, same ? 1 : 2);
  tx.set(ed25519.sign(body, opts.payerSecret), 1);
  if (!same) tx.set(ed25519.sign(body, opts.authoritySecret), 65);
  const signature = (await solanaRpc(opts.rpcUrl, 'sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64' }])) as string;
  return {
    config: base58.encode(pdas.config),
    vault: base58.encode(pdas.vault),
    vaultToken: base58.encode(pdas.vaultToken),
    signature,
  };
}

export async function releaseFromVault(opts: {
  rpcUrl: string;
  secret: Uint8Array;
  programId: string;
  usdcMint: string;
  destinationOwner: Uint8Array;
  amount: bigint;
  burnId: Uint8Array;
}): Promise<string> {
  if (opts.burnId.length !== 64) throw new Error('burn id must be 64 bytes');
  const pdas = bridgePdas(opts.programId, opts.usdcMint);
  const authority = ed25519.getPublicKey(opts.secret);
  const destToken = associatedTokenAddress(opts.destinationOwner, pdas.mint);
  const receipt = findProgramAddress([Buffer.from('release'), opts.burnId.subarray(0, 32), opts.burnId.subarray(32)], pdas.programId).address;
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(opts.amount);
  const data = Buffer.concat([instructionDiscriminator('release'), amount, Buffer.from(opts.burnId)]);
  const keys = [
    authority,
    pdas.vaultToken,
    destToken,
    receipt,
    pdas.config,
    pdas.vault,
    opts.destinationOwner,
    pdas.mint,
    TOKEN_PROGRAM,
    ATA_PROGRAM,
    SYSTEM_PROGRAM,
    pdas.programId,
  ];
  const body = message(keys, [1, 0, 8], await latestBlockhash(opts.rpcUrl), [
    { program: 11, accounts: [0, 4, 5, 1, 6, 2, 7, 3, 8, 9, 10], data: new Uint8Array(data) },
  ]);
  const tx = unsignedTx(body);
  tx.set(ed25519.sign(body, opts.secret), 1);
  return (await solanaRpc(opts.rpcUrl, 'sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64' }])) as string;
}

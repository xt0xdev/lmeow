import {
  ConsensusError,
  checkTxAgainstState,
  checkTxEra,
  equal,
  isDexTx,
  isPoolLiquidity,
  isRelease,
  isRemoveLiquidity,
  isSwap,
  cloneReward,
  isMintableCreate,
  isTokenBurn,
  isTokenCreate,
  isTokenMint,
  isTokenMultiSend,
  isTokenRewardBind,
  isTokenRewardClaim,
  isTokenRewardSnapshot,
  isTokenTransfer,
  launchSplit,
  rewardEraAt,
  snapshotHolders,
  tokenTreasuryAddress,
  lmeowDebit,
  poolAfterAdd,
  poolAfterRemove,
  poolAfterSwap,
  quoteAdd,
  quoteRemove,
  quoteSwap,
  minFeeForTx,
  needsStoredKey,
  storesEverydayKey,
  toHex,
  tokenFromCreate,
  tokenIdOf,
  txFee,
  txId,
  txSender,
  txSize,
} from '../core/index.ts';
import type { Account, Bytes, Params, Pool, RewardBook, StateReader, Token, Tx } from '../core/index.ts';

export const MEMPOOL_MAX_TXS = 5000;
// A byte limit beside the count limit. A type 3 is 16,366 bytes, about five
// times a type 2, so the count alone would let the pool grow five times in the
// backup era. This matches what the count allowed before: 5,000 type 0 transfers of 5,355 bytes.
export const MEMPOOL_MAX_BYTES = MEMPOOL_MAX_TXS * 5355;
// Reserve releases (types 1 and 4) pay no fee, so they cannot buy a place. They have room of their
// own beside the two limits above: 20 full blocks of them at 50 a block, at most 16.4 MB. Only the
// reserve key can make one. A release never pushes a transfer out and a transfer never pushes a
// release out (fault NN1r, 2026-12-23).
export const MEMPOOL_MAX_RELEASES = 1000;

interface Entry {
  tx: Tx;
  id: Bytes;
  idHex: string;
  sender: Bytes;
  senderHex: string;
  fee: bigint;
  size: number;
  // The entry with the lowest fee per byte among this one and the ones before it in its sender's
  // queue (see rated). Set when the entry joins a queue.
  rate: Entry;
}

export type AddResult =
  | { status: 'accepted'; txid: Bytes }
  | { status: 'known'; txid: Bytes }
  | { status: 'rejected'; code: string; message: string };

// a pays a higher fee per byte than b
function richer(a: Entry, b: Entry): boolean {
  return a.fee * BigInt(b.size) > b.fee * BigInt(a.size);
}

// What an entry is worth to a full waiting list (fault NN1, 2026-12-23). A dear transfer behind a
// cheap one of the same sender cannot be mined before it, so it counts at the lowest fee per byte
// among itself and the entries before it. The last entry of a queue therefore never counts more than
// any other in that queue, and looking at the last entries finds the cheapest of the whole list.
// Before this one sender hid 4,999 cheap transfers behind one dear last one, and nobody got in.
function rated(e: Entry, before: Entry | undefined): Entry {
  return before && !richer(e, before.rate) ? e : (before?.rate ?? e);
}

// The eviction rule (round 8, reworded 2026-12-23, node policy and not a chain rule): every waiting
// transfer and every newcomer is counted at the lowest fee per byte among itself and the transfers
// before it in its sender's queue, and a newcomer that evicts must be counted at least one tenth
// above every entry it evicts, counted the same way.
// Whole numbers only. Without a step two funded keys could push each other's waves out forever,
// every wave relayed by every node and none ever mined or paid.
const EVICT_STEP_NUM = 11n;
const EVICT_STEP_DEN = 10n;
// Takes the entries both sides are counted at (Entry.rate). A newcomer counted at its bare fee could
// push others out from behind its own cheap entries, be pushed out itself and come back for nothing.
function evicts(newcomer: Entry, old: Entry): boolean {
  // richer as well, so a transfer with no fee pushes nothing out.
  return richer(newcomer, old) && newcomer.fee * BigInt(old.size) * EVICT_STEP_DEN >= old.fee * BigInt(newcomer.size) * EVICT_STEP_NUM;
}

// Policy minimum: a fee per byte for transfers (types 0, 2 and 3), none for releases (types 1 and 4).
function belowMinFee(params: Params, e: Entry): boolean {
  return !isRelease(e.tx) && e.fee < minFeeForTx(params, e.tx);
}

// True when the transaction may go into a block at this height.
function rightEra(params: Params, tx: Tx, height: number): boolean {
  try {
    checkTxEra(params, tx, height);
    return true;
  } catch (err) {
    if (err instanceof ConsensusError) return false;
    throw err;
  }
}

function makeEntry(tx: Tx, id: Bytes): Entry {
  const sender = txSender(tx);
  const e = { tx, id, idHex: toHex(id), sender, senderHex: toHex(sender), fee: txFee(tx), size: txSize(tx) } as Entry;
  e.rate = e;
  return e;
}

// Types 0, 5 and 6 store a key. A type 3 shows the backup key, which is never stored.
function queuedKey(queued: Entry[]): Bytes | undefined {
  for (const e of queued) {
    if (storesEverydayKey(e.tx) && 'fromPubKey' in e.tx) return e.tx.fromPubKey;
  }
  return undefined;
}

// A sender's place in the template pick: its queue, the next transfer and the sender's rank.
interface Head {
  queue: Entry[];
  i: number;
  order: number;
}

function goesFirst(a: Head, b: Head): boolean {
  const x = a.queue[a.i];
  const y = b.queue[b.i];
  const l = x.fee * BigInt(y.size);
  const r = y.fee * BigInt(x.size);
  return l > r || (l === r && a.order < b.order);
}

// Moves the head at this place down a binary heap until nothing below it goes first.
function sink(heap: Head[], at: number): void {
  const h = heap[at];
  for (;;) {
    let child = 2 * at + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length && goesFirst(heap[child + 1], heap[child])) child++;
    if (!goesFirst(heap[child], h)) break;
    heap[at] = heap[child];
    at = child;
  }
  heap[at] = h;
}

export class Mempool {
  private readonly params: Params;
  private readonly maxTxs: number;
  private readonly maxBytes: number;
  private readonly maxReleases: number;
  private totalBytes = 0;
  // The part of the count and of the bytes that releases hold. The two limits do not count them.
  private releaseCount = 0;
  private releaseBytes = 0;
  private readonly byId = new Map<string, Entry>();
  // Each sender's transactions, sorted by nonce with no gaps, starting at the account nonce.
  private readonly bySender = new Map<string, Entry[]>();
  private readonly burns = new Set<string>();
  private readonly tokenMints = new Set<string>();
  private readonly tokenBurns = new Set<string>();

  constructor(params: Params, maxTxs = MEMPOOL_MAX_TXS, maxBytes = MEMPOOL_MAX_BYTES, maxReleases = MEMPOOL_MAX_RELEASES) {
    this.params = params;
    this.maxTxs = maxTxs;
    this.maxBytes = maxBytes;
    this.maxReleases = maxReleases;
  }

  get size(): number {
    return this.byId.size;
  }

  // The serialized size of every waiting transaction together.
  get bytes(): number {
    return this.totalBytes;
  }

  get(idHex: string): Tx | undefined {
    return this.byId.get(idHex)?.tx;
  }

  all(): Tx[] {
    return [...this.byId.values()].map((e) => e.tx);
  }

  pendingCount(senderHex: string): number {
    return this.bySender.get(senderHex)?.length ?? 0;
  }

  // `height` is the height of the next block, the one the transaction would go into.
  add(tx: Tx, id: Bytes, state: StateReader, height: number): AddResult {
    const entry = makeEntry(tx, id);
    if (this.byId.has(entry.idHex)) return { status: 'known', txid: id };
    if (belowMinFee(this.params, entry)) {
      const min = minFeeForTx(this.params, tx);
      return { status: 'rejected', code: 'low-fee', message: `fee ${entry.fee} is below the minimum ${min} for ${entry.size} bytes` };
    }

    const queued = this.bySender.get(entry.senderHex) ?? [];
    entry.rate = rated(entry, queued[queued.length - 1]);
    const evict = this.evictionsFor(entry);
    if (!evict) {
      const message = isRelease(tx)
        ? `${this.maxReleases} reserve releases wait already`
        : entry.rate === entry
          ? 'mempool is full and this fee is not at least one tenth above the cheapest entries'
          : 'mempool is full and an earlier waiting transfer of this sender pays less than one tenth above the cheapest entries';
      return { status: 'rejected', code: 'mempool-full', message };
    }

    const view: StateReader = {
      getAccount: (addr) => {
        const base = state.getAccount(addr);
        if (toHex(addr) !== entry.senderHex) return base;
        return this.afterQueue(base, queued, state, height);
      },
      hasBurn: (b) => this.burns.has(toHex(b)) || state.hasBurn(b),
      hasTokenMint: (id) => this.tokenMints.has(toHex(id)) || (state.hasTokenMint?.(id) ?? false),
      hasTokenBurn: (id) => this.tokenBurns.has(toHex(id)) || (state.hasTokenBurn?.(id) ?? false),
      getReward: (id) => queuedReward(this.params, state, this.allEntries(), id, height),
      getBind: (owner) => queuedBind(state, this.allEntries(), owner),
      getBindByLmeow: (lmeow) => queuedBindByLmeow(state, this.allEntries(), lmeow),
      listAccounts: () => state.listAccounts?.() ?? [],
      listPools: () => state.listPools?.() ?? [],
      // A type 2 may follow a queued type 0 from the same sender, which will store the key first.
      getPubKey: (addr) => state.getPubKey(addr) ?? (toHex(addr) === entry.senderHex ? queuedKey(queued) : undefined),
      // A transfer may only spend a token that is already on chain or that this
      // same sender launched earlier in the queue. Seeing another sender's
      // unmined launch would let a later template pick the transfer without it.
      getToken: (id) => queuedToken(state, queued, id, height),
      // A ticker is unique across the whole waiting list, not just this sender.
      getTokenByTicker: (ticker) => queuedTokenByTicker(state, this.allEntries(), ticker, height),
      getTokenBalance: (addr, id) => queuedTokenBalance(this.params, state, queued, addr, id, height),
      getPool: (id) => queuedPool(state, queued, id, height),
      getLpBalance: (addr, id) => queuedLpBalance(state, queued, addr, id, height),
    };
    try {
      checkTxAgainstState(this.params, tx, view, height);
    } catch (err) {
      if (err instanceof ConsensusError) return { status: 'rejected', code: err.code, message: err.message };
      throw err;
    }

    for (const e of evict) this.removeTail(e);
    this.insert(entry);
    return { status: 'accepted', txid: id };
  }

  // Re-checks every queued transaction against new state, after a block or a
  // reorg. `returning` are transactions from disconnected blocks. Their
  // signatures were verified when those blocks were applied, so only nonce,
  // balance, burn, key, era and policy rules are checked here. A type 2 stays
  // only while its key is stored or an earlier type 0 of the same sender stays.
  // `height` is the height of the next block. An entry of the wrong era for it
  // leaves, and so do the later entries of the same sender.
  rebuild(state: StateReader, returning: Tx[], height: number): void {
    const candidates = new Map<string, Entry>();
    for (const e of this.byId.values()) candidates.set(e.idHex, e);
    for (const tx of returning) {
      const e = makeEntry(tx, txId(tx));
      if (!candidates.has(e.idHex)) candidates.set(e.idHex, e);
    }
    this.byId.clear();
    this.bySender.clear();
    this.burns.clear();
    this.tokenMints.clear();
    this.tokenBurns.clear();
    this.totalBytes = 0;
    this.releaseCount = 0;
    this.releaseBytes = 0;

    const groups = new Map<string, Entry[]>();
    for (const e of candidates.values()) {
      if (belowMinFee(this.params, e)) continue;
      const g = groups.get(e.senderHex);
      if (g) g.push(e);
      else groups.set(e.senderHex, [e]);
    }

    const takenTickers = new Set<string>();
    const pending = [...candidates.values()];
    for (const group of groups.values()) {
      group.sort((a, b) => a.tx.nonce - b.tx.nonce);
      const acct = state.getAccount(group[0].sender) ?? { balance: 0n, nonce: 0 };
      let nonce = acct.nonce;
      let balance = acct.balance;
      let keyKnown = state.getPubKey(group[0].sender) !== undefined;
      const kept: Entry[] = [];
      for (const e of group) {
        if (e.tx.nonce < nonce) continue;
        if (e.tx.nonce > nonce) break;
        if (!rightEra(this.params, e.tx, height)) break;
        const cost = lmeowDebit(e.tx);
        if (cost > balance) break;
        if (needsStoredKey(e.tx) && !keyKnown) break;
        if (isRelease(e.tx)) {
          const burn = toHex(e.tx.burnId);
          if (this.burns.has(burn) || state.hasBurn(e.tx.burnId)) break;
        }
        if (isTokenCreate(e.tx)) {
          const ticker = Buffer.from(e.tx.ticker).toString('utf8');
          if (takenTickers.has(ticker) || state.getTokenByTicker?.(e.tx.ticker)) break;
        }
        if (isTokenTransfer(e.tx) || isTokenMultiSend(e.tx)) {
          if (!queuedToken(state, kept, e.tx.tokenId, height)) break;
          if (queuedTokenBalance(this.params, state, kept, e.sender, e.tx.tokenId, height) < e.tx.amount) break;
        }
        if (isTokenMint(e.tx)) {
          const token = queuedToken(state, kept, e.tx.tokenId, height);
          if (!token?.mintable) break;
          const mint = toHex(e.tx.mintId);
          if (this.tokenMints.has(mint) || state.hasTokenMint?.(e.tx.mintId)) break;
        }
        if (isTokenRewardBind(e.tx) || isTokenRewardClaim(e.tx) || isTokenRewardSnapshot(e.tx) || isPoolLiquidity(e.tx)) {
          try {
            checkTxAgainstState(this.params, e.tx, {
              getAccount: () => ({ balance, nonce }),
              hasBurn: (b) => state.hasBurn(b),
              getPubKey: () => (keyKnown ? new Uint8Array(1) : undefined),
              getToken: (id) => queuedToken(state, kept, id, height),
              getTokenByTicker: (ticker) => queuedTokenByTicker(state, kept, ticker, height),
              getTokenBalance: (addr, id) => queuedTokenBalance(this.params, state, kept, addr, id, height),
              getPool: (id) => queuedPool(state, kept, id, height),
              getLpBalance: (addr, id) => queuedLpBalance(state, kept, addr, id, height),
              getReward: (id) => queuedReward(this.params, state, rewardOverlay(kept, e, pending), id, height),
              getBind: (owner) => queuedBind(state, rewardOverlay(kept, e, pending), owner),
              getBindByLmeow: (lmeow) => queuedBindByLmeow(state, rewardOverlay(kept, e, pending), lmeow),
              listAccounts: () => state.listAccounts?.() ?? [],
              listPools: () => state.listPools?.() ?? [],
            }, height, () => true);
          } catch {
            break;
          }
        }
        if (isTokenBurn(e.tx)) {
          const token = queuedToken(state, kept, e.tx.tokenId, height);
          if (!token?.mintable) break;
          if (queuedTokenBalance(this.params, state, kept, e.sender, e.tx.tokenId, height) < e.tx.amount) break;
          const burn = toHex(e.tx.burnId);
          if (this.tokenBurns.has(burn) || state.hasTokenBurn?.(e.tx.burnId)) break;
        }
        if (isDexTx(e.tx)) {
          if (!queuedToken(state, kept, e.tx.tokenId, height)) break;
          try {
            checkTxAgainstState(this.params, e.tx, {
              getAccount: () => ({ balance, nonce }),
              hasBurn: (b) => state.hasBurn(b),
              getPubKey: () => (keyKnown ? new Uint8Array(1) : undefined),
              getToken: (id) => queuedToken(state, kept, id, height),
              getTokenByTicker: (ticker) => queuedTokenByTicker(state, kept, ticker, height),
              getTokenBalance: (addr, id) => queuedTokenBalance(this.params, state, kept, addr, id, height),
              getPool: (id) => queuedPool(state, kept, id, height),
              getLpBalance: (addr, id) => queuedLpBalance(state, kept, addr, id, height),
              getReward: (id) => queuedReward(this.params, state, rewardOverlay(kept, e, pending), id, height),
              getBind: (owner) => queuedBind(state, rewardOverlay(kept, e, pending), owner),
              getBindByLmeow: (lmeow) => queuedBindByLmeow(state, rewardOverlay(kept, e, pending), lmeow),
              listAccounts: () => state.listAccounts?.() ?? [],
              listPools: () => state.listPools?.() ?? [],
            }, height, () => true);
          } catch {
            break;
          }
        }
        if (!this.hasRoom(e)) break;
        this.insert(e);
        kept.push(e);
        if (isTokenCreate(e.tx)) takenTickers.add(Buffer.from(e.tx.ticker).toString('utf8'));
        if (storesEverydayKey(e.tx)) keyKnown = true;
        nonce++;
        balance = queuedLmeow(acct.balance, kept, state, height);
      }
    }
  }

  // Picks transactions for a block: highest fee per byte first, each sender
  // strictly in nonce order, within the body size and release count limits.
  // Types 1 and 4 count together against the release limit. `height` is the
  // height of the block. A transaction of the wrong era for it is never picked,
  // and neither is anything after it from the same sender.
  select(maxBodyBytes: number, maxReleases: number, height: number, maxCreates = this.params.maxTokenCreatesPerBlock): Tx[] {
    const out: Tx[] = [];
    let bodyBytes = 4;
    let releases = 0;
    let creates = 0;
    const pickedTickers = new Set<string>();
    // The next transfer of each sender in a heap, dearest first. Equal fees per byte go in the order
    // the senders joined the list. Before this every pick looked at every sender: with 5,000 senders
    // one template took about a second (fault NN3, 2026-12-23).
    const heap: Head[] = [];
    let order = 0;
    let smallest = Infinity;
    for (const queue of this.bySender.values()) {
      heap.push({ queue, i: 0, order: order++ });
      for (const e of queue) if (e.size < smallest) smallest = e.size;
    }
    for (let at = (heap.length >> 1) - 1; at >= 0; at--) sink(heap, at);

    // Once not even the smallest waiting transfer fits, nothing more does.
    while (heap.length > 0 && bodyBytes + smallest <= maxBodyBytes) {
      const head = heap[0];
      const best = head.queue[head.i];
      const ticker = isTokenCreate(best.tx) ? Buffer.from(best.tx.ticker).toString('utf8') : '';
      const fits =
        bodyBytes + best.size <= maxBodyBytes &&
        (!isRelease(best.tx) || releases < maxReleases) &&
        (!isTokenCreate(best.tx) || (creates < maxCreates && !pickedTickers.has(ticker))) &&
        rightEra(this.params, best.tx, height);
      if (fits) {
        out.push(best.tx);
        bodyBytes += best.size;
        if (isRelease(best.tx)) releases++;
        if (isTokenCreate(best.tx)) {
          creates++;
          pickedTickers.add(ticker);
        }
        head.i++;
      }
      if (!fits || head.i >= head.queue.length) {
        const last = heap.pop()!;
        if (heap.length === 0) break;
        if (last !== head) heap[0] = last;
      }
      sink(heap, 0);
    }
    return out;
  }

  private allEntries(): Entry[] {
    return [...this.byId.values()];
  }

  private afterQueue(base: Account | undefined, queued: Entry[], state: StateReader, height: number): Account {
    const acct = base ?? { balance: 0n, nonce: 0 };
    return { balance: queuedLmeow(acct.balance, queued, state, height), nonce: acct.nonce + queued.length };
  }

  private insert(e: Entry): void {
    this.byId.set(e.idHex, e);
    this.totalBytes += e.size;
    const q = this.bySender.get(e.senderHex);
    // Set anew on every rebuild: a mined entry no longer holds back the ones after it.
    e.rate = rated(e, q?.[q.length - 1]);
    if (q) q.push(e);
    else this.bySender.set(e.senderHex, [e]);
    if (isRelease(e.tx)) {
      this.burns.add(toHex(e.tx.burnId));
      this.releaseCount++;
      this.releaseBytes += e.size;
    }
    if (isTokenMint(e.tx)) this.tokenMints.add(toHex(e.tx.mintId));
    if (isTokenBurn(e.tx)) this.tokenBurns.add(toHex(e.tx.burnId));
  }

  // True when the entry fits without pushing anything out.
  private hasRoom(e: Entry): boolean {
    if (isRelease(e.tx)) return this.releaseCount < this.maxReleases;
    return this.byId.size - this.releaseCount < this.maxTxs && this.totalBytes - this.releaseBytes + e.size <= this.maxBytes;
  }

  // The entries that must leave so the new one fits under both limits, cheapest
  // tail first, or undefined when the new entry does not pay at least one tenth
  // more per byte than each of them (evicts, by rate). Only the last transaction of a sender can
  // leave without breaking the nonce chain. The incoming sender is skipped: its new
  // transaction was checked against a queue that still holds its tail. Releases stay.
  private evictionsFor(entry: Entry): Entry[] | undefined {
    const out: Entry[] = [];
    if (isRelease(entry.tx)) return this.hasRoom(entry) ? out : undefined;
    const taken = new Map<string, number>();
    let count = this.byId.size - this.releaseCount + 1;
    let bytes = this.totalBytes - this.releaseBytes + entry.size;
    while (count > this.maxTxs || bytes > this.maxBytes) {
      let worst: Entry | undefined;
      for (const [sender, q] of this.bySender) {
        if (sender === entry.senderHex) continue;
        const k = taken.get(sender) ?? 0;
        if (k >= q.length) continue;
        const tail = q[q.length - 1 - k];
        if (isRelease(tail.tx)) continue;
        if (!worst || richer(worst.rate, tail.rate)) worst = tail;
      }
      if (!worst || !evicts(entry.rate, worst.rate)) return undefined;
      out.push(worst);
      taken.set(worst.senderHex, (taken.get(worst.senderHex) ?? 0) + 1);
      count--;
      bytes -= worst.size;
    }
    return out;
  }

  // Takes out the last entry of a queue. Only transfers leave this way, never a release.
  private removeTail(e: Entry): void {
    const q = this.bySender.get(e.senderHex)!;
    q.pop();
    if (q.length === 0) this.bySender.delete(e.senderHex);
    this.byId.delete(e.idHex);
    this.totalBytes -= e.size;
  }
}

function createdFromTx(tx: Tx, height: number): Token | undefined {
  if (!isTokenCreate(tx)) return undefined;
  const mintable = tx.type === 12;
  return tokenFromCreate(
    txSender(tx),
    tx.nonce,
    tx.ticker,
    tx.name,
    tx.decimals,
    tx.amount,
    height,
    tx.metadata,
    mintable,
    mintable ? (tx.mintAuthority ?? txSender(tx)) : new Uint8Array(0),
  );
}

function queuedToken(state: StateReader, queued: Entry[], id: Bytes, height: number): Token | undefined {
  let token = state.getToken?.(id);
  if (!token) {
    for (const e of queued) {
      const created = createdFromTx(e.tx, height);
      if (created && equal(created.id, id)) {
        token = created;
        break;
      }
    }
  }
  if (!token) return undefined;
  let supply = token.supply;
  for (const e of queued) {
    if (isTokenMint(e.tx) && equal(e.tx.tokenId, id)) supply += e.tx.amount;
    if (isTokenBurn(e.tx) && equal(e.tx.tokenId, id)) supply -= e.tx.amount;
  }
  return supply === token.supply ? token : { ...token, supply };
}

function queuedTokenByTicker(state: StateReader, queued: Entry[], ticker: Bytes, height: number): Token | undefined {
  const stored = state.getTokenByTicker?.(ticker);
  if (stored) return queuedToken(state, queued, stored.id, height);
  for (const e of queued) {
    const created = createdFromTx(e.tx, height);
    if (created && isTokenCreate(e.tx) && equal(e.tx.ticker, ticker)) {
      return queuedToken(state, queued, created.id, height);
    }
  }
  return undefined;
}

function rewardOverlay(kept: Entry[], current: Entry, pending: Entry[]): Entry[] {
  const others = pending.filter((row) => row.senderHex !== current.senderHex);
  return [...kept, ...others];
}

function queuedBind(state: StateReader, queued: Entry[], owner: Bytes): Bytes | undefined {
  let bound = state.getBind?.(owner);
  for (const e of queued) {
    if (!isTokenRewardBind(e.tx)) continue;
    if (equal(e.tx.solanaOwner, owner)) bound = e.sender;
    else if (bound && equal(e.sender, bound)) bound = undefined;
  }
  return bound;
}

function queuedBindByLmeow(state: StateReader, queued: Entry[], lmeow: Bytes): Bytes | undefined {
  let owner = state.getBindByLmeow?.(lmeow);
  for (const e of queued) {
    if (!isTokenRewardBind(e.tx)) continue;
    if (equal(e.sender, lmeow)) owner = e.tx.solanaOwner;
    else if (owner && equal(e.tx.solanaOwner, owner)) owner = undefined;
  }
  return owner;
}

function queuedReward(params: Params, state: StateReader, queued: Entry[], id: Bytes, height: number): RewardBook | undefined {
  const stored = state.getReward?.(id);
  let book = stored ? cloneReward(stored) : undefined;
  for (const e of queued) {
    if (isPoolLiquidity(e.tx) && equal(e.tx.tokenId, id) && book && book.graduatedHeight === null && !state.getPool?.(id)) {
      book = { ...book, graduatedHeight: height };
    }
    if (isTokenRewardSnapshot(e.tx) && equal(e.tx.tokenId, id) && book && book.openHeight === null) {
      const built = snapshotHolders(book.remaining, e.tx.supply, e.tx.holders);
      book = {
        ...book,
        graduatedHeight: book.graduatedHeight ?? height,
        openHeight: height,
        vaultAtOpen: book.remaining,
        eligibleTotal: built.eligibleTotal,
        holders: built.holders,
      };
    }
    const tx = e.tx;
    if (isTokenRewardClaim(tx) && equal(tx.tokenId, id) && book) {
      const holder = book.holders.find((row) => equal(row.address, tx.solanaOwner));
      if (holder && !holder.claimed) {
        holder.claimed = true;
        book.remaining -= holder.amount;
      }
    }
  }
  void params;
  void height;
  return book;
}

function queuedTokenBalance(params: Params, state: StateReader, queued: Entry[], addr: Bytes, id: Bytes, height: number): bigint {
  let bal = state.getTokenBalance?.(addr, id) ?? 0n;
  const who = toHex(addr);
  let pool = state.getPool?.(id);
  for (const e of queued) {
    if (isTokenCreate(e.tx)) {
      const created = tokenIdOf(txSender(e.tx), e.tx.nonce, e.tx.ticker);
      if (!equal(created, id)) continue;
      const split = !isMintableCreate(e.tx) && rewardEraAt(params, height);
      const treasury = split ? tokenTreasuryAddress(params) : undefined;
      if (split) {
        const parts = launchSplit(e.tx.amount);
        if (toHex(txSender(e.tx)) === who) bal += treasury && equal(treasury, addr) ? parts.issuer + parts.treasury : parts.issuer;
        else if (treasury && equal(treasury, addr)) bal += parts.treasury;
      } else if (toHex(txSender(e.tx)) === who) {
        bal += e.tx.amount;
      }
    } else if (isTokenRewardClaim(e.tx) && equal(e.tx.tokenId, id)) {
      if (toHex(txSender(e.tx)) === who) bal += e.tx.amount;
    } else if (isTokenMint(e.tx) && equal(e.tx.tokenId, id)) {
      if (toHex(e.tx.to) === who) bal += e.tx.amount;
    } else if (isTokenBurn(e.tx) && equal(e.tx.tokenId, id)) {
      if (toHex(txSender(e.tx)) === who) bal -= e.tx.amount;
    } else if (isTokenMultiSend(e.tx) && equal(e.tx.tokenId, id)) {
      if (toHex(txSender(e.tx)) === who) bal -= e.tx.amount;
      for (const out of e.tx.outputs) if (toHex(out.to) === who) bal += out.amount;
    } else if (isTokenTransfer(e.tx) && equal(e.tx.tokenId, id)) {
      if (toHex(txSender(e.tx)) === who) bal -= e.tx.amount;
      if (toHex(e.tx.to) === who) bal += e.tx.amount;
    } else if (isDexTx(e.tx) && equal(e.tx.tokenId, id) && toHex(txSender(e.tx)) === who) {
      const moved = applyQueuedDex(e.tx, pool, bal, 0n);
      bal = moved.tokenBal;
      pool = moved.pool;
    }
  }
  void height;
  return bal;
}

function queuedPool(state: StateReader, queued: Entry[], id: Bytes, height: number): Pool | undefined {
  let pool = state.getPool?.(id);
  let tokenBal = 0n;
  for (const e of queued) {
    if (!isDexTx(e.tx) || !equal(e.tx.tokenId, id)) continue;
    const moved = applyQueuedDex(e.tx, pool, tokenBal, 0n);
    pool = moved.pool;
  }
  void height;
  return pool;
}

function queuedLpBalance(state: StateReader, queued: Entry[], addr: Bytes, id: Bytes, height: number): bigint {
  let lp = state.getLpBalance?.(addr, id) ?? 0n;
  let pool = state.getPool?.(id);
  const who = toHex(addr);
  for (const e of queued) {
    if (!isDexTx(e.tx) || !equal(e.tx.tokenId, id)) continue;
    if (toHex(txSender(e.tx)) !== who) {
      const moved = applyQueuedDex(e.tx, pool, 0n, 0n);
      pool = moved.pool;
      continue;
    }
    const moved = applyQueuedDex(e.tx, pool, 0n, lp);
    lp = moved.lp;
    pool = moved.pool;
  }
  void height;
  return lp;
}

function queuedLmeow(start: bigint, queued: Entry[], state: StateReader, height: number): bigint {
  let balance = start;
  const pools = new Map<string, Pool | undefined>();
  for (const e of queued) {
    balance -= lmeowDebit(e.tx);
    if (!isDexTx(e.tx)) continue;
    const key = toHex(e.tx.tokenId);
    if (!pools.has(key)) pools.set(key, state.getPool?.(e.tx.tokenId));
    const moved = applyQueuedDex(e.tx, pools.get(key), 0n, 0n);
    pools.set(key, moved.pool);
    balance += moved.lmeowCredit;
  }
  void height;
  return balance;
}

function applyQueuedDex(
  tx: Tx,
  pool: Pool | undefined,
  tokenBal: bigint,
  lp: bigint,
): { pool: Pool | undefined; tokenBal: bigint; lp: bigint; lmeowCredit: bigint } {
  try {
    if (isPoolLiquidity(tx)) {
      const add = quoteAdd(pool, tx.amount, tx.tokenAmount);
      return {
        pool: poolAfterAdd(tx.tokenId, pool, add),
        tokenBal: tokenBal - add.token,
        lp: lp + add.lp,
        lmeowCredit: tx.amount - add.lmeow,
      };
    }
    if (!pool) return { pool, tokenBal, lp, lmeowCredit: 0n };
    if (isSwap(tx)) {
      if (tx.side === 0) {
        const out = quoteSwap(tx.amount, pool.lmeow, pool.token);
        return { pool: poolAfterSwap(pool, 0, tx.amount, out), tokenBal: tokenBal + out, lp, lmeowCredit: 0n };
      }
      const out = quoteSwap(tx.amount, pool.token, pool.lmeow);
      return { pool: poolAfterSwap(pool, 1, tx.amount, out), tokenBal: tokenBal - tx.amount, lp, lmeowCredit: out };
    }
    if (isRemoveLiquidity(tx)) {
      const out = quoteRemove(pool, tx.amount);
      return {
        pool: poolAfterRemove(pool, tx.amount, out),
        tokenBal: tokenBal + out.token,
        lp: lp - tx.amount,
        lmeowCredit: out.lmeow,
      };
    }
  } catch {
    return { pool, tokenBal, lp, lmeowCredit: 0n };
  }
  return { pool, tokenBal, lp, lmeowCredit: 0n };
}

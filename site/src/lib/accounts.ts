// The accounts this browser created. The server keeps no record, so each account is
// remembered here as its address plus the clone spec that produces it; the spec goes back to
// the server with every request about an undeployed account, which re-derives the address
// from it before trusting it.

import type { CloneSpec } from "./api";

export interface StoredAccount {
  address: string;
  /** The pkRoot of the post-quantum key that owns it. */
  owner: string;
  clone: CloneSpec;
  created: string;
  /** The network and factory it was made on. Entries without them predate bogota-devnet-2. */
  chainId?: number;
  factory?: string;
}

/** The deployment this page talks to, stamped on every account it remembers. */
let network: { chainId: number; factory: string } | null = null;
export function setStoredNetwork(chainId: number, factory: string): void {
  network = { chainId, factory };
}

/**
 * Whether a remembered account belongs to the deployment the server now serves. Accounts from
 * an earlier network or factory stay in storage but are not shown: the server cannot read them,
 * and their keys may no longer exist.
 */
export const onCurrentNetwork = (a: StoredAccount, chainId: number, factory: string): boolean =>
  a.chainId === chainId && a.factory?.toLowerCase() === factory.toLowerCase();

const STORE = "erc8286-accounts";
const listeners = new Set<() => void>();
let cache: StoredAccount[] | null = null;

function read(): StoredAccount[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(STORE);
    // Wallet-owned accounts came from an earlier version of the playground, which no longer signs for them.
    cache = raw ? (JSON.parse(raw) as (StoredAccount & { signer?: string })[]).filter((a) => a.signer !== "wallet") : [];
  } catch {
    cache = [];
  }
  return cache;
}

function write(xs: StoredAccount[]): void {
  cache = xs;
  try {
    localStorage.setItem(STORE, JSON.stringify(xs));
  } catch {
    // no storage: the list lasts for this page load only
  }
  listeners.forEach((l) => l());
}

export const storedAccounts = (): StoredAccount[] => read();
export const onStoredAccountsChanged = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function rememberAccount(a: Omit<StoredAccount, "created" | "chainId" | "factory">): void {
  const here = (x: StoredAccount) => x.address === a.address && (!network || onCurrentNetwork(x, network.chainId, network.factory));
  if (read().some(here)) return;
  // The same address on another deployment is a different account; this one replaces it.
  write([{ ...a, created: new Date().toISOString(), ...network }, ...read().filter((x) => x.address !== a.address)]);
}

export function forgetAccount(address: string): void {
  write(read().filter((x) => x.address !== address));
}

/** Query string for /api/pg/account: the address and, for an undeployed account, its clone spec. */
export function accountQuery(address: string, clone: CloneSpec | null | undefined): string {
  const q = new URLSearchParams({ address });
  if (clone) {
    q.set("implementation", clone.implementation);
    q.set("args", clone.args);
    q.set("salt", clone.salt);
  }
  return q.toString();
}

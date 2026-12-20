export interface QuotaSummaryProviderInput {
  id: string;
  name: string;
  baseUrl?: string;
  enabled: boolean;
  accountGroup?: string;
  usdToCnyRate?: number;
  lastQuota?: {
    source: string;
    fetchedAt: string;
    unlimited: boolean;
    quotaScope?: 'account' | 'key';
    remainingUsd?: number;
    remainingCny?: number;
    error?: string;
  };
}

export interface SharedWalletPeerInfo {
  walletId: string;
  peerIds: string[];
  peerNames: string[];
  isPrimary: boolean;
}

export interface QuotaTotalsSummary {
  totalRemainingUsd: number;
  totalRemainingCny: number;
  walletCount: number;
  providerCount: number;
  dedupedCount: number;
  unlimitedCount: number;
  sharedPeersByProviderId: Record<string, SharedWalletPeerInfo>;
}

export function extractOriginSafe(baseUrl?: string): string {
  const raw = (baseUrl ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase().replace(/\/+$/, '');
  }
}

function isSameAutoWallet(
  a: { rem: number; scope?: 'account' | 'key' },
  b: { rem: number; scope?: 'account' | 'key' },
): boolean {
  const diff = Math.abs(a.rem - b.rem);
  if (diff <= 0.01) return true;
  if (a.scope === 'account' && b.scope === 'account') {
    const tol = Math.max(5, Math.max(a.rem, b.rem) * 0.05);
    return diff <= tol;
  }
  return false;
}

function pickLatestMember(members: QuotaSummaryProviderInput[]): QuotaSummaryProviderInput {
  let best = members[0];
  let bestTs = Date.parse(best.lastQuota?.fetchedAt ?? '') || 0;
  for (let i = 1; i < members.length; i++) {
    const cur = members[i];
    const curStr = cur.lastQuota?.fetchedAt ?? '';
    const bestStr = best.lastQuota?.fetchedAt ?? '';
    const curTs = Date.parse(curStr) || 0;
    if (curTs > bestTs || (curTs === bestTs && curStr > bestStr)) {
      best = cur;
      bestTs = curTs;
    }
  }
  return best;
}

/**
 * Summarize remaining quotas across enabled providers while deduplicating
 * shared account wallets (e.g. multiple API-key groups on the same relay account).
 */
export function summarizeSharedQuotas(providers: QuotaSummaryProviderInput[]): QuotaTotalsSummary {
  const enabled = providers.filter((p) => p.enabled);
  const unlimitedCount = enabled.filter((p) => p.lastQuota && !p.lastQuota.error && p.lastQuota.unlimited).length;
  const known = enabled.filter(
    (p) => p.lastQuota && !p.lastQuota.error && !p.lastQuota.unlimited && p.lastQuota.remainingUsd !== undefined,
  );

  const explicitBuckets = new Map<string, QuotaSummaryProviderInput[]>();
  const autoBuckets = new Map<string, QuotaSummaryProviderInput[]>();

  for (const p of known) {
    const explicit = p.accountGroup?.trim();
    if (explicit) {
      const key = `explicit:${explicit.toLowerCase()}`;
      const arr = explicitBuckets.get(key) ?? [];
      arr.push(p);
      explicitBuckets.set(key, arr);
    } else {
      const key = `auto:${extractOriginSafe(p.baseUrl)}|${p.lastQuota!.source}`;
      const arr = autoBuckets.get(key) ?? [];
      arr.push(p);
      autoBuckets.set(key, arr);
    }
  }

  const clusters: Array<{ walletId: string; members: QuotaSummaryProviderInput[] }> = [];

  for (const [walletId, members] of explicitBuckets.entries()) {
    clusters.push({ walletId, members });
  }

  for (const [bucketKey, members] of autoBuckets.entries()) {
    const sorted = [...members].sort(
      (a, b) => (a.lastQuota!.remainingUsd ?? 0) - (b.lastQuota!.remainingUsd ?? 0),
    );
    let currentCluster: QuotaSummaryProviderInput[] = [];
    let clusterIdx = 0;

    for (const item of sorted) {
      if (currentCluster.length === 0) {
        currentCluster = [item];
        continue;
      }
      const anchor = currentCluster[0];
      const same = isSameAutoWallet(
        { rem: anchor.lastQuota!.remainingUsd ?? 0, scope: anchor.lastQuota?.quotaScope },
        { rem: item.lastQuota!.remainingUsd ?? 0, scope: item.lastQuota?.quotaScope },
      );
      if (same) {
        currentCluster.push(item);
      } else {
        clusters.push({ walletId: `${bucketKey}#${clusterIdx++}`, members: currentCluster });
        currentCluster = [item];
      }
    }
    if (currentCluster.length > 0) {
      clusters.push({ walletId: `${bucketKey}#${clusterIdx}`, members: currentCluster });
    }
  }

  let totalRemainingUsd = 0;
  let totalRemainingCny = 0;
  const sharedPeersByProviderId: Record<string, SharedWalletPeerInfo> = {};

  for (const cluster of clusters) {
    const rep = pickLatestMember(cluster.members);
    const remUsd = rep.lastQuota?.remainingUsd ?? 0;
    const remCny = rep.lastQuota?.remainingCny ?? remUsd * (rep.usdToCnyRate ?? 7.2);
    totalRemainingUsd += remUsd;
    totalRemainingCny += remCny;

    if (cluster.members.length > 1) {
      for (const m of cluster.members) {
        const peers = cluster.members.filter((other) => other.id !== m.id);
        sharedPeersByProviderId[m.id] = {
          walletId: cluster.walletId,
          peerIds: peers.map((p) => p.id),
          peerNames: peers.map((p) => p.name),
          isPrimary: m.id === rep.id,
        };
      }
    }
  }

  return {
    totalRemainingUsd,
    totalRemainingCny,
    walletCount: clusters.length,
    providerCount: known.length,
    dedupedCount: Math.max(0, known.length - clusters.length),
    unlimitedCount,
    sharedPeersByProviderId,
  };
}

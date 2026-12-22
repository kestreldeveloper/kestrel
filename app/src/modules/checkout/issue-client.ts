import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { orders } from '../../db/schema';
import { ip48WindowId, ipWindowId, orgHasPaid } from '../fraud/velocity';
import type { IssueClient } from '../provider';

/** True when a payment from this wallet landed and was not refunded. A public quote names the wallet, it proves nothing. */
async function walletHasPaid(wallet: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.payerAddress, wallet.toLowerCase()),
        isNotNull(orders.landedAt),
        ne(orders.status, 'refunded'),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Who asks for a card, for the Provider's cards-per-day limit: networks as in fraud/velocity.ts (hashed). */
export async function issueClient(p: {
  buyer: string;
  ip: string | null;
  orgId: string | null;
}): Promise<IssueClient> {
  return {
    net: ipWindowId(p.ip),
    net48: ip48WindowId(p.ip),
    paidOrg: p.orgId && (await orgHasPaid(p.orgId)) ? p.orgId : null,
    paidBefore: () => walletHasPaid(p.buyer),
  };
}

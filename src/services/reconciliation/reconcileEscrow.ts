import {PrismaClient} from "@/generated/prisma/client";
import {WalletAPIClient} from "@chauffagistes/cmn";
import {escrowUserId} from "@/services/payouts/escrow";
import {CURRENCY} from "@/services/bets/baseBet";
import {logger} from "@/lib/logger";

const walletClient = new WalletAPIClient(process.env.COINS_API_URL!, process.env.COINS_API_KEY!);

const RECENT_BATTLES_LIMIT = 50;

export type EscrowDrift = {battleId: string; escrowBalance: number};

/**
 * Vérifie, pour les batailles réglées les plus récentes dont l'outbox est
 * entièrement traitée (plus aucune ligne 'pending'), que leur compte escrow
 * est bien retombé à zéro. Hors du chemin critique : ne bloque rien, ne
 * corrige rien, se contente de signaler une dérive pour investigation
 * manuelle — le settlement lui-même reste la source de vérité.
 *
 * Se limite volontairement à une fenêtre glissante des dernières batailles
 * réglées plutôt que de tout revérifier indéfiniment : une bataille dont
 * l'escrow a déjà été vérifié à zéro, et dont l'outbox est terminale, ne
 * peut plus dériver toute seule.
 */
export async function reconcileEscrowBalances(db: PrismaClient): Promise<EscrowDrift[]> {
  const settlements = await db.battleSettlement.findMany({
    orderBy: {settledAt: "desc"},
    take: RECENT_BATTLES_LIMIT,
    select: {battleId: true, forfeited: true},
  });

  const drifted: EscrowDrift[] = [];

  for (const {battleId, forfeited} of settlements) {
    const stillPending = await db.payoutOutbox.count({
      where: {battleId, status: "pending"},
    });
    if (stillPending > 0) continue; // pas encore entièrement dispatché, trop tôt pour juger

    const balance = await walletClient.getSystemAccountBalance(escrowUserId(battleId), CURRENCY);
    // Les parts non versées aux comptes supprimés restent en escrow. Celle d'une
    // ligne annulée peut ne pas y être, si le wallet l'avait traitée avant.
    const cancelled = await db.payoutOutbox.aggregate({
      where: {battleId, status: "cancelled"},
      _sum: {amount: true},
    });
    if (balance < 0 || balance > Number(forfeited) + Number(cancelled._sum.amount ?? 0)) {
      logger.error(`[reconciliation] escrow:battle:${battleId} vaut un solde inattendu : ${balance}`);
      drifted.push({battleId, escrowBalance: balance});
    }
  }

  return drifted;
}

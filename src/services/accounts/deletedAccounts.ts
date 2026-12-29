import {Prisma, PrismaClient} from "@/generated/prisma/client";
import {parseBetDebitKey} from "@/services/payouts/idempotencyKeys";

/**
 * Suppression de compte : les paris sont conservés (les retirer fausserait le
 * pot des autres joueurs), seuls les mouvements vers ou depuis le compte sont
 * abandonnés.
 *
 * Concurrence : toute transaction qui écrit un pari ou une ligne payout_outbox
 * prend le verrou partagé avant de lire deleted_account, et l'enregistrement
 * d'une suppression prend le verrou exclusif. Une écriture est donc soit
 * committée avant la suppression (et annulée par elle), soit la voit.
 */

/** Espace à deux clés : disjoint des verrous `hashtext(...)` à une clé. */
const LOCK_NAMESPACE = 1_128_681;

export async function lockAccountDeletionsShared(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${LOCK_NAMESPACE}::int, 0)`;
}

export async function isAccountDeleted(
  db: Prisma.TransactionClient,
  userId: bigint | number,
): Promise<boolean> {
  return (await db.deletedAccount.findUnique({where: {userId}})) !== null;
}

/**
 * Passe en `cancelled` les lignes outbox non payées qui correspondent, et
 * annule (`void`) les paris dont le débit n'aura donc jamais lieu. Les
 * versements `failed`/`dead` sont repris aussi : le wallet a pu refuser le
 * compte avant que la suppression ne soit connue ici.
 */
export async function cancelUnpaidPayouts(
  tx: Prisma.TransactionClient,
  where: {id: bigint} | {userId: bigint},
): Promise<void> {
  const cancelled = await tx.payoutOutbox.updateManyAndReturn({
    where: {
      ...where,
      OR: [
        {status: {in: ["pending", "dead"]}},
        // Un débit refusé a déjà son état définitif, et rien en escrow.
        {status: "failed", direction: {not: "debit_to_escrow"}},
      ],
    },
    data: {status: "cancelled", lastError: "account deleted"},
    select: {direction: true, idempotencyKey: true},
  });

  const betIds = cancelled
    .filter((row) => row.direction === "debit_to_escrow")
    .flatMap((row) => parseBetDebitKey(row.idempotencyKey)?.betId ?? []);

  if (betIds.length > 0) {
    await tx.bet.updateMany({where: {id: {in: betIds}, status: "pending"}, data: {status: "void"}});
  }
}

/**
 * Retire des versements calculés les comptes supprimés et rend le total ainsi
 * abandonné, qui reste en escrow. À appeler sous le verrou partagé.
 */
export async function forfeitDeletedShares(
  tx: Prisma.TransactionClient,
  sharesByUser: Map<bigint, number>[],
): Promise<number> {
  const userIds = [...new Set(sharesByUser.flatMap((shares) => [...shares.keys()]))];
  if (userIds.length === 0) return 0;

  const deleted = await tx.deletedAccount.findMany({where: {userId: {in: userIds}}});

  let forfeited = 0;
  for (const {userId} of deleted) {
    for (const shares of sharesByUser) {
      forfeited += shares.get(userId) ?? 0;
      shares.delete(userId);
    }
  }
  return forfeited;
}

/** Handler de suppression de compte, idempotent et sûr entre réplicas. */
export async function deleteAccount(db: PrismaClient, rawUserId: string): Promise<void> {
  if (!/^[1-9]\d*$/.test(rawUserId)) throw new Error(`userId invalide : ${rawUserId}`);
  const userId = BigInt(rawUserId);

  // Committé à part : le verrou exclusif bloque tous les paris et règlements,
  // il ne doit pas rester tenu pendant qu'on attend le dispatcher ci-dessous.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, 0)`;
    await tx.deletedAccount.createMany({data: [{userId}], skipDuplicates: true});
  });

  // L'UPDATE attend les lignes verrouillées par un lot en cours de dispatch,
  // puis ne prend que celles restées pending. Timeout supérieur à celui du lot.
  await db.$transaction((tx) => cancelUnpaidPayouts(tx, {userId}), {timeout: 150_000, maxWait: 10_000});

  // Rien d'autre à effacer : la base ne recopie aucun pseudo, y compris dans les
  // colonnes JSON de règlement (indexées par userId).
}

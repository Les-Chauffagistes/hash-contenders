import {createDeletionConsumer} from "@chauffagistes/cmn/deletion";
import type {PrismaClient} from "@/generated/prisma/client";
import {deleteAccount} from "@/services/accounts/deletedAccounts";
import {logger} from "@/lib/logger";

/**
 * Démarre le suivi des suppressions publiées par auth-service. Désactivé tant
 * que AUTH_SERVICE_URL et DELETION_TOKEN ne sont pas tous deux définis.
 * Serveur uniquement : le token ne doit pas rejoindre public/config.js.
 */
export function startDeletionConsumer(db: PrismaClient): {stop: () => void} | null {
  const authUrl = process.env.AUTH_SERVICE_URL;
  const token = process.env.DELETION_TOKEN;
  if (!authUrl || !token) {
    logger.warn("Suivi des suppressions de compte désactivé (AUTH_SERVICE_URL ou token absent)");
    return null;
  }

  const consumer = createDeletionConsumer({authUrl, token, handler: (userId) => deleteAccount(db, userId)});
  consumer.start();
  return consumer;
}

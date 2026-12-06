import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * Client Prisma « brut », sans les hooks métier.
 * À n'utiliser que dans les hooks eux-mêmes (lifecycle.server.ts) pour éviter
 * les boucles ; partout ailleurs, utiliser `prisma` de `db.server.ts`.
 */
const globalForPrisma = globalThis as unknown as { __sahaPrisma?: PrismaClient };

function createBasePrisma() {
  const adapter = new PrismaPg({
    connectionString: process.env.DATABASE_URL,
  });
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "production" ? ["error"] : ["error", "warn"],
  });
}

export const basePrisma: PrismaClient = globalForPrisma.__sahaPrisma ?? createBasePrisma();

globalForPrisma.__sahaPrisma = basePrisma;

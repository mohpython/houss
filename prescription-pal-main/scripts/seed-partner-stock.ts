/**
 * Remplit le stock de TOUTES les pharmacies partenaires approuvées avec le
 * catalogue complet de médicaments (idempotent, sans écraser les lignes
 * existantes). À lancer après un import catalogue ou pour rattraper des
 * pharmacies approuvées avant l'automatisation.
 *
 *   npm run stock:partners
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const PRICE_BY_FORM: Record<string, number[]> = {
  cp: [250, 500, 750, 1000, 1250, 1500, 1750, 2000],
  "gél": [500, 750, 1000, 1500, 2000, 2500],
  sirop: [1000, 1500, 2000, 2500, 3000, 3500],
  inj: [1000, 1500, 2000, 3000, 4000, 5000],
  sachet: [200, 250, 300, 400, 500],
  creme: [1000, 1500, 2000, 2500, 3000],
  pommade: [1000, 1500, 2000, 2500],
  gel: [1000, 1500, 2000, 2500, 3000],
  suppo: [500, 750, 1000, 1500],
  collyre: [1500, 2000, 2500, 3000, 4000],
  spray: [1500, 2000, 3000, 4000],
  inhalateur: [2000, 3000, 4000, 5000],
  solution: [500, 1000, 1500, 2500],
  shampooing: [1000, 1500, 2000],
};
const DEFAULT_PRICES = [500, 1000, 1500];

function seeded(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

async function main() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  const pharmacies = await prisma.pharmacies.findMany({
    where: { status: "approved" },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  const medicines = await prisma.medicines.findMany({
    select: { id: true, form: true },
    orderBy: { normalized_name: "asc" },
  });

  console.log(`Catalogue : ${medicines.length} médicaments.`);
  console.log(`Pharmacies partenaires (approuvées) : ${pharmacies.length}.`);

  for (const pharmacy of pharmacies) {
    const existing = await prisma.inventory.findMany({
      where: { pharmacy_id: pharmacy.id },
      select: { medicine_id: true },
    });
    const owned = new Set(existing.map((row) => row.medicine_id));
    const rows: Array<{
      pharmacy_id: string;
      medicine_id: string;
      stock_qty: number;
      price: number;
    }> = [];

    for (const med of medicines) {
      if (owned.has(med.id)) continue;
      const hash = seeded(med.id);
      const r = hash % 100;
      const stock = r < 8 ? 0 : r < 18 ? 1 + (hash % 5) : 6 + (hash % 115);
      const prices = PRICE_BY_FORM[med.form ?? ""] ?? DEFAULT_PRICES;
      rows.push({
        pharmacy_id: pharmacy.id,
        medicine_id: med.id,
        stock_qty: stock,
        price: prices[hash % prices.length],
      });
    }

    for (let i = 0; i < rows.length; i += 500) {
      await prisma.inventory.createMany({
        data: rows.slice(i, i + 500),
        skipDuplicates: true,
      });
    }

    const total = await prisma.inventory.count({ where: { pharmacy_id: pharmacy.id } });
    const inStock = await prisma.inventory.count({
      where: { pharmacy_id: pharmacy.id, stock_qty: { gt: 0 } },
    });
    console.log(
      `- ${pharmacy.name}: +${rows.length} ajoutés, total ${total}, en stock ${inStock}, rupture ${total - inStock}`,
    );
  }

  await prisma.$disconnect();
}

void main();

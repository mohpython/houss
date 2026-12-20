/**
 * Remplit le stock de TOUTES les pharmacies partenaires approuvées avec le
 * catalogue complet (médicaments + consommables M&L). Idempotent : ajoute les
 * lignes manquantes et remet en stock les lignes en rupture, sans écraser les
 * prix ni les quantités déjà positives.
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
  consommable: [150, 250, 500, 750, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7000, 12000],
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

/** Stock toujours positif (stock bas possible, jamais de rupture). */
function stockFor(medicineId: string): number {
  const hash = seeded(medicineId);
  const r = hash % 100;
  return r < 12 ? 1 + (hash % 5) : 6 + (hash % 115);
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

  console.log(`Catalogue : ${medicines.length} produits.`);
  console.log(`Pharmacies partenaires (approuvées) : ${pharmacies.length}.`);

  for (const pharmacy of pharmacies) {
    const existing = await prisma.inventory.findMany({
      where: { pharmacy_id: pharmacy.id },
      select: { medicine_id: true, stock_qty: true },
    });
    const existingQty = new Map(existing.map((row) => [row.medicine_id, row.stock_qty]));
    const rows: Array<{
      pharmacy_id: string;
      medicine_id: string;
      stock_qty: number;
      price: number;
    }> = [];
    const restock: string[] = [];

    for (const med of medicines) {
      if (existingQty.has(med.id)) {
        if ((existingQty.get(med.id) ?? 0) <= 0) restock.push(med.id);
        continue;
      }
      const hash = seeded(med.id);
      const prices = PRICE_BY_FORM[med.form ?? ""] ?? DEFAULT_PRICES;
      rows.push({
        pharmacy_id: pharmacy.id,
        medicine_id: med.id,
        stock_qty: stockFor(med.id),
        price: prices[hash % prices.length],
      });
    }

    for (let i = 0; i < rows.length; i += 500) {
      await prisma.inventory.createMany({
        data: rows.slice(i, i + 500),
        skipDuplicates: true,
      });
    }

    // Remet en stock les lignes existantes en rupture, sans changer le prix.
    for (const medicineId of restock) {
      await prisma.inventory.update({
        where: {
          pharmacy_id_medicine_id: { pharmacy_id: pharmacy.id, medicine_id: medicineId },
        },
        data: { stock_qty: stockFor(medicineId) },
      });
    }

    const total = await prisma.inventory.count({ where: { pharmacy_id: pharmacy.id } });
    const inStock = await prisma.inventory.count({
      where: { pharmacy_id: pharmacy.id, stock_qty: { gt: 0 } },
    });
    console.log(
      `- ${pharmacy.name}: +${rows.length} ajoutés, ${restock.length} remis en stock, total ${total}, en stock ${inStock}, rupture ${total - inStock}`,
    );
  }

  await prisma.$disconnect();
}

void main();

/**
 * Stock initial des pharmacies partenaires, côté serveur uniquement.
 *
 * Dès qu'une pharmacie est approuvée (partenaire), tout le catalogue
 * `medicines` est ajouté à son inventaire avec un stock et un prix FCFA
 * déterministes. Les lignes déjà présentes ne sont jamais écrasées : le
 * pharmacien reste propriétaire de ses quantités et de ses prix.
 *
 * La fonction est idempotente : elle peut être appelée à nouveau sans créer
 * de doublons (constraint unique pharmacy_id + medicine_id).
 */
import { prisma } from "./db.server";

/** Prix FCFA crédibles par forme (arrondis à 50). */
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

/** Hash stable à partir de l'identifiant : même stock d'une exécution à l'autre. */
function seeded(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export type PartnerStockResult = {
  pharmacyName: string;
  added: number;
  total: number;
};

export async function seedPartnerStock(pharmacyId: string): Promise<PartnerStockResult> {
  const pharmacy = await prisma.pharmacies.findUnique({
    where: { id: pharmacyId },
    select: { id: true, name: true },
  });
  if (!pharmacy) throw new Error("Pharmacie introuvable");

  const [medicines, existing] = await Promise.all([
    prisma.medicines.findMany({
      select: { id: true, form: true },
      orderBy: { normalized_name: "asc" },
    }),
    prisma.inventory.findMany({
      where: { pharmacy_id: pharmacyId },
      select: { medicine_id: true },
    }),
  ]);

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
    // Quelques ruptures et faibles stocks pour rester réaliste, mais la
    // majorité des médicaments est disponible immédiatement.
    const stock = r < 8 ? 0 : r < 18 ? 1 + (hash % 5) : 6 + (hash % 115);
    const prices = PRICE_BY_FORM[med.form ?? ""] ?? DEFAULT_PRICES;
    rows.push({
      pharmacy_id: pharmacyId,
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

  return {
    pharmacyName: pharmacy.name,
    added: rows.length,
    total: owned.size + rows.length,
  };
}

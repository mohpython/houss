/**
 * Stock initial des pharmacies partenaires, côté serveur uniquement.
 *
 * Dès qu'une pharmacie est approuvée (partenaire), tout le catalogue
 * `medicines` est ajouté à son inventaire avec un stock et un prix FCFA
 * déterministes. Les lignes déjà présentes ne sont jamais écrasées (prix et
 * quantités du pharmacien conservés) SAUF celles en rupture (stock_qty <= 0) :
 * elles sont remises en stock pour qu'aucun produit du catalogue ne reste
 * indisponible chez une pharmacie partenaire.
 *
 * La fonction est idempotente : elle peut être appelée à nouveau sans créer
 * de doublons (contrainte unique pharmacy_id + medicine_id).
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
  consommable: [150, 250, 500, 750, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7000, 12000],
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

/** Stock toujours positif (stock bas possible, jamais de rupture). */
function stockFor(medicineId: string): number {
  const hash = seeded(medicineId);
  const r = hash % 100;
  return r < 12 ? 1 + (hash % 5) : 6 + (hash % 115);
}

export type PartnerStockResult = {
  pharmacyName: string;
  added: number;
  restocked: number;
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
      select: { medicine_id: true, stock_qty: true },
    }),
  ]);

  const existingQty = new Map(existing.map((row) => [row.medicine_id, row.stock_qty]));
  const rows: Array<{
    pharmacy_id: string;
    medicine_id: string;
    stock_qty: number;
    price: number;
  }> = [];
  const restockIds: string[] = [];

  for (const med of medicines) {
    if (existingQty.has(med.id)) {
      if ((existingQty.get(med.id) ?? 0) <= 0) restockIds.push(med.id);
      continue;
    }
    const hash = seeded(med.id);
    const prices = PRICE_BY_FORM[med.form ?? ""] ?? DEFAULT_PRICES;
    rows.push({
      pharmacy_id: pharmacyId,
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

  // Remet en stock les lignes existantes en rupture, sans toucher au prix.
  for (const medicineId of restockIds) {
    await prisma.inventory.update({
      where: {
        pharmacy_id_medicine_id: { pharmacy_id: pharmacyId, medicine_id: medicineId },
      },
      data: { stock_qty: stockFor(medicineId) },
    });
  }

  return {
    pharmacyName: pharmacy.name,
    added: rows.length,
    restocked: restockIds.length,
    total: existing.length + rows.length,
  };
}

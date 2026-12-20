/**
 * Single, deterministic medicine ↔ stock matching engine — server only.
 * Used by pharmacy search, automatic routing, reservation pricing, OTC and the
 * WhatsApp bot so that the same prescription always yields the same result.
 */
import { prisma } from "@/server/db.server";

/** Words that describe a form / packaging, never the product itself. */
const NOISE = new Set([
  "cp",
  "cps",
  "comp",
  "comprime",
  "comprimes",
  "co",
  "tab",
  "tabs",
  "tablet",
  "tablets",
  "gelule",
  "gelules",
  "gel",
  "capsule",
  "capsules",
  "caps",
  "sirop",
  "syrup",
  "sol",
  "solution",
  "susp",
  "suspension",
  "buv",
  "buvable",
  "inj",
  "injectable",
  "amp",
  "ampoule",
  "ampoules",
  "fl",
  "flacon",
  "flacons",
  "tube",
  "tubes",
  "creme",
  "cream",
  "pommade",
  "collyre",
  "gouttes",
  "drops",
  "sachet",
  "sachets",
  "pl",
  "plaquette",
  "plaquettes",
  "bte",
  "boite",
  "boites",
  "box",
  "dermique",
  "sterile",
  "steriles",
  "enfant",
  "enfants",
  "adulte",
  "adultes",
  "nourrisson",
  "forte",
  "fort",
  "simple",
  "retard",
  "lp",
  "eff",
  "effervescent",
  "sec",
  "ovule",
  "ovules",
  "poudre",
  "spray",
  "patch",
  "unite",
  "unites",
  "de",
  "du",
  "des",
  "le",
  "la",
  "les",
  "et",
  "x",
  "b",
  "p",
  "t",
  "n",
  "pcs",
  "pieces",
]);

const UNIT_RE =
  /^\d+([.,]\d+)?(mg|g|gr|kg|ml|l|cl|mcg|µg|ug|ui|iu|%|cc|mmol|meq)(\/\d*([.,]\d+)?(mg|g|ml|l|kg)?)?$/;
const PACK_RE = /^(b|p|bt|bte|t)\/?\d+[a-z]*$/;
const DIM_RE = /^\d+x\d+$/;

/**
 * Abréviations manuscrites / raccourcis fréquents (Mali, France) → mot complet.
 * « DOLI », « doli » et « Doliprane » sont le même médicament : peu importe la
 * casse, les accents ou la troncature. Les alias ne s'appliquent qu'à des mots
 * entiers déjà nettoyés (jamais à un nom de marque complet).
 */
const ALIAS_EXPANSIONS: Record<string, string> = {
  para: "paracetamol",
  parac: "paracetamol",
  paracet: "paracetamol",
  paracetam: "paracetamol",
  doli: "doliprane",
  dolip: "doliprane",
  effer: "efferalgan",
  efferal: "efferalgan",
  amox: "amoxicilline",
  amoxi: "amoxicilline",
  amoxy: "amoxicilline",
  amoxil: "amoxicilline",
  amoxisel: "amoxicilline",
  amoxis: "amoxicilline",
  clav: "clavulanique",
  ibu: "ibuprofene",
  ibup: "ibuprofene",
  ibupro: "ibuprofene",
  cipro: "ciprofloxacine",
  ciprox: "ciprofloxacine",
  ciflox: "ciprofloxacine",
  genta: "gentamicine",
  gentam: "gentamicine",
  tobra: "tobramycine",
  tobram: "tobramycine",
  metro: "metronidazole",
  flagyl: "metronidazole",
  doxy: "doxycycline",
  vibra: "doxycycline",
  azithro: "azithromycine",
  zithro: "azithromycine",
  ceftri: "ceftriaxone",
  cefta: "ceftriaxone",
  roceph: "ceftriaxone",
  ampi: "ampicilline",
  ampecy: "ampicilline",
  cloxa: "cloxacilline",
  orbenin: "cloxacilline",
  erythro: "erythromycine",
  cotrim: "cotrimoxazole",
  bactrim: "cotrimoxazole",
  omep: "omeprazole",
  mopral: "omeprazole",
  artem: "artemether",
  quini: "quinine",
  vit: "vitamine",
  vita: "vitamine",
  fol: "folique",
};

/** Bloc d'aide au prompt IA : même médicament quelle que soit la casse/abrév. */
export const ABBREVIATION_HINT = Object.entries(ALIAS_EXPANSIONS)
  .map(([short, full]) => `${short} = ${full}`)
  .join(", ");

function expandAlias(token: string): string {
  return ALIAS_EXPANSIONS[token] ?? token;
}

/** Dose numérique comparée en unités compatibles (g → mg, µg → mg). */
function parseDose(raw: string | null | undefined): { value: number; unit: string } | null {
  const m = /(\d+(?:[.,]\d+)?)\s*(mg|g|gr|mcg|µg|ug|ml|ui|iu|%)/i.exec(raw ?? "");
  if (!m) return null;
  let value = Number(m[1]!.replace(",", "."));
  const unit = m[2]!.toLowerCase();
  if (unit === "g" || unit === "gr") {
    value *= 1000;
    return { value, unit: "mg" };
  }
  if (unit === "mcg" || unit === "µg" || unit === "ug") {
    return { value: value / 1000, unit: "mg" };
  }
  return { value, unit: unit === "iu" ? "ui" : unit };
}

/** Bonus si le dosage correspond, léger malus s'il diffère (sans exclure). */
function strengthAdjust(
  itemStrength: string | null | undefined,
  candStrength: string | null | undefined,
): number {
  const a = parseDose(itemStrength);
  const b = parseDose(candStrength);
  if (!a || !b) return 0;
  if (a.unit !== b.unit) return 0;
  return Math.abs(a.value - b.value) < 1e-6 ? 6 : -12;
}

function fold(s: string) {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9%µ/x]+/g, " ")
    .replace(/(\d)\s*x\s*(\d)/g, "$1x$2")
    .replace(/(\d+)\s*(mg|g|ml|mcg|ui|%|cc)\b/g, "$1$2")
    .trim();
}

function stem(t: string) {
  return t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t;
}

export type NormalizedName = {
  /** Meaningful tokens, in order (brand / generic words + size like 40x40). */
  tokens: string[];
  /** First meaningful word — usually the brand or the generic name. */
  core: string;
  /** Size / dimension token when present (e.g. "40x40"). */
  dim: string | null;
  /** Joined normalized string. */
  text: string;
};

export function normalizeMedName(raw: string | null | undefined): NormalizedName {
  const folded = fold(raw ?? "");
  const tokens: string[] = [];
  let dim: string | null = null;
  for (const t0 of folded.split(/\s+/)) {
    const t = t0.replace(/^\/+|\/+$/g, "");
    if (!t) continue;
    if (DIM_RE.test(t)) {
      dim = dim ?? t;
      tokens.push(t);
      continue;
    }
    if (/^\d+([.,]\d+)?$/.test(t)) continue;
    if (UNIT_RE.test(t) || PACK_RE.test(t)) continue;
    if (t.length < 2) continue;
    const s = stem(t);
    if (NOISE.has(s) || NOISE.has(t)) continue;
    // « doli », « para », « amox »… deviennent leur nom complet : la casse et
    // les raccourcis ne créent plus de faux « médicament introuvable ».
    tokens.push(expandAlias(s));
  }
  const words = tokens.filter((t) => !DIM_RE.test(t));
  const core = words[0] ?? tokens[0] ?? folded.split(/\s+/)[0] ?? "";
  return { tokens, core, dim, text: tokens.join(" ") };
}

function bigrams(s: string) {
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** Sørensen–Dice similarity on character bigrams (0..1). */
export function diceSimilarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.length === 0 || B.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const g of A) counts.set(g, (counts.get(g) ?? 0) + 1);
  let hits = 0;
  for (const g of B) {
    const c = counts.get(g) ?? 0;
    if (c > 0) {
      hits++;
      counts.set(g, c - 1);
    }
  }
  return (2 * hits) / (A.length + B.length);
}

/** Minimum score for a candidate to be considered the same medicine. */
export const MATCH_THRESHOLD = 70;

/** Vrai quand l'un est le début de l'autre (abréviation / troncature). */
export function abbrevMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // 4 lettres minimum : « fer » ne doit pas matcher « fervex », mais
  // « doli », « para », « amox », « cipro », « cefta » restent reconnus.
  if (short.length < 4) return false;
  if (!long.startsWith(short)) return false;
  return short.length >= Math.min(6, Math.ceil(long.length * 0.3));
}

/** Chaque mot de `a` commence un mot de `b` (dans un ordre quelconque). */
function tokensPrefixMatch(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return a.every((ta) => b.some((tb) => ta === tb || abbrevMatch(ta, tb)));
}

/**
 * Scores how likely `item` (prescription line) and `cand` (catalog entry)
 * designate the same product. 0..100, deterministic. Insensible à la casse,
 * aux accents, aux pluriels et aux abréviations courantes.
 */
export function scoreNames(item: NormalizedName, cand: NormalizedName): number {
  if (!item.core || !cand.core) return 0;
  // Different explicit sizes (10x10 vs 40x40) are different products.
  if (item.dim && cand.dim && item.dim !== cand.dim) return 0;

  let score = 0;
  if (item.text === cand.text) score = 100;
  else if (item.core === cand.core && item.core.length >= 4) score = 90;
  else if (abbrevMatch(item.core, cand.core) && Math.min(item.core.length, cand.core.length) >= 3)
    score = 86;
  else if (tokensPrefixMatch(item.tokens, cand.tokens)) score = 84;
  else {
    const iw = item.tokens;
    const cw = cand.tokens;
    const allIn = (a: string[], b: string[]) => a.length > 0 && a.every((t) => b.includes(t));
    const joined = (t: string[]) => t.join("");
    if (allIn(iw, cw) || allIn(cw, iw)) score = 80;
    else if (joined(iw) === joined(cw) && joined(iw).length >= 5) score = 88;
    else if (abbrevMatch(joined(iw), joined(cw)) && joined(iw).length >= 3) score = 82;
    else {
      const sim = diceSimilarity(item.core, cand.core);
      if (sim >= 0.72 && Math.min(item.core.length, cand.core.length) >= 5) {
        score = Math.round(55 + sim * 40); // 0.72 → 84 … capped below
        if (score > 88) score = 88;
      }
    }
  }
  if (score === 0) return 0;
  // Penalise catalog rows that carry many extra words (concatenated price-list rows).
  const extra = cand.tokens.length - item.tokens.length;
  if (extra > 2) score -= (extra - 2) * 8;
  return Math.max(0, score);
}

export type CatalogMed = {
  id: string;
  normalized_name: string;
  generic_name?: string | null;
  strength?: string | null;
  form?: string | null;
};

export type InventoryLine = {
  pharmacy_id?: string;
  stock_qty: number | null;
  price: number | null;
  medicines: CatalogMed | null;
};

export type RxItemLike = {
  id: string;
  medicine_name_raw: string;
  normalized_medicine_id?: string | null;
  strength?: string | null;
  quantity?: string | null;
  dosage?: string | null;
  duration?: string | null;
  instructions?: string | null;
};

function bestScore(
  item: NormalizedName,
  med: CatalogMed,
  itemStrength?: string | null,
): number {
  // Un médicament peut être stocké sous sa marque ou son générique : les deux
  // graphies comptent, quelle que soit la casse / l'abréviation de l'IA.
  const s1 = scoreNames(item, normalizeMedName(med.normalized_name));
  const s2 = med.generic_name ? scoreNames(item, normalizeMedName(med.generic_name)) : 0;
  const base = Math.max(s1, s2);
  if (base === 0) return 0;
  return Math.max(0, Math.min(100, base + strengthAdjust(itemStrength, med.strength)));
}

/**
 * Finds the inventory line of ONE pharmacy that best matches a prescription
 * line. Uses the catalog link (`normalized_medicine_id`) first, then the name
 * engine. Ties are broken deterministically (in-stock, shorter name, id).
 */
export function bestInventoryMatch<L extends InventoryLine>(
  item: RxItemLike,
  inventory: L[],
): { line: L; score: number } | null {
  let exactOutOfStock: { line: L; score: number } | null = null;
  if (item.normalized_medicine_id) {
    const exactLines = inventory.filter((l) => l.medicines?.id === item.normalized_medicine_id);
    const inStock = exactLines
      .filter((l) => (l.stock_qty ?? 0) > 0)
      .sort(
        (a, b) =>
          (b.stock_qty ?? 0) - (a.stock_qty ?? 0) ||
          (a.medicines?.normalized_name.length ?? 0) -
            (b.medicines?.normalized_name.length ?? 0),
      )[0];
    if (inStock) return { line: inStock, score: 100 };
    // Lien catalogue exact mais stock 0 : on garde la ligne comme dernier
    // recours et on cherche quand même une autre graphie du même produit en
    // stock (catalogue dupliqué « DOLIPRANE » / « doliprane 500mg »).
    if (exactLines[0]) exactOutOfStock = { line: exactLines[0], score: 100 };
  }
  const n = normalizeMedName(item.medicine_name_raw);
  let best: { line: L; score: number } | null = null;
  for (const line of inventory) {
    if (!line.medicines) continue;
    const score = bestScore(n, line.medicines, item.strength);
    if (score < MATCH_THRESHOLD) continue;
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        (line.stock_qty ?? 0) > 0 !== (best.line.stock_qty ?? 0) > 0 &&
        (line.stock_qty ?? 0) > 0) ||
      (score === best.score &&
        (line.stock_qty ?? 0) > 0 === (best.line.stock_qty ?? 0) > 0 &&
        (line.medicines.normalized_name.length < best.line.medicines!.normalized_name.length ||
          (line.medicines.normalized_name.length === best.line.medicines!.normalized_name.length &&
            line.medicines.id < best.line.medicines!.id)))
    ) {
      best = { line, score };
    }
  }
  // Une correspondance par le nom et en stock vaut mieux qu'un ancien lien
  // catalogue épuisé : évite « médicament absent » alors qu'il est en rayon.
  if (best && (best.line.stock_qty ?? 0) > 0) return best;
  return best ?? exactOutOfStock;
}

export type ItemAvailability = {
  itemId: string;
  /** Nom à afficher : version canonique du catalogue quand la correspondance est confiante. */
  name: string;
  available: boolean;
  price: number | null;
  medicineId: string | null;
  /** Quantité prescrite pour la ligne (0 quand le médicament n'est pas disponible). */
  quantity: number;
  /** Force / dosage lisible, issue du catalogue ou de l'ordonnance. */
  strength: string | null;
};

/** Availability of every prescription line inside one pharmacy's inventory. */
export function matchItemsToInventory<L extends InventoryLine>(
  items: RxItemLike[],
  inventory: L[],
): ItemAvailability[] {
  return items.map((it) => {
    const hit = bestInventoryMatch(it, inventory);
    const available = !!hit && (hit.line.stock_qty ?? 0) > 0;
    const canonical = hit?.line.medicines
      ? hit.line.medicines.generic_name || hit.line.medicines.normalized_name
      : null;
    return {
      itemId: it.id,
      // Nom canonique (catalogue) quand on a trouvé la ligne de stock : jamais
      // le libellé brut du modèle IA, sinon l'ordonnance peut afficher un nom
      // inventé / mal recopié alors que le médicament est bien en stock.
      name: available ? canonical ?? it.medicine_name_raw : it.medicine_name_raw,
      available,
      price: available ? (hit!.line.price ?? null) : null,
      medicineId: hit?.line.medicines?.id ?? null,
      quantity: available ? parseQuantity(it.quantity) : 0,
      strength: available ? (hit!.line.medicines?.strength ?? it.strength ?? null) : null,
    };
  });
}

/** Best catalog entry for a free-text medicine name (no stock involved). */
export function bestCatalogMatch(
  name: string,
  catalog: CatalogMed[],
  strength?: string | null,
): CatalogMed | null {
  const n = normalizeMedName(name);
  let best: { med: CatalogMed; score: number } | null = null;
  for (const med of catalog) {
    const score = bestScore(n, med, strength);
    if (score < 80) continue;
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        (med.normalized_name.length < best.med.normalized_name.length ||
          (med.normalized_name.length === best.med.normalized_name.length && med.id < best.med.id)))
    ) {
      best = { med, score };
    }
  }
  return best?.med ?? null;
}

/** Casse/accents/espaces : clé canonique d'un nom de médicament en base. */
export function canonicalMedicineName(raw: string | null | undefined): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

/**
 * Retrouve une entrée du catalogue même quand la pharmacie la saisit avec une
 * casse, un accent, un dosage ou un raccourci différent (« doli 500 » vs
 * « Doliprane 500mg »). Évite le faux « ce médicament n'existe pas : seul un
 * administrateur peut l'ajouter » alors qu'il est déjà au catalogue.
 */
export async function findCatalogEntry(
  rawName: string,
  strength?: string | null,
): Promise<CatalogMed | null> {
  const normalized = canonicalMedicineName(rawName);
  if (!normalized) return null;
  const strengthVal = strength?.trim() ?? "";

  const exact = await prisma.medicines.findMany({
    where: {
      normalized_name: { equals: normalized, mode: "insensitive" },
      ...(strengthVal ? { strength: { equals: strengthVal, mode: "insensitive" as const } } : {}),
    },
    select: { id: true, normalized_name: true, generic_name: true, strength: true, form: true },
    take: 5,
  });
  if (exact[0]) return exact[0] as CatalogMed;

  const core = normalizeMedName(rawName).core;
  if (!core || core.length < 3) return null;
  const candidates = await prisma.medicines.findMany({
    where: { normalized_name: { contains: core, mode: "insensitive" } },
    select: { id: true, normalized_name: true, generic_name: true, strength: true, form: true },
    take: 200,
  });
  return bestCatalogMatch(rawName, candidates as CatalogMed[], strengthVal);
}

/** Loads the whole catalog (a few hundred rows). */
export async function loadCatalog(): Promise<CatalogMed[]> {
  const data = await prisma.medicines.findMany({
    select: { id: true, normalized_name: true, generic_name: true, strength: true, form: true },
    orderBy: { normalized_name: "asc" },
    take: 2000,
  });
  return data as CatalogMed[];
}

/** Quantité prescrite pour une ligne (défaut 1 ; « 3 pl » → 3, « 2 cp » → 2). */
export function parseQuantity(q?: string | null): number {
  const n = parseFloat(`${q ?? ""}`.replace(/[^0-9.,]/g, "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 1;
}

/**
 * Links every line of a prescription to a catalog medicine once and for all,
 * so later searches are stable regardless of AI wording variations.
 *
 * `learn` (extraction uniquement) mémorise la paire « libellé lu → nom exact du
 * catalogue » : le prompt des prochaines ordonnances connaîtra l'abréviation.
 */
export async function linkPrescriptionItemsToCatalog(
  prescriptionId: string,
  opts?: { learn?: boolean },
): Promise<number> {
  const items = await prisma.prescription_items.findMany({
    where: { prescription_id: prescriptionId },
    select: { id: true, medicine_name_raw: true, strength: true },
  });
  if (items.length === 0) return 0;
  const catalog = await loadCatalog();
  const learning = opts?.learn
    ? await import("./rx-learning.server").catch(() => null)
    : null;
  let linked = 0;
  for (const it of items) {
    const med = bestCatalogMatch(it.medicine_name_raw, catalog, it.strength);
    await prisma.prescription_items.update({
      where: { id: it.id },
      data: { normalized_medicine_id: med?.id ?? null },
    });
    if (!med) continue;
    linked++;
    if (learning) {
      const canonical = med.generic_name || med.normalized_name;
      if (learning.learningKey(it.medicine_name_raw) !== learning.learningKey(canonical)) {
        await learning.recordMedicineCorrection({
          raw: it.medicine_name_raw,
          corrected: canonical,
          source: "catalog",
        });
      }
    }
  }
  return linked;
}

/** Short, deduplicated catalog name list to help the AI spell names consistently. */
export function catalogHint(catalog: CatalogMed[], max = 400): string {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const m of catalog) {
    // Les consommables (gaze, seringues...) sont dans le stock des pharmacies
    // mais ne servent jamais à reconnaître un médicament d'ordonnance.
    if (m.form === "consommable") continue;
    // Marque ET générique : le modèle peut écrire l'un ou l'autre, la
    // correspondance stock accepte les deux (insensible à la casse).
    for (const raw of [m.normalized_name, m.generic_name]) {
      const core = normalizeMedName(raw ?? "").core;
      if (!core || seen.has(core)) continue;
      seen.add(core);
      names.push(core);
      if (names.length >= max) return names.join(", ");
    }
  }
  return names.join(", ");
}

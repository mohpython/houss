/**
 * Core prescription extraction — server only.
 * Shared by the web app (authenticated server fn) and the WhatsApp bot
 * (server side), so both go through the exact same AI pipeline.
 */
import { z } from "zod";
import { resolveRxDate, rxDateStatus } from "./date-utils";
import { generateText, Output, NoObjectGeneratedError, APICallError } from "ai";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db.server";
import { env } from "@/server/env.server";
import { readObject } from "@/server/storage.server";
import { visionFallbackModel, visionModel } from "@/server/ai.server";
import { toDateOnly } from "@/server/serialize";
import {
  ABBREVIATION_HINT,
  bestCatalogMatch,
  catalogHint,
  linkPrescriptionItemsToCatalog,
  loadCatalog,
  parseQuantity,
  type CatalogMed,
} from "./medicine-match.server";
import {
  applyLearnedCorrections,
  correctionsPromptHint,
  loadLearnedCorrections,
  type LearnedCorrection,
} from "./rx-learning.server";

export const ExtractionSchema = z.object({
  is_prescription: z.boolean(),
  authenticity_score: z.number(),
  rejection_reason: z.string().nullable(),
  patient_name: z.string().nullable(),
  doctor_name: z.string().nullable(),
  hospital: z.string().nullable(),
  prescription_date: z.string().nullable(),
  prescription_date_iso: z.string().nullable(),
  confidence: z.number(),
  unreadable_zones: z.array(z.string()),
  inconsistencies: z.array(z.string()),
  quality_notes: z.string().nullable(),
  medicines: z.array(
    z.object({
      name: z.string(),
      strength: z.string().nullable(),
      quantity: z.string().nullable(),
      dosage: z.string().nullable(),
      duration: z.string().nullable(),
      instructions: z.string().nullable(),
      // Marque explicite du client (croix rouge / X rouge sur la ligne).
      red_cross: z.boolean().nullable(),
    }),
  ),
});

const SYSTEM_PROMPT = `You are a medical prescription analyzer AND authenticity validator. First decide whether the document IS a genuine medical prescription (ordonnance). Then, only if genuine, extract structured data. Return ONLY a JSON object matching EXACTLY this shape (use these exact key names, use null for missing values, no extra keys):

{
  "is_prescription": boolean,             // true only if this is a real medical prescription
  "authenticity_score": number,           // 0-100 confidence that it is a genuine prescription
  "rejection_reason": string | null,      // short reason (in French) if is_prescription is false
  "patient_name": string | null,
  "doctor_name": string | null,
  "hospital": string | null,
  "prescription_date": string | null,        // the date EXACTLY as written on the document (any format, any language)
  "prescription_date_iso": string | null,    // the same date normalized to YYYY-MM-DD, null if no date is visible
  "confidence": number,
  "unreadable_zones": string[],           // short FR labels of illegible areas, e.g. "date en haut à droite", "2e ligne de médicament", "cachet du médecin"
  "inconsistencies": string[],            // short FR notes on anything suspicious: dosage impossible, nom de médecin absent, écritures de polices différentes, ratures, date incohérente
  "quality_notes": string | null,         // short FR note on image quality (flou, reflet, coupé, sombre)
  "medicines": [
    { "name": string, "strength": string | null, "quantity": string | null, "dosage": string | null, "duration": string | null, "instructions": string | null, "red_cross": boolean | null }
  ]
}


Authenticity rules (STRICT):
- A genuine prescription in Mali must contain: a patient name (or "Patient:" field), a date, and a list of medicines with dosages. A doctor identification (name, title Dr., signature, stamp/cachet) is NOT mandatory — many valid local pads do not print the doctor's name. Do NOT lower the authenticity score because the doctor's name is missing.
- Reject (is_prescription=false, authenticity_score<50) if the image is: a random photo, selfie, landscape, receipt, invoice, ID card, shopping list, screenshot of text unrelated to medicine, blank paper, meme, or any document that is clearly NOT a medical prescription.
- Also reject obvious forgeries: mismatched fonts everywhere, digital watermarks like "SAMPLE"/"TEMPLATE"/"FAKE", visible photo-editing artifacts, or medicines that don't exist.
- If unsure but the document plausibly looks like a prescription, set is_prescription=true with a moderate authenticity_score (50-80).
- When is_prescription=false, set medicines to [] and all other extracted fields to null.

KNOWN GENUINE FORMAT — SAHA Santé prescription pad (Mali, très fréquent, TOUJOURS authentique) :
- Carnet pré-imprimé bleu avec logo "SAHA Santé — Votre Santé, Notre Priorité", adresse "Hamdallaye ACI 2000, Bamako - Mali", tél "(+223) 76185950 / 66185950", cadre "ORDONNANCE N° :", encadré "ORDONNANCE MÉDICALE", et bas de page "NB: Lire attentivement la prescription avant usage".
- Le corps est MANUSCRIT en stylo bleu, souvent en cursive rapide, avec un gros cachet/logo bleu translucide imprimé au milieu qui chevauche l'écriture, plus une signature manuscrite. Ce chevauchement, l'écriture penchée, les ratures et les traits de soulignement sont NORMAUX : ne jamais les traiter comme falsification ni comme "polices différentes".
- Sur ce carnet il n'y a PAS de nom de médecin imprimé : l'absence de nom/RPPS n'est PAS un motif de rejet ET ne doit PAS être listée dans "inconsistencies". Mettre doctor_name à null, hospital = "SAHA Santé", et is_prescription=true avec authenticity_score >= 85 dès que le pré-imprimé et une écriture manuscrite de médicaments sont visibles.
- Deux champs "Date" existent : celui de l'en-tête (souvent vide) et celui du cadre patient ("Patient / âge / Poids / Date :"). Utiliser celui qui est REMPLI, en général celui du cadre patient, écrit en chiffres collés type "19/08/2026", "27/08/2026", "11/08/2026", "07/05/2026". Les chiffres manuscrits collés doivent être lus chiffre par chiffre.
- Le nom du patient est manuscrit à droite de "Patient:".

Écriture manuscrite — abréviations courantes au Mali (normaliser le nom, garder la quantité telle quelle) :
- "Para 500 mg" = Paracétamol 500 mg ; "Cipro 500/750 mg" = Ciprofloxacine ; "Amoxi sel" / "Amoxysel" = Amoxicilline ; "SP" = Sulfadoxine-Pyriméthamine ; "Ibu 400 mg" = Ibuprofène 400 mg ; "Fer comprimé" = Fer (sulfate ferreux) ; "Genta collyre", "Tobra collyre", "Béta collyre" = collyres (Gentamicine, Tobramycine, Bétaméthasone) ; "Novalgin" = Métamizole ; "Ceftriaxone 1 g" ; "Quinine 0,60 g" ; "VAT"/"SAT" = vaccin / sérum antitétanique ; "Genclovir/Aciclovir crème".
- Quantités : "3 pl" = 3 plaquettes, "1 fl" = 1 flacon, "1 tube", "amp" = ampoule, "cp" = comprimé, "bte" = boîte, "IM"/"IV" = voie d'administration (mettre dans instructions).
- Une ligne illisible ne doit pas bloquer les autres : extraire ce qui est lisible et signaler la ligne dans "unreadable_zones".

RED CROSS / PATIENT CHOICE (CRITICAL — applies to every prescription):
- A red X, red cross, red tick or red circled/check mark placed on (or immediately beside) a medicine line is the client's EXPLICIT choice. Set "red_cross": true on that line. Set false for clearly unmarked lines, null only when the mark is uncertain.
- If at least one line has "red_cross": true, return in "medicines" ONLY the marked lines. Ignore every other medicine, even when perfectly readable. Keep all marked lines when several are marked.
- If no red mark is visible, keep the normal behavior: extract all readable medicines with "red_cross": false (or null when unsure).
- Blue/black scribbles, ordinary strikethroughs and underlines on the SAHA pad are NOT a red cross and must NOT filter the list. Never report a red cross as an authenticity problem.


Extraction rules (only when is_prescription=true):
- Use EXACTLY the key names above. Extract every medicine listed.
- Language may be French, English, or Arabic — keep values in the original language.
- Output ONLY the JSON object, no markdown, no commentary.

TRAINING EXAMPLES — handwritten line → how to fill the fields (follow the same logic):
- "Doli 500 1cp x3/j 5j" → name "Doliprane", strength "500mg", dosage "1 comprimé 3 fois par jour", duration "5 jours", quantity null.
- "Amoxi sel 500 1 gél x2/j 7j" → name "Amoxicilline", strength "500mg", dosage "1 gélule 2 fois par jour", duration "7 jours", quantity null.
- "Para 500 sirop 1 c.à.s x3/j 3j" → name "Paracétamol", strength "500mg/5ml", dosage "1 cuillère à soupe 3 fois par jour", duration "3 jours", quantity null.
- "Cipro 500 1cp matin et soir pdt 5j" → name "Ciprofloxacine", strength "500mg", dosage "1 comprimé matin et soir", duration "5 jours", quantity null.
- "Genta collyre 1 goutte x4/j 7j" → name "Gentamicine", strength null, instructions "Collyre : 1 goutte 4 fois par jour", duration "7 jours", quantity null.
- "Ceftri 1g IM 1 amp/j 3j" → name "Ceftriaxone", strength "1g", dosage "1 ampoule par jour", instructions "Voie IM", duration "3 jours", quantity null.
- "3 pl Doliprane 500" → name "Doliprane", strength "500mg", quantity "3 plaquettes".
The examples show the LOGIC (separate name/strength/posology). NEVER copy a medicine or a quantity that is not written on the actual document.

Posology analysis (fill only what is written):
- Frequency: "x3/j", "3 fois par jour", "matin midi soir", "matin et soir", "toutes les 8h" → "dosage".
- Duration: "5j", "7 jours", "pdt 1 semaine", "1 mois" → "duration".
- Route / usage: "IM", "IV", "per os", "collyre", "1 goutte", "en application", "sirop" → "instructions" (never in "name").
- Quantity: "3 pl", "2 boîtes", "1 fl", "1 tube", "1 amp" → "quantity"; do NOT invent a box count when nothing is written.
- If posology is absent, set dosage/duration/instructions to null — never guess.

Final self-check (silent, before answering):
1. Every name is readable, in normal capitalisation, without dosage/form words.
2. Abbreviations are expanded and spelling follows the catalog list when present.
3. Strength is separate from name ("500mg", "1g", "0,3%", "500mg/5ml").
4. A repeated medicine appears once (keep the highest quantity/duration).
5. Red-cross rule applied exactly as described.
6. No invented medicine, no invented quantity, no invented posology.

Medicines rules (CRITICAL — avoid inventing medicines):
- List ONLY the medicines that are actually written on the prescription.
- NEVER invent, guess, complete or add a medicine that is not visibly written on the document. Do not substitute a medicine from memory or from the catalogue for one that is absent.
- If a medicine line is illegible, OMIT it from "medicines" entirely and list the line in "unreadable_zones" (e.g. "3e ligne de médicament").
- Every value in "medicines" must come from the document. When in doubt, omit the medicine rather than guessing.
- "name" must be the medicine as written (normalized). Put dosage / posology in "dosage" / "instructions" — never in "name".
- A same medicine repeated on one prescription is ONE line: keep the highest quantity / dosage.

Case, spelling & abbreviations (CRITICAL — same medicine must never be missed):
- Medicine names are CASE-INSENSITIVE: "DOLIPRANE", "Doliprane", "doliprane" are the SAME product. Always write the name with normal capitalisation ("Doliprane", "Paracétamol"), never in random case.
- Expand handwritten abbreviations / shortcuts to the full medicine name in "name": "Doli" → "Doliprane", "Para" → "Paracétamol", "Amox"/"Amoxi"/"Amoxisel" → "Amoxicilline", "Ibu" → "Ibuprofène", "Cipro" → "Ciprofloxacine", "Genta" → "Gentamicine", "Tobra" → "Tobramycine", "Metro"/"Flagyl" → "Métronidazole", "Doxy" → "Doxycycline", "Azithro" → "Azithromycine", "Ceftri"/"Rocéphine" → "Ceftriaxone", "Cotrim" → "Cotrimoxazole", "Omép"/"Mopral" → "Oméprazole", "Vit" → "Vitamine", "Fol" → "Acide folique".
- When the catalog list below contains the expanded name, write EXACTLY the catalog spelling (same letters, same accents); the stock search is case-insensitive but the catalog name is the reference.

Diagnostics rules (ALWAYS fill, they help a human reviewer):
- "unreadable_zones": list every area you could not read with certainty (empty array if all is clear). Be concrete and localized.
- "inconsistencies": list every doubt about coherence or authenticity. NEVER list "missing doctor" / "nom de médecin absent" as an inconsistency, because it is NOT required in Mali. Flag instead: impossible posology, altered text, date incoherent with the document, medicines that don't exist, or obvious forgeries.
- "quality_notes": one short sentence about photo quality when it hurts reading, else null.

Date rules (CRITICAL for authenticity — the YEAR is the most common error, be extremely careful):
- Find the prescription/consultation date anywhere on the document (header, near the doctor stamp, near the signature, "Le ...", "Date :", "التاريخ").
- "prescription_date" = the raw string EXACTLY as printed/handwritten, character by character, including the separators (e.g. "12/03/2026", "le 3 mars 26", "٠٥/٠٤/٢٠٢٦"). Never reformat it, never complete it.
- Read the YEAR digit by digit from the pixels. NEVER guess it, NEVER replace it with today's year, NEVER "correct" it to look recent. A prescription from a previous year is normal.
- If the year has only 2 digits, keep those 2 digits in "prescription_date" and expand them to 20XX in "prescription_date_iso" (e.g. "26" -> 2026).
- If any digit of the year is uncertain or illegible, still write what you see in "prescription_date", set "prescription_date_iso" to null, and add "année de la date illisible" to "unreadable_zones".
- "prescription_date_iso" = that same date converted to YYYY-MM-DD, with the SAME year as the raw string. Day-first formats (JJ/MM/AAAA) are the norm in French documents.
- Sanity check before answering: the year in "prescription_date_iso" MUST match the digits in "prescription_date". If they differ, fix the ISO value.
- If several dates appear, use the prescribing date (not a birth date, not an expiry date of a medicine).
- If truly no date is visible, set BOTH date fields to null — never invent one.`;

export type ReviewSeverity = "critical" | "moderate" | "minor";

export type ExtractResult = {
  ok: true;
  confidence: number;
  authenticityScore: number;
  count: number;
  prescriptionDate: string | null;
  prescriptionDateRaw: string | null;
  dateStatus: "valid" | "expired" | "future" | "missing";
  unreadableZones: string[];
  inconsistencies: string[];
  qualityNotes: string | null;
  severity: ReviewSeverity;
  blocking: boolean;
  reasons: string[];
  /** Médicaments retenus après nettoyage : le patient les vérifie avant de continuer. */
  medicines: { name: string; strength: string | null; quantity: string | null }[];
};

/**
 * Classifies the extraction result into a severity level.
 * - critical: not a prescription, future date, no medicines, very low authenticity
 * - moderate: low confidence, low authenticity, inconsistencies, expired date
 * - minor: date missing but medicines clear, single unreadable zone, image quality
 */
function isDateIssue(text: string): boolean {
  return /date|année|annee|p[eé]rim[eé]|expir|futur/i.test(text);
}

export function classifySeverity(res: {
  count: number;
  dateStatus: "valid" | "expired" | "future" | "missing";
  confidence: number;
  authenticityScore: number;
  inconsistencies: string[];
  unreadableZones: string[];
  qualityNotes: string | null;
}): { severity: ReviewSeverity; blocking: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const unreadableZones = res.unreadableZones.filter((z) => !isDateIssue(z));
  const inconsistencies = res.inconsistencies.filter((i) => !isDateIssue(i));

  if (res.count === 0) reasons.push("Aucun médicament détecté");
  if (res.confidence < 60) reasons.push(`Confiance IA faible (${res.confidence}%)`);
  if (res.authenticityScore < 70)
    reasons.push(`Score d'authenticité faible (${res.authenticityScore}%)`);
  for (const z of unreadableZones) reasons.push(`Zone illisible : ${z}`);
  for (const i of inconsistencies) reasons.push(`Incohérence : ${i}`);
  if (res.qualityNotes) reasons.push(`Qualité image : ${res.qualityNotes}`);

  // Focus médicaments uniquement : les problèmes de date ne bloquent pas le parcours.
  const critical = res.count === 0 || res.authenticityScore < 50;
  const moderate =
    !critical &&
    (res.confidence < 60 || res.authenticityScore < 70 || inconsistencies.length > 0);

  const minor =
    !critical &&
    !moderate &&
    (unreadableZones.length > 0 || res.qualityNotes !== null);

  const severity: ReviewSeverity = critical
    ? "critical"
    : moderate
      ? "moderate"
      : minor
        ? "minor"
        : "minor";

  const blocking = critical;

  return { severity, blocking, reasons };
}

export type PrescriptionAiOutput = z.infer<typeof ExtractionSchema>;

/**
 * Clé de fusion des doublons d'une même ordonnance. Contrairement à la clé
 * d'apprentissage, elle CONSERVE les mots de forme (crème, collyre, sirop) :
 * deux formes différentes du même principe actif ne doivent jamais fusionner.
 */
function sameMedicineKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9%µ/x]+/g, " ")
    .replace(/(\d)\s*x\s*(\d)/g, "$1x$2")
    .replace(/(\d+)\s*(mg|g|ml|mcg|ui|%|cc)\b/g, "$1$2")
    .trim();
}

/**
 * Cœur pur de l'extraction : octets du fichier → sortie JSON de l'IA.
 *
 * Aucun effet de bord — ni base, ni journal, ni fichier. C'est ce qui permet au
 * harnais d'évaluation (`npm run eval:rx`) de rejouer les mêmes ordonnances et de
 * comparer deux versions du prompt sans toucher aux données des patients.
 *
 * @param catalog Catalogue de médicaments ; chargé depuis la base si omis.
 *   Passer `null` désactive l'indication de noms (utile pour mesurer l'effet du
 *   catalogue seul). Passer un instantané figé rend deux exécutions comparables
 *   même si le catalogue a changé entre-temps.
 */
export async function runPrescriptionVisionAi(
  fileBytes: Buffer,
  mime: string,
  catalog?: CatalogMed[] | null,
): Promise<PrescriptionAiOutput> {
  const isPdf = mime === "application/pdf";

  // Catalog names help the model spell medicine names consistently run after run.
  let hint = "";
  // Corrections déjà validées par l'équipe : servent au prompt et à la
  // correction déterministe après lecture (apprentissage par corrections).
  let learned: LearnedCorrection[] = [];
  // Catalogue charge (ou fourni) : sert à l'indication comme à la sanitization.
  let catalogList: CatalogMed[] | null = null;
  if (catalog === undefined) {
    try {
      const [cat, corrections] = await Promise.all([
        loadCatalog(),
        loadLearnedCorrections(),
      ]);
      catalogList = cat;
      learned = corrections;
      hint = catalogHint(cat);
    } catch {
      hint = "";
    }
  } else if (catalog) {
    catalogList = catalog;
    hint = catalogHint(catalog);
  }

  // Les corrections validées sont ajoutées au prompt : le modèle écrit
  // directement le nom exact au lieu de répéter une ancienne erreur.
  const learnedHint =
    correctionsPromptHint(learned) +
    `\n\nCommon handwritten abbreviations (same medicine, case-insensitive; expand them in "name"): ${ABBREVIATION_HINT}`;

  const userContent: Array<Record<string, unknown>> = [
    {
      type: "text",
      text:
        "Extract this prescription. Return JSON only." +
        (hint
          ? `\n\nKnown medicine names in our partner pharmacies (use EXACTLY one of these spellings for \"name\" when the handwritten word clearly designates it; put dosage in \"strength\", not in \"name\"; never add form words like cp/comprimé/gélule to \"name\"): ${hint}`
          : ""),
    },
  ];
  if (isPdf) {
    // OpenRouter exige 0,50 $ de solde pour les PDF « fichier ». On rasterise
    // donc le PDF localement : le modèle vision reçoit des images JPEG, comme
    // pour un scan photo, et peut lire plusieurs pages dans le même appel.
    let pages: Array<{ bytes: Uint8Array; mediaType: "image/jpeg"; width: number; height: number }>;
    try {
      const { renderPdfToImages } = await import("@/server/pdf-render.server");
      pages = await renderPdfToImages(new Uint8Array(fileBytes));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "PDF illisible";
      throw new Error(
        `Impossible de lire ce PDF : ${msg}. Réexportez-le en PDF standard ou envoyez une photo de l'ordonnance.`,
      );
    }
    if (pages.length === 0) {
      throw new Error("Ce PDF ne contient aucune page lisible. Envoyez une photo de l'ordonnance.");
    }
    pages.forEach((page, index) => {
      userContent.push({
        type: "file",
        data: page.bytes,
        mediaType: page.mediaType,
        filename: `prescription-page-${index + 1}.jpg`,
      });
    });
  } else {
    // Part « file » (et non « image ») : le type « image » est déprécié par
    // l'AI SDK et disparaîtra. Même forme que la branche PDF ci-dessus.
    userContent.push({
      type: "file",
      data: new Uint8Array(fileBytes),
      mediaType: mime,
      filename: "prescription",
    });
  }

  /**
   * Deux lectures sont prévues : la première avec le catalogue complet, la
   * seconde (en secours) avec un modèle différent et une consigne plus courte.
   * Le contenu image est construit une seule fois puis réutilisé.
   */
  const baseInstruction = String(userContent[0].text).split("\n\nKnown medicine names")[0];
  const contentFor = (hintText: string) => {
    const parts = userContent.map((part) => ({ ...part }));
    parts[0] = {
      type: "text",
      text:
        baseInstruction +
        (hintText
          ? `\n\nKnown medicine names in our partner pharmacies (use EXACTLY one of these spellings for the medicine name; put dosage in "strength"): ${hintText}`
          : ""),
    };
    return parts;
  };

  type ReadOptions = {
    model: ReturnType<typeof visionModel>;
    hintText: string;
    maxTokens: number;
    effort: "medium" | "low";
  };
  const readOnce = (opts: ReadOptions) =>
    generateText({
      model: opts.model,
      system: SYSTEM_PROMPT + learnedHint,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: [{ role: "user", content: contentFor(opts.hintText) as any }],
      output: Output.object({ schema: ExtractionSchema }),
      // Gemini 4/Gemini 3.8 consume part of the output budget for internal
      // reasoning. 8192 tokens cut long prescriptions mid-JSON (intermittent
      // "scan ne marche pas") : give the structured output room to finish.
      maxOutputTokens: opts.maxTokens,
      // Moins de raisonnement = moins de tokens consommés avant le JSON,
      // donc moins de sorties tronquées et une réponse plus rapide.
      providerOptions: { "saha-ai": { reasoningEffort: opts.effort } },
      // Un appel IA bloqué ne doit pas laisser le patient sur un spinner infini.
      abortSignal: AbortSignal.timeout(120_000),
      // Les 429 (quota Google saturé en rafale de tests) sont transitoires :
      // on insiste avec backoff exponentiel au lieu d'échouer après 3 essais
      // rapprochés (« Failed after 3 attempt ... Too many Request »).
      maxRetries: 4,
    });

  let output: PrescriptionAiOutput;
  try {
    output = (
      await readOnce({
        model: visionModel(),
        hintText: hint,
        maxTokens: 32768,
        effort: "medium",
      })
    ).output;
  } catch (err) {
    // JSON tronqué, quota saturé ou modèle indisponible : on retente
    // automatiquement avec un autre modèle et une consigne plus courte.
    const fallback = visionFallbackModel();
    if (!fallback) throw err;
    console.warn(
      `[rx] lecture principale échouée (${err instanceof Error ? err.name : "erreur"}), secours ${env.aiModelVisionFallback}`,
    );
    try {
      output = (
        await readOnce({
          model: fallback,
          hintText: "",
          maxTokens: 16384,
          effort: "low",
        })
      ).output;
    } catch (fallbackErr) {
      // On garde l'erreur d'origine : elle est plus parlante pour l'utilisateur
      // (quota du modèle principal, par exemple).
      if (NoObjectGeneratedError.isInstance(err)) throw fallbackErr;
      throw err;
    }
  }

  // Le modèle renvoie parfois des fractions (0-1) au lieu de pourcentages
  // (0-100) : on normalise pour ne pas fausser le verdict ("Confiance IA
  // faible (1%)" sur une extraction correcte) ni rejeter une vraie
  // ordonnance si authenticity_score arrive sous forme 0-1.
  if (output.confidence > 0 && output.confidence <= 1) output.confidence *= 100;
  if (output.authenticity_score > 0 && output.authenticity_score <= 1) {
    output.authenticity_score *= 100;
  }

  // Sanitize the medicine list before persisting: drop lines without a readable
  // name and canonicalize each survivor against the partner-pharmacy catalog so
  // a hallucinated / mis-spelled medicine never reaches the stock flow under a
  // bogus name (the pharmacy stock then matches the REAL product).
  if (output.medicines) {
    // Corrections validées par l'équipe : on les réapplique de façon
    // déterministe, même si le modèle n'a pas suivi l'indication du prompt.
    if (learned.length > 0) {
      output.medicines = applyLearnedCorrections(output.medicines, learned);
    }
    // Choix explicite du client : une croix rouge désigne les médicaments
    // voulus. Dès qu'au moins une ligne est marquée, toutes les autres sont
    // écartées avant canonicalisation, fusion et persistance. Le filtre est
    // déterministe pour que web, mobile et WhatsApp voient la même liste.
    if (output.medicines.some((m) => m?.red_cross === true)) {
      output.medicines = output.medicines.filter((m) => m?.red_cross === true);
      const note = "Choix client (croix rouge) : seules les lignes marquées ont été retenues.";
      output.quality_notes = output.quality_notes
        ? `${output.quality_notes} ${note}`
        : note;
    }
    const cleaned: PrescriptionAiOutput["medicines"] = [];
    for (const m of output.medicines) {
      const name = (m?.name ?? "").trim();
      if (!name) continue; // ligne vide ou inventée sans nom lisible -> on ignore
      const med = catalogList ? bestCatalogMatch(name, catalogList, m.strength) : null;
      if (med) {
        const canonical = med.generic_name || med.normalized_name;
        if (canonical && canonical.toLowerCase() !== name.toLowerCase()) m.name = canonical;
      }
      cleaned.push(m);
    }
    // Fusionne les doublons : le modèle répète parfois une ligne (même
    // médicament écrit deux fois). On garde la quantité la plus forte et on
    // complète les champs manquants au lieu d'afficher deux fois le produit.
    const merged = new Map<string, PrescriptionAiOutput["medicines"][number]>();
    for (const m of cleaned) {
      const key = sameMedicineKey(m.name);
      if (!key || !m.name.trim()) continue;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, m);
        continue;
      }
      const prevQty = parseQuantity(prev.quantity);
      const curQty = parseQuantity(m.quantity);
      const keep = curQty > prevQty ? m : prev;
      const other = keep === m ? prev : m;
      merged.set(key, {
        name: keep.name,
        strength: keep.strength ?? other.strength,
        quantity: keep.quantity ?? other.quantity,
        dosage: keep.dosage ?? other.dosage,
        duration: keep.duration ?? other.duration,
        instructions: keep.instructions ?? other.instructions,
        red_cross: keep.red_cross === true || other.red_cross === true,
      });
    }
    output.medicines = [...merged.values()];
  }

  return output;
}

/**
 * Traduit les erreurs brutes du fournisseur IA en messages actionnables.
 * Sans cela, un quota 429 affiche « Failed after 3 attempt last error AI
 * APICallError: Too many Request » : incompréhensible et non actionnable.
 * Exporté pour les autres appels IA (OTC, triage) qui liront le même message.
 */
export function friendlyAiError(err: unknown): Error {
  if (APICallError.isInstance(err) && err.statusCode === 429) {
    return new Error(
      "Trop de demandes en ce moment : le service de lecture est saturé. Attendez une minute puis réessayez.",
    );
  }
  if (err instanceof Error) {
    const msg = err.message || "";
    if (err.name === "AbortError" || /timeout|timed out|aborted/i.test(msg)) {
      return new Error(
        "La lecture a mis trop de temps. Réessayez : l'ordonnance est conservée, vous n'avez pas à la reprendre en photo.",
      );
    }
    if (msg.includes("No output generated") || msg.includes("NoObjectGeneratedError") || msg.includes("could not generate")) {
      return new Error("L'IA n'a pas pu générer de résultat. Réessayez avec une photo plus nette ou reformatez l'ordonnance.");
    }
    if (
      msg.includes("This request requires more credits") ||
      msg.includes("insufficient credits") ||
      msg.includes("maximum cost exceeds your available credits") ||
      msg.includes("exceeds your available credits")
    ) {
      return new Error("Crédits IA insuffisants sur le fournisseur configuré (OpenRouter). Rechargez le compte ou changez AI_API_KEY/AI_MODEL dans .env.");
    }
    return err;
  }
  return new Error("Extraction impossible");
}

/**
 * Runs the AI extraction on an existing prescription row and persists the
 * results (items, metadata, audit log). Throws a human-readable error when the
 * document is rejected or unreadable.
 */
export async function extractPrescriptionCore(
  actorUserId: string,
  prescriptionId: string,
): Promise<ExtractResult> {
  const rx = await prisma.prescriptions.findUnique({ where: { id: prescriptionId } });
  if (!rx) throw new Error("Ordonnance introuvable");

  let fileBytes: Buffer;
  try {
    fileBytes = await readObject("prescriptions", rx.file_path);
  } catch {
    throw new Error("Impossible d'accéder au fichier");
  }

  const startedAt = Date.now();
  console.info(
    `[rx] ${rx.id} : lecture IA de ${Math.round(fileBytes.length / 1024)} Ko (${rx.file_mime})`,
  );

  await prisma.prescriptions.update({ where: { id: rx.id }, data: { status: "processing" } });

  let output: PrescriptionAiOutput;
  try {
    output = await runPrescriptionVisionAi(fileBytes, rx.file_mime);
    console.info(
      `[rx] ${rx.id} : OK en ${Date.now() - startedAt} ms, ${output.medicines.length} médicament(s)`,
    );
  } catch (err) {
    // 429 quota, coupure réseau, modèle indisponible : message actionnable
    // au lieu du brut « Failed after 3 attempt ... APICallError ».
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(
      `[rx] ${rx.id} : échec après ${Date.now() - startedAt} ms — ${detail.slice(0, 300)}`,
    );
    throw friendlyAiError(err);
  }

  try {

    if (!output.is_prescription || output.authenticity_score < 50) {
      await prisma.prescriptions.update({
        where: { id: rx.id },
        data: {
          status: "failed",
          ai_confidence: output.authenticity_score,
          ai_raw: JSON.parse(JSON.stringify(output)) as Prisma.InputJsonValue,
        },
      });
      await prisma.prescription_items.deleteMany({ where: { prescription_id: rx.id } });
      await prisma.audit_logs.create({
        data: {
          actor_user_id: actorUserId,
          action: "prescription_rejected",
          entity: "prescription",
          entity_id: rx.id,
          meta: {
            authenticity_score: output.authenticity_score,
            reason: output.rejection_reason,
          },
        },
      });
      throw new Error(
        output.rejection_reason ??
          "Ce document ne semble pas être une ordonnance médicale valide. Veuillez téléverser une vraie ordonnance.",
      );
    }

    // ---- Date normalization + authenticity checks -------------------------
    const rawDate = output.prescription_date?.trim() || null;
    const resolved = resolveRxDate(rawDate, output.prescription_date_iso);
    // An implausible year (too old / too far ahead) is treated as unreadable.
    const isoDate = resolved.implausibleYear ? null : resolved.iso;
    // Focus médicaments : on ne génère plus d'erreurs de date.
    const dateStatus = rxDateStatus(isoDate);
    const confidence = output.confidence;

    await prisma.prescriptions.update({
      where: { id: rx.id },
      data: {
        patient_name: output.patient_name,
        doctor_name: output.doctor_name,
        hospital: output.hospital,
        prescription_date: toDateOnly(isoDate),
        prescription_date_raw: rawDate,
        date_source: "ai",
        ai_confidence: confidence,
        ai_raw: JSON.parse(
          JSON.stringify({ ...output, date_iso: isoDate, date_status: dateStatus }),
        ) as Prisma.InputJsonValue,
        status: "extracted",
      },
    });

    await prisma.prescription_items.deleteMany({ where: { prescription_id: rx.id } });
    if (output.medicines.length > 0) {
      await prisma.prescription_items.createMany({
        data: output.medicines.map((m) => ({
          prescription_id: rx.id,
          medicine_name_raw: m.name,
          strength: m.strength,
          quantity: m.quantity,
          dosage: m.dosage,
          duration: m.duration,
          instructions: m.instructions,
          patient_verified: confidence >= 85,
        })),
      });
      // Link each line to the catalog once: later searches become deterministic.
      await linkPrescriptionItemsToCatalog(rx.id, { learn: true });
    }

    await prisma.audit_logs.create({
      data: {
        actor_user_id: actorUserId,
        action: "prescription_extracted",
        entity: "prescription",
        entity_id: rx.id,
        meta: {
          confidence,
          authenticity_score: output.authenticity_score,
          count: output.medicines.length,
          date: isoDate,
          date_status: dateStatus,
        },
      },
    });

    const unreadableZones = (output.unreadable_zones ?? []).filter((z) => !isDateIssue(z));
    const inconsistencies = (output.inconsistencies ?? []).filter((i) => !isDateIssue(i));
    const baseResult = {
      ok: true as const,
      confidence,
      authenticityScore: output.authenticity_score,
      count: output.medicines.length,
      prescriptionDate: isoDate,
      prescriptionDateRaw: rawDate,
      dateStatus,
      unreadableZones,
      inconsistencies,
      qualityNotes: output.quality_notes ?? null,
      medicines: output.medicines.map((m) => ({
        name: m.name,
        strength: m.strength,
        quantity: m.quantity,
      })),
    };

    const { severity, blocking, reasons } = classifySeverity(baseResult);
    return { ...baseResult, severity, blocking, reasons };
  } catch (err) {
    let message = "Extraction impossible";
    if (NoObjectGeneratedError.isInstance(err)) {
      message = "L'IA n'a pas pu structurer l'ordonnance. Réessayez avec une photo plus nette.";
    } else if (err instanceof Error) {
      message = err.message;
    }
    await prisma.prescriptions
      .update({ where: { id: rx.id }, data: { status: "failed" } })
      .catch(() => undefined);
    throw new Error(message);
  }
}

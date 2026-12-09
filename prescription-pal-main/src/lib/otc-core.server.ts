/**
 * OTC photo recognition — server only.
 * The patient photographs a medicine box / blister and the vision model returns the
 * medicine names so we can search partner pharmacies.
 */
import { z } from "zod";
import { generateText, Output, NoObjectGeneratedError } from "ai";
import { visionModel } from "@/server/ai.server";

const OtcSchema = z.object({
  is_medicine: z.boolean(),
  medicines: z.array(
    z.object({
      name: z.string(),
      dosage: z.string(),
      confidence: z.number(),
    }),
  ),
});

const SYSTEM_PROMPT = `Tu es un pharmacien malien expert en identification de médicaments à partir de photos (boîtes, plaquettes, flacons, tubes).

Règles:
- Lis le nom commercial principal EXACTEMENT tel qu'imprimé (ex: "Doliprane", "Efferalgan", "Amoxisel", "Coartem").
- Le nom est insensible à la casse : "DOLIPRANE", "Doliprane" et "doliprane" sont le même médicament. Écris-le avec une capitalisation normale, jamais tout en majuscules.
- Développe les abréviations courantes : "Doli" → "Doliprane", "Para" → "Paracétamol", "Amox" → "Amoxicilline", "Ibu" → "Ibuprofène", "Cipro" → "Ciprofloxacine".
- Ajoute le dosage s'il est visible (ex: "500mg", "1g", "250mg/5ml").
- Si plusieurs boîtes différentes sont visibles, retourne une entrée par médicament (max 10).
- N'invente jamais un nom: si le texte est illisible, baisse la confiance (<50) ou omets l'entrée.
- Si la photo ne montre aucun médicament, retourne is_medicine=false et medicines=[].
- Ignore les mentions génériques comme "comprimés", "boîte de 20", le nom du laboratoire, les codes-barres.
- Réponds UNIQUEMENT en JSON conforme au schéma, sans texte autour.
- Tous les champs sont obligatoires: is_medicine (booléen), medicines (tableau, vide si rien), et pour chaque entrée name (chaîne), dosage (chaîne, "" si inconnu), confidence (nombre 0-100).`;

export async function extractOtcFromImage(dataUrl: string) {
  const model = visionModel();

  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) throw new Error("Image invalide");
  const mediaType = match[1]!;
  const bytes = Uint8Array.from(atob(match[2]!), (c) => c.charCodeAt(0));

  const userContent = [
    { type: "text", text: "Identifie le ou les médicaments sur cette photo. JSON uniquement." },
    { type: "file", data: bytes, mediaType },
  ];

  let output: z.infer<typeof OtcSchema>;
  try {
    ({ output } = await generateText({
      maxRetries: 2,
      model,
      system: SYSTEM_PROMPT,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: [{ role: "user", content: userContent as any }],
      output: Output.object({ schema: OtcSchema }),
      // Sortie bornée (cf. rx-core) : évite la réservation de la fenêtre max.
      maxOutputTokens: 8192,
    }));
  } catch (err) {
    if (!NoObjectGeneratedError.isInstance(err)) throw err;
    // Fallback: plain text generation + tolerant JSON parsing.
    const { text } = await generateText({
      model,
      system: SYSTEM_PROMPT,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messages: [{ role: "user", content: userContent as any }],
      maxOutputTokens: 8192,
    });
    const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      const raw = Array.isArray(parsed["medicines"]) ? (parsed["medicines"] as unknown[]) : [];
      output = {
        is_medicine: parsed["is_medicine"] !== false,
        medicines: raw.map((m) => {
          const o = (typeof m === "string" ? { name: m } : m) as Record<string, unknown>;
          return {
            name: String(o["name"] ?? ""),
            dosage: String(o["dosage"] ?? ""),
            confidence: Number(o["confidence"] ?? 100),
          };
        }),
      };
    } catch {
      return { isMedicine: false, medicines: [] };
    }
  }

  const medicines = (output.medicines ?? [])
    .filter((m) => m.name && m.name.trim().length >= 2 && (m.confidence ?? 100) >= 40)
    .map((m) => ({
      name: [m.name.trim(), m.dosage?.trim()].filter(Boolean).join(" ").slice(0, 120),
      confidence: m.confidence ?? 100,
    }));

  return { isMedicine: output.is_medicine && medicines.length > 0, medicines };
}

/**
 * Commande de médicaments sans ordonnance : on crée une « ordonnance » interne
 * (source `otc`) puis on réutilise le routage / paiement / livraison habituel.
 * Partagé par le site web et l'API mobile.
 */
export async function createOtcOrderCore(
  userId: string,
  input: {
    medicines: string[];
    lat?: number | null;
    lng?: number | null;
    address?: string | null;
    neighborhoodId?: string | null;
    source?: string;
  },
) {
  const { prisma } = await import("@/server/db.server");
  const { toDateOnly } = await import("@/server/serialize");
  const { autoRouteCore, resolveDeliveryTarget } = await import("./routing-core.server");

  const target = await resolveDeliveryTarget({
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    address: input.address ?? null,
    neighborhoodId: input.neighborhoodId ?? null,
  });

  const rx = await prisma.prescriptions.create({
    data: {
      patient_id: userId,
      file_path: "otc",
      file_mime: "text/plain",
      source: "otc",
      status: "verified",
      prescription_date: toDateOnly(new Date().toISOString().slice(0, 10)),
      date_source: "manual",
    },
    select: { id: true },
  });

  await prisma.prescription_items.createMany({
    data: input.medicines.map((name) => ({
      prescription_id: rx.id,
      medicine_name_raw: name,
      patient_verified: true,
    })),
  });

  return autoRouteCore({
    prescriptionId: rx.id,
    patientId: userId,
    patientLat: target.lat,
    patientLng: target.lng,
    patientAddress: target.address,
    neighborhoodId: target.neighborhoodId,
    deliveryMode: target.deliveryMode,
    source: input.source ?? "otc",
  });
}

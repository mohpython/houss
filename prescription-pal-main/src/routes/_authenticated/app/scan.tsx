import { createFileRoute, useRouter, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Camera,
  Upload,
  FileText,
  RotateCcw,
  ScanLine,
  ShieldAlert,
  ShieldCheck,
  Store,
  Truck,
  Calendar,
  Check,
  Pill,
  Bike,
  MapPin,
  Loader2,
  Lightbulb,
} from "lucide-react";
import { uploadPrescriptionFile } from "@/integrations/storage/client";
import { useServerFn } from "@tanstack/react-start";
import { extractPrescription } from "@/lib/pharmacy.functions";
import {
  createPrescriptionFromUpload,
  markPrescriptionVerified,
  setPrescriptionDate,
} from "@/lib/prescriptions.functions";
import { quoteReservation, createReservation } from "@/lib/delivery.functions";
import { ORDER_FEE, formatAmount } from "@/lib/payment-config";
import { flagPrescriptionForReview } from "@/lib/review.functions";
import { toast } from "sonner";
import { Capacitor } from "@capacitor/core";
import { Camera as NativeCamera, CameraResultType, CameraSource } from "@capacitor/camera";
import { useTranslation } from "react-i18next";
import { AutoFlowProgress, type StepState } from "@/components/AutoFlowProgress";
import { parseFlexibleDate, rxDateStatus } from "@/lib/date-utils";
import { DeliveryLocationPicker, type DeliveryLocation } from "@/components/DeliveryLocationPicker";
import { SpeakButton } from "@/components/speak-button";

export const Route = createFileRoute("/_authenticated/app/scan")({
  component: Scan,
});

type Phase = 0 | 1 | 2 | 3 | 4;

type ExtractionResult = {
  confidence: number;
  authenticityScore: number;
  count: number;
  prescriptionDate: string | null;
  prescriptionDateRaw: string | null;
  dateStatus: "valid" | "expired" | "future" | "missing";
  unreadableZones: string[];
  inconsistencies: string[];
  qualityNotes: string | null;
  severity: "critical" | "moderate" | "minor";
  blocking: boolean;
  reasons: string[];
  medicines: { name: string; strength: string | null; quantity: string | null }[];
};

type CorrectionState = {
  rxId: string;
  needsDate: boolean;
  needsRetake: boolean;
  reasons: string[];
};

/** Résumé de la lecture IA, affiché au-dessus des pharmacies. */
type ExtractionSummary = {
  confidence: number;
  count: number;
  dateStatus: ExtractionResult["dateStatus"];
  meds: ExtractionResult["medicines"];
};

/** Devis d'une pharmacie pour l'ordonnance (étape 2), sans rien créer. */
type Quote = {
  pharmacyId: string;
  name: string;
  address: string | null;
  phone: string | null;
  distanceKm: number;
  matchedCount: number;
  missingCount: number;
  isFull: boolean;
  itemsTotal: number;
  deliveryFee: number;
  orderFee: number;
  totalAmount: number;
  matched: { itemId: string; name: string; price: number | null }[];
  missing: { itemId: string; name: string }[];
  missingItems: {
    itemId: string;
    name: string;
    alternatives: {
      pharmacyId: string;
      name: string;
      address: string | null;
      phone: string | null;
      distanceKm: number;
      price: number | null;
    }[];
  }[];
};

function Scan() {
  const { t } = useTranslation();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const pdfRef = useRef<HTMLInputElement>(null);
  /** Vrai tant que le sélecteur de fichiers du navigateur est ouvert. */
  const pickerOpen = useRef(false);
  const geo = useRef<{ lat: number; lng: number } | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  /** Nom du PDF sélectionné (les PDF n'ont pas d'aperçu image). */
  const [pdfName, setPdfName] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>(0);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  /** Dernier fichier et ordonnance : un échec IA se relance sans reprendre la photo. */
  const [lastFile, setLastFile] = useState<File | null>(null);
  const [failedRxId, setFailedRxId] = useState<string | null>(null);
  const [review, setReview] = useState<string | null>(null);
  const [correction, setCorrection] = useState<CorrectionState | null>(null);
  const [manualDate, setManualDate] = useState("");
  /** Prescription en cours de parcours (étapes 1 à 3). */
  const [pendingRx, setPendingRx] = useState<string | null>(null);
  const [deliveryLoc, setDeliveryLoc] = useState<DeliveryLocation | null>(null);
  /** Lieu choisi dans le prompt affiché au moment de photographier. */
  const [locPromptOpen, setLocPromptOpen] = useState(false);
  const [promptLoc, setPromptLoc] = useState<DeliveryLocation | null>(null);
  /** Capture (caméra ou fichier) en attente de la confirmation du lieu. */
  const [pendingCapture, setPendingCapture] = useState<"camera" | "file" | "pdf" | null>(null);
  /** Étape 1 : domicile (livrée) ou retrait (par un livreur / soi-même). */
  const [fulfillment, setFulfillment] = useState<"delivery" | "pickup">("delivery");
  /** Étape 2 : devis classés, sans rien créer. */
  const [quotes, setQuotes] = useState<Quote[] | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quotesError, setQuotesError] = useState<string | null>(null);
  /** Pharmacie retenue : l'étape 3 choisit ensuite le lieu et le mode. */
  const [selectedQuote, setSelectedQuote] = useState<Quote | null>(null);
  const [creating, setCreating] = useState(false);
  /** Lecture IA conservée pour l'afficher pendant le choix de la pharmacie. */
  const [extraction, setExtraction] = useState<ExtractionSummary | null>(null);
  const extract = useServerFn(extractPrescription);
  const quoteFn = useServerFn(quoteReservation);
  const createFn = useServerFn(createReservation);
  const flagForReview = useServerFn(flagPrescriptionForReview);
  const createFromUpload = useServerFn(createPrescriptionFromUpload);
  const saveRxDate = useServerFn(setPrescriptionDate);
  const markVerifiedFn = useServerFn(markPrescriptionVerified);

  /**
   * Le lieu se choisit UNE fois, au début, avant de scanner. On pré-remplit
   * avec le dernier lieu connu (même lieu que la livraison) mais on le montre
   * toujours : le patient confirme ou change, puis il ne réapparaîtra plus.
   */
  const locInit = useRef(false);
  useEffect(() => {
    if (locInit.current) return;
    locInit.current = true;
    try {
      const raw = localStorage.getItem("saha:last-delivery-loc");
      if (raw) setPromptLoc(JSON.parse(raw) as DeliveryLocation);
    } catch {
      /* stockage indisponible : on demande le lieu sans pré-remplissage */
    }
    setLocPromptOpen(true);
  }, []);

  /**
   * Le navigateur ne signale pas l'annulation du sélecteur de fichiers
   * (aucun événement « change »). On la déduit du retour de la fenêtre : si
   * aucun fichier n'est arrivé, on prévient l'utilisateur au lieu de le
   * laisser devant un écran qui n'a pas bougé.
   */
  useEffect(() => {
    const onFocus = () => {
      if (!pickerOpen.current) return;
      window.setTimeout(() => {
        if (!pickerOpen.current) return;
        pickerOpen.current = false;
        toast(t("scan.captureCancelled"));
      }, 800);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [t]);

  const getGeo = () =>
    new Promise<{ lat: number; lng: number } | null>((resolve) => {
      if (geo.current) return resolve(geo.current);
      if (!("geolocation" in navigator)) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (p) => {
          geo.current = { lat: p.coords.latitude, lng: p.coords.longitude };
          resolve(geo.current);
        },
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 10000 },
      );
    });

  /**
   * Ouvre le sélecteur de fichiers du navigateur.
   *
   * L'input doit être présent et rendu (`display:none` est ignoré par iOS
   * Safari, qui n'ouvre alors pas le sélecteur et fait « sauter » la page) :
   * il est donc masqué visuellement, pas retiré du flux.
   */
  const openPicker = (ref: React.RefObject<HTMLInputElement | null>) => {
    const el = ref.current;
    if (!el) return;
    if (pickerOpen.current) return; // le sélecteur est déjà ouvert
    pickerOpen.current = true;
    el.value = "";
    el.click();
  };

  const openCamera = async () => {
    if (!Capacitor.isNativePlatform()) {
      openPicker(cameraRef);
      return;
    }
    try {
      const photo = await NativeCamera.getPhoto({
        quality: 85,
        allowEditing: false,
        resultType: CameraResultType.Base64,
        source: CameraSource.Camera,
        saveToGallery: false,
      });
      if (!photo.base64String) return;
      const bin = atob(photo.base64String);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const nativeFile = new File([bytes], `ordonnance.${photo.format ?? "jpg"}`, {
        type: `image/${photo.format ?? "jpeg"}`,
      });
      void run(nativeFile);
    } catch (err) {
      if (err instanceof Error && /cancel/i.test(err.message)) return;
      toast.error(err instanceof Error ? err.message : t("scan.cameraError"));
    }
  };

  /**
   * Clic sur la photo ou le fichier : le patient doit d'abord confirmer où il
   * veut être livré. Si le lieu est déjà connu (choisi dans cette session ou
   * mémorisé du dernier scan), on enchaîne directement.
   */
  const startCapture = (kind: "camera" | "file" | "pdf") => {
    if (deliveryLoc) {
      if (kind === "camera") void openCamera();
      else openPicker(kind === "pdf" ? pdfRef : inputRef);
      return;
    }
    // Pré-remplit avec le lieu du dernier scan, s'il existe.
    try {
      const raw = localStorage.getItem("saha:last-delivery-loc");
      if (raw) setPromptLoc(JSON.parse(raw) as DeliveryLocation);
    } catch {
      /* ignore */
    }
    setPendingCapture(kind);
    setLocPromptOpen(true);
  };

  const confirmLocationPrompt = () => {
    if (!promptLoc) return;
    setDeliveryLoc(promptLoc);
    try {
      localStorage.setItem("saha:last-delivery-loc", JSON.stringify(promptLoc));
    } catch {
      /* ignore */
    }
    setLocPromptOpen(false);
    const kind = pendingCapture;
    setPendingCapture(null);
    if (kind === "camera") void openCamera();
    else if (kind === "file") openPicker(inputRef);
    else if (kind === "pdf") openPicker(pdfRef);
  };

  /** Lieu + mode sous forme d'entrée serveur (devis puis création). */
  const locData = (loc: DeliveryLocation) =>
    loc.mode === "neighborhood"
      ? {
          neighborhoodId: loc.neighborhoodId,
          patientAddress: loc.detail?.trim() || undefined,
        }
      : {
          patientLat: loc.lat,
          patientLng: loc.lng,
          patientAddress: loc.detail?.trim() || undefined,
        };

  /**
   * Extraction OK : la liste des pharmacies s'affiche directement (le GPS
   * sert au classement par distance). Le patient choisit sa pharmacie, puis
   * règle la livraison et le paiement.
   */
  const continueToStep1 = async (rxId: string) => {
    setPendingRx(rxId);
    setQuotes(null);
    setQuotesError(null);
    setSelectedQuote(null);
    setFulfillment("delivery");
    // Lieu déjà choisi avant la photo : on l'utilise directement.
    if (deliveryLoc) {
      await loadQuotes(rxId, deliveryLoc);
      return;
    }
    const pos = await getGeo();
    if (!pos) {
      // Sans position, on demande un quartier avant d'afficher les pharmacies.
      setDeliveryLoc(null);
      setPhase(2);
      return;
    }
    const loc: DeliveryLocation = { mode: "gps", lat: pos.lat, lng: pos.lng };
    setDeliveryLoc(loc);
    await loadQuotes(rxId, loc);
  };

  /** Étape 2 : devis classés (100% en premier), avec prix et suggestions. */
  const loadQuotes = async (rxId: string, loc: DeliveryLocation) => {
    if (!rxId || !loc) return;
    setQuoting(true);
    setQuotesError(null);
    setPhase(2);
    try {
      // Le patient vient de confirmer la lecture IA en demandant les
      // pharmacies : l'ordonnance passe de `extracted` à `verified`, ce qui
      // débloque le paiement à l'étape checkout.
      await markVerifiedFn({ data: { prescriptionId: rxId } }).catch(() => undefined);
      const res = (await quoteFn({
        data: { prescriptionId: rxId, ...locData(loc), fulfillmentMethod: "delivery" },
      })) as { quotes: Quote[] };
      setQuotes(res.quotes);
    } catch (err) {
      // La recherche a échoué : le patient peut réessayer ou changer de secteur.
      setQuotes(null);
      setQuotesError(err instanceof Error ? err.message : t("scan.error"));
    } finally {
      setQuoting(false);
    }
  };

  /** Choix de la pharmacie : le mode (livraison/retrait) vient juste après. */
  const choosePharmacy = (quote: Quote) => {
    setSelectedQuote(quote);
    setPhase(3);
  };

  /**
   * Étape 3 : la commande est créée chez la pharmacie retenue (le stock est
   * relu à la création), puis ouvre le paiement.
   */
  const confirmOrder = async () => {
    if (!pendingRx || !selectedQuote || !deliveryLoc || creating) return;
    setCreating(true);
    try {
      const created = (await createFn({
        data: {
          prescriptionId: pendingRx,
          pharmacyId: selectedQuote.pharmacyId,
          ...locData(deliveryLoc),
          fulfillmentMethod: fulfillment,
        },
      })) as { reservationId: string };
      setPhase(4);
      setPendingRx(null);
      setQuotes(null);
      setSelectedQuote(null);
      router.navigate({
        to: "/app/reservations/$id/checkout",
        params: { id: created.reservationId },
      });
    } catch (err) {
      // Stock épuisé entre-temps le plus souvent : le patient revient à la
      // liste, qui recalcule les disponibilités.
      toast.error(err instanceof Error ? err.message : t("scan.error"));
    } finally {
      setCreating(false);
    }
  };

  /** Retour à la liste des pharmacies depuis l'étape livraison. */
  const backToPharmacies = () => {
    setSelectedQuote(null);
    setPhase(2);
  };

  /** Changer de secteur : on revient au choix du lieu puis on relance les devis. */
  const changeArea = () => {
    setQuotes(null);
    setQuotesError(null);
    setSelectedQuote(null);
    setDeliveryLoc(null);
    setPhase(2);
  };

  const submitManualDate = async () => {
    if (!correction) return;
    const iso = parseFlexibleDate(manualDate);
    if (!iso) {
      toast.error(t("rxDate.notReadable"));
      return;
    }
    const status = rxDateStatus(iso);
    if (status === "expired") {
      toast.error(t("rxDate.blockExpired"));
      return;
    }
    if (status === "future") {
      toast.error(t("rxDate.blockFuture"));
      return;
    }

    try {
      await saveRxDate({
        data: { prescriptionId: correction.rxId, date: iso, raw: manualDate },
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("scan.error"));
      return;
    }

    toast.success(t("rxDate.saved"));
    setCorrection(null);
    await continueToStep1(correction.rxId);
  };

  const run = async (file: File, existingRxId: string | null = null) => {
    setLastFile(file);
    setFailedRxId(null);
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(!isPdf && file.type.startsWith("image/") ? URL.createObjectURL(file) : null);
    setPdfName(isPdf ? file.name : null);
    setFailed(null);
    setReview(null);
    setCorrection(null);
    setRunning(true);
    setPhase(1);

    let rxId: string | null = existingRxId;
    try {
      if (!rxId) {
        const uploaded = await uploadPrescriptionFile(file);
        const inserted = await createFromUpload({
          data: { path: uploaded.path, mime: uploaded.mime || file.type || "image/jpeg" },
        });
        rxId = inserted.id;
      }

      const res = (await extract({ data: { prescriptionId: rxId } })) as ExtractionResult;
      setPhase(1);
      setExtraction({
        confidence: res.confidence,
        count: res.count,
        dateStatus: res.dateStatus,
        meds: res.medicines ?? [],
      });

      if (res.blocking) {
        // Document non reconnu ou aucun médicament lisible : un humain doit regarder.
        await flagForReview({
          data: {
            prescriptionId: rxId,
            reason: res.reasons[0] ?? "Document suspect",
            reasons: res.reasons.map((r) => r.slice(0, 300)),
            severity: res.severity,
            details: {
              confidence: res.confidence,
              authenticityScore: res.authenticityScore,
              dateStatus: res.dateStatus,
              dateRaw: res.prescriptionDateRaw,
              medicinesCount: res.count,
              unreadableZones: res.unreadableZones,
              inconsistencies: res.inconsistencies,
              qualityNotes: res.qualityNotes,
            },
          },
        });
        setReview(res.reasons.join(" · "));
        return;
      }

      // Doutes non bloquants (confiance moyenne, incohérence mineure) :
      // l'équipe vérifie en arrière-plan, le patient continue sa commande.
      if (res.severity === "moderate") {
        void flagForReview({
          data: {
            prescriptionId: rxId,
            reason: res.reasons[0] ?? "Vérification recommandée",
            reasons: res.reasons.map((r) => r.slice(0, 300)),
            severity: res.severity,
            details: {
              confidence: res.confidence,
              authenticityScore: res.authenticityScore,
              dateStatus: res.dateStatus,
              dateRaw: res.prescriptionDateRaw,
              medicinesCount: res.count,
              unreadableZones: res.unreadableZones,
              inconsistencies: res.inconsistencies,
              qualityNotes: res.qualityNotes,
            },
          },
        }).catch(() => undefined);
      }

      // Le patient valide lui-meme la lecture avant de quitter cet ecran :
      // les pharmacies n'apparaissent qu'apres son clic explicite.
      setPendingRx(rxId);
      setPhase(1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("scan.error");
      if (rxId) {
        try {
          await flagForReview({
            data: {
              prescriptionId: rxId,
              reason: msg.slice(0, 200),
              reasons: [`Traitement interrompu : ${msg}`.slice(0, 300)],
              severity: "moderate",
            },
          });
          setReview(`Traitement interrompu : ${msg}`);
          return;
        } catch {
          // fall through to the plain error state
        }
      }
      setFailed(msg);
      if (rxId) setFailedRxId(rxId);
    } finally {
      setRunning(false);
    }
  };

  /**
   * Progression : 1 lecture → 2 vérification → 3 pharmacie → 4 livraison et
   * paiement. La phase 2 couvre la liste des pharmacies (ou le choix du
   * secteur si le GPS est refusé) ; la phase 3 couvre la livraison.
   */
  const stateOf = (n: 1 | 2 | 3 | 4): StepState => {
    if (failed && phase === 1 && n === 1) return "error";
    if (phase === 1) return n === 1 ? "active" : "pending";
    if (phase === 2) return n <= 2 ? "done" : n === 3 ? "active" : "pending";
    if (phase === 3) return n <= 3 ? "done" : "active";
    if (phase === 4) return "done";
    return "pending";
  };

  const steps = [
    { icon: <ScanLine className="h-4 w-4" />, label: t("auto.step1"), state: stateOf(1) },
    { icon: <ShieldCheck className="h-4 w-4" />, label: t("auto.step2"), state: stateOf(2) },
    { icon: <Store className="h-4 w-4" />, label: t("auto.step3"), state: stateOf(3) },
    { icon: <Truck className="h-4 w-4" />, label: t("auto.step4"), state: stateOf(4) },
  ];

  const reset = () => {
    setPhase(0);
    setFailed(null);
    setLastFile(null);
    setFailedRxId(null);
    setReview(null);
    setCorrection(null);
    setPendingRx(null);
    setDeliveryLoc(null);
    setFulfillment("delivery");
    setQuotes(null);
    setQuoting(false);
    setQuotesError(null);
    setSelectedQuote(null);
    setCreating(false);
    setExtraction(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setPdfName(null);
  };

  /** Lieu retenu, résumé en une ligne (quartier ou position GPS + précision). */
  const locationLabel = deliveryLoc
    ? [
        deliveryLoc.mode === "neighborhood" ? deliveryLoc.name : t("delivery.positionOk"),
        deliveryLoc.detail?.trim(),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  /** Médicaments lus par l'IA (mêmes lignes pour toutes les pharmacies). */
  const firstQuote = quotes?.[0];
  const matchedNames = firstQuote?.matched.map((m) => m.name) ?? [];
  const missingNames = firstQuote?.missing.map((m) => m.name) ?? [];
  const medNames = Array.from(new Set([...matchedNames, ...missingNames]));

  /** Couleur de la pastille de confiance IA. */
  const confidenceTone =
    extraction && extraction.confidence >= 85
      ? "bg-success/15 text-success"
      : extraction && extraction.confidence >= 60
        ? "bg-warning/15 text-warning"
        : "bg-destructive/15 text-destructive";

  /**
   * Ordonnance supprimée entre la lecture et le devis (nettoyage, autre
   * appareil) : réessayer avec le même identifiant échouera toujours.
   */
  const rxUnavailable = quotesError ? /introuvable/i.test(quotesError) : false;

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 py-8">
      {/* Masqués visuellement mais présents dans le flux : iOS Safari ignore
          les inputs `display:none` et n'ouvre alors pas le sélecteur. */}
      <input
        ref={cameraRef}
        id="scan-camera-input"
        type="file"
        accept="image/*"
        capture="environment"
        className="pointer-events-none fixed left-0 top-0 h-px w-px overflow-hidden opacity-0"
        onChange={(e) => {
          pickerOpen.current = false;
          const f = e.target.files?.[0];
          // Vide l'input : sans cela, rechoisir la même image ne déclencherait
          // pas de nouvel événement « change » (rien ne se passerait).
          e.target.value = "";
          if (f) void run(f);
        }}
      />
      <input
        ref={inputRef}
        id="scan-file-input"
        type="file"
        accept="image/*"
        className="pointer-events-none fixed left-0 top-0 h-px w-px overflow-hidden opacity-0"
        onChange={(e) => {
          pickerOpen.current = false;
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void run(f);
        }}
      />
      <input
        ref={pdfRef}
        id="scan-pdf-input"
        type="file"
        accept="application/pdf,.pdf"
        className="pointer-events-none fixed left-0 top-0 h-px w-px overflow-hidden opacity-0"
        onChange={(e) => {
          pickerOpen.current = false;
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void run(f);
        }}
      />

      {/* Lieu de livraison demandé au moment de photographier l'ordonnance. */}
      {locPromptOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
          <div
            className="absolute inset-0 bg-black/50"
            onClick={() => {
              setLocPromptOpen(false);
              setPendingCapture(null);
            }}
          />
          <div className="relative w-full max-w-md rounded-3xl border border-border bg-background p-5 shadow-2xl">
            <div className="flex items-center gap-2">
              <MapPin className="h-5 w-5 text-primary" />
              <h2 className="font-display text-lg">{t("scan.locationTitle")}</h2>
              <SpeakButton
                text={`${t("scan.locationTitle")}. ${t("scan.locationHint")}`}
                phrase="scan.location"
                className="ml-auto"
              />
            </div>
            <p className="mt-1 text-sm text-foreground/70">{t("scan.locationHint")}</p>
            <div className="mt-4">
              <DeliveryLocationPicker
                value={promptLoc}
                onChange={setPromptLoc}
                autoLocate={false}
              />
            </div>
            <div className="mt-5 flex gap-2">
              <Button
                variant="ghost"
                className="flex-1 rounded-full"
                onClick={() => {
                  setLocPromptOpen(false);
                  setPendingCapture(null);
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                className="flex-1 rounded-full"
                onClick={confirmLocationPrompt}
                disabled={!promptLoc}
              >
                {pendingCapture ? (
                  <Camera className="mr-2 h-4 w-4" />
                ) : (
                  <Check className="mr-2 h-4 w-4" />
                )}
                {t("scan.locationContinue")}
              </Button>
            </div>
            {!promptLoc && (
              <p className="mt-2 text-center text-xs text-foreground/60">
                {t("delivery.chooseFirst")}
              </p>
            )}
          </div>
        </div>
      )}

      {phase === 0 && !failed && !review && !correction && (
        <>
          <div className="w-full overflow-hidden rounded-[2rem] border border-emerald-300/20 bg-gradient-to-br from-emerald-700/85 via-emerald-900/85 to-[#06251b] p-5 shadow-2xl shadow-emerald-950/50 md:p-7">
            <div className="flex items-center gap-2">
              <img
                src="/icons3d/robot.png"
                alt=""
                className="h-9 w-9 drop-shadow-lg"
              />
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[11px] font-bold text-white backdrop-blur">
                <ScanLine className="h-3.5 w-3.5 text-emerald-300" />
                {t("scan.badge")}
              </span>
            </div>
            <div className="relative mt-3 min-h-[176px]">
              <img
                src="/icons3d/rx.png"
                alt=""
                className="pointer-events-none absolute right-0 top-0 w-32 drop-shadow-[0_16px_26px_rgba(0,0,0,0.45)] md:w-40"
              />
              <img
                src="/icons3d/bottle.png"
                alt=""
                className="pointer-events-none absolute bottom-0 right-2 w-16 drop-shadow-lg md:w-20"
              />
              <h1 className="relative max-w-[62%] text-[2rem] font-extrabold leading-[1.08] tracking-tight text-white md:text-4xl">
                <ScanHighlight />
              </h1>
              <p className="relative mt-3 max-w-[68%] text-sm leading-relaxed text-emerald-100/75">
                {t("scan.subtitle")}
              </p>
            </div>
            <div className="mt-5 space-y-2.5">
              <button
                type="button"
                onClick={() => startCapture("camera")}
                className="flex min-h-14 w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-emerald-300 to-emerald-500 px-5 text-[15px] font-extrabold text-emerald-950 shadow-[0_14px_34px_-12px_rgba(52,227,164,0.9)] transition active:scale-[0.98]"
              >
                <img src="/icons3d/camera.png" alt="" className="h-7 w-7" />
                {t("scan.takePhoto")}
              </button>
              <button
                type="button"
                onClick={() => startCapture("file")}
                className="flex min-h-14 w-full items-center justify-center gap-2 rounded-full border border-emerald-200/25 bg-white/[0.05] px-5 text-[15px] font-bold text-white backdrop-blur-xl transition hover:border-emerald-200/50"
              >
                <Upload className="h-5 w-5 text-emerald-200" />
                {t("scan.fromGallery")}
              </button>
              <button
                type="button"
                onClick={() => startCapture("pdf")}
                className="flex min-h-14 w-full items-center justify-center gap-2 rounded-full border border-emerald-200/25 bg-white/[0.05] px-5 text-[15px] font-bold text-white backdrop-blur-xl transition hover:border-emerald-200/50"
              >
                <FileText className="h-5 w-5 text-emerald-200" />
                {t("scan.fromPdf")}
              </button>
            </div>
            <div className="mt-5 flex items-start gap-3 rounded-2xl border border-emerald-200/20 bg-white/[0.05] p-4 backdrop-blur-xl">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-300/15">
                <Lightbulb className="h-5 w-5 text-amber-300" />
              </span>
              <div>
                <p className="text-sm font-bold text-white">
                  {t("scan.tipTitle")}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-emerald-100/70">
                  {t("scan.tipBody")}
                </p>
              </div>
            </div>
          </div>
          <div className="mt-4 flex items-center justify-center gap-3">
            <Link
              to="/app/otc"
              aria-label={t("nav.otc")}
              className="flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-white/5 text-emerald-100 transition hover:border-emerald-300/40"
            >
              <Pill className="h-5 w-5" />
            </Link>
            <SpeakButton
              className="h-12 w-12 rounded-full border border-white/15 bg-white/5"
              text={`${t("scan.locationTitle")}. ${t("scan.locationHint")}`}
              phrase="scan.location"
            />
          </div>
        </>
      )}

      {(phase > 0 || failed || review || correction) && (
        <div className="w-full">
          {previewUrl && (
            <img
              src={previewUrl}
              alt={t("scan.previewAlt")}
              className="mx-auto mb-6 max-h-52 rounded-2xl border border-border object-contain"
            />
          )}
          {pdfName && (
            <div className="mx-auto mb-6 flex max-w-sm items-center gap-3 rounded-2xl border border-border bg-muted/30 px-4 py-3 text-left">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10">
                <FileText className="h-5 w-5 text-primary" />
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{pdfName}</p>
                <p className="text-xs text-foreground/60">{t("scan.pdfSelected")}</p>
              </div>
            </div>
          )}
          <AutoFlowProgress steps={steps} />

          {running && !correction && (
            <div
              className="mt-4 flex items-center justify-center gap-2 text-sm text-foreground/70"
              role="status"
              aria-live="polite"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("scan.aiAnalyzing")}
            </div>
          )}

          {correction && (
            <div className="mt-6 space-y-4 text-center">
              <div className="flex items-center justify-center gap-2">
                <Calendar className="h-5 w-5 text-accent" />
                <h3 className="font-display text-lg">{t("auto.correctionTitle")}</h3>
              </div>
              <p className="text-sm text-foreground/70">{t("auto.correctionDateHint")}</p>
              {correction.reasons.length > 0 && (
                <ul className="mx-auto max-w-sm space-y-1 rounded-2xl border border-warning/20 bg-warning/5 p-3 text-left text-xs text-foreground/70">
                  {correction.reasons.map((r, i) => (
                    <li key={i}>• {r}</li>
                  ))}
                </ul>
              )}
              <div className="space-y-2 text-left">
                <Label htmlFor="manual-date">{t("rxDate.title")}</Label>
                <Input
                  id="manual-date"
                  value={manualDate}
                  onChange={(e) => setManualDate(e.target.value)}
                  placeholder={t("auto.datePlaceholder")}
                  disabled={running}
                />
              </div>
              {correction.needsRetake && (
                <div className="rounded-2xl border border-warning/20 bg-warning/5 p-3 text-xs text-foreground/70">
                  {t("auto.retakeHint")}
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  onClick={submitManualDate}
                  disabled={running || !manualDate.trim()}
                  className="flex-1 rounded-full"
                >
                  <Check className="mr-2 h-4 w-4" />
                  {t("common.confirm")}
                </Button>
                <Button
                  onClick={() => {
                    setCorrection(null);
                    reset();
                    openCamera();
                  }}
                  variant="ghost"
                  className="rounded-full"
                >
                  <Camera className="mr-2 h-4 w-4" />
                  {t("auto.retakePhoto")}
                </Button>
              </div>
            </div>
          )}

          {pendingRx && !correction && !review && !failed && !quotes && !quoting && !quotesError && (
            <div className="mt-6 space-y-4">
              {extraction && extraction.meds.length > 0 && (
                <div className="rounded-2xl border border-border bg-muted/30 px-4 py-3 text-left">
                  <div className="flex items-center gap-2">
                    <ScanLine className="h-4 w-4 shrink-0 text-primary" />
                    <p className="text-sm font-medium">
                      {t("pharmacies.aiRead", { count: extraction.count })}
                    </p>
                    <span
                      className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${confidenceTone}`}
                    >
                      {t("pharmacies.aiConfidence", {
                        confidence: Math.round(extraction.confidence),
                      })}
                    </span>
                  </div>
                  <ul className="mt-2 space-y-1">
                    {extraction.meds.map((m, i) => (
                      <li key={`${m.name}-${i}`} className="flex items-baseline justify-between gap-2 text-sm">
                        <span className="min-w-0 truncate">
                          {m.name}
                          {m.strength ? <span className="text-foreground/60"> · {m.strength}</span> : null}
                        </span>
                        {m.quantity ? <span className="shrink-0 text-foreground/60">{m.quantity}</span> : null}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-foreground/60">{t("scan.checkMedsHint", "Vérifiez les médicaments ci-dessus avant de commander : corrigez si l'IA s'est trompée.")}</p>
                </div>
              )}
              {!deliveryLoc && (
                <>
                  <div className="text-center">
                    <div className="flex items-center justify-center gap-2">
                      <MapPin className="h-5 w-5 text-accent" />
                      <h3 className="font-display text-lg">{t("delivery.positionTitle")}</h3>
                    </div>
                    <p className="mt-1 text-sm text-foreground/70">{t("delivery.positionHint")}</p>
                  </div>
                  <DeliveryLocationPicker value={deliveryLoc} onChange={setDeliveryLoc} />
                </>
              )}
              <Button
                onClick={() => deliveryLoc && pendingRx && loadQuotes(pendingRx, deliveryLoc)}
                disabled={!deliveryLoc}
                className="w-full rounded-full"
                size="lg"
              >
                <Check className="mr-2 h-4 w-4" />
                {t("pharmacies.seePharmacies")}
              </Button>
            </div>
          )}

          {pendingRx && !correction && !review && !failed && !quotes && quoting && (
            <div className="mt-6 flex items-center justify-center gap-2 text-sm text-foreground/70">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("pharmacies.searching")}
            </div>
          )}

          {pendingRx && !correction && !review && !failed && !quotes && !quoting && quotesError && (
            <div className="mt-6 space-y-3 text-center">
              <p className="text-sm text-destructive">{quotesError}</p>
              {!rxUnavailable && (
                <Button
                  onClick={() => deliveryLoc && pendingRx && loadQuotes(pendingRx, deliveryLoc)}
                  disabled={!deliveryLoc}
                  className="w-full rounded-full"
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  {t("auto.retry")}
                </Button>
              )}
              <Button onClick={reset} className="w-full rounded-full">
                <RotateCcw className="mr-2 h-4 w-4" />
                {t("scan.startOver")}
              </Button>
              <Button onClick={changeArea} variant="ghost" className="w-full rounded-full">
                {t("delivery.change")}
              </Button>
            </div>
          )}

          {pendingRx && quotes && !selectedQuote && !correction && !review && !failed && (
            <div className="mt-6 space-y-4">
              <div className="text-center">
                <div className="flex items-center justify-center gap-2">
                  <Store className="h-5 w-5 text-accent" />
                  <h3 className="font-display text-lg">{t("pharmacies.title")}</h3>
                </div>
                <p className="mt-1 text-sm text-foreground/70">{t("pharmacies.hint")}</p>
              </div>
              {extraction && extraction.count > 0 && (
                <div className="rounded-2xl border border-border bg-muted/30 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <ScanLine className="h-4 w-4 shrink-0 text-primary" />
                    <p className="text-sm font-medium">
                      {t("pharmacies.aiRead", { count: extraction.count })}
                    </p>
                    <span
                      className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${confidenceTone}`}
                    >
                      {t("pharmacies.aiConfidence", {
                        confidence: Math.round(extraction.confidence),
                      })}
                    </span>
                  </div>
                  {medNames.length > 0 && (
                    <details className="mt-2 text-xs text-foreground/70">
                      <summary className="cursor-pointer select-none font-medium text-foreground/80">
                        {t("pharmacies.seeMeds")}
                      </summary>
                      <ul className="mt-1 space-y-0.5">
                        {medNames.map((name, i) => (
                          <li key={`${name}-${i}`}>• {name}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              )}
              {quotes.length === 0 && (
                <p className="rounded-2xl border border-border p-4 text-center text-sm text-foreground/70">
                  {t("pharmacies.empty")}
                </p>
              )}
              {quotes.map((q) => (
                <div
                  key={q.pharmacyId}
                  className={`rounded-2xl border p-4 ${
                    q.isFull ? "border-success/40 bg-success/5" : "border-border"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold">{q.name}</p>
                      <p className="mt-1 inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                        <ShieldCheck className="h-3 w-3" />
                        {t("pharmacies.partner")}
                      </p>
                      <p className="text-xs text-foreground/60">
                        {q.distanceKm} km
                        {q.address ? ` · ${q.address}` : ""}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${
                        q.isFull
                          ? "bg-success/15 text-success"
                          : "bg-warning/15 text-warning"
                      }`}
                    >
                      {q.isFull
                        ? t("pharmacies.full")
                        : `${q.matchedCount}/${q.matchedCount + q.missingCount}`}
                    </span>
                  </div>
                  <dl className="mt-2 space-y-0.5 text-sm tabular-nums">
                    <div className="flex justify-between">
                      <dt className="text-foreground/60">{t("pay.items")}</dt>
                      <dd>{formatAmount(q.itemsTotal)}</dd>
                    </div>
                  </dl>
                  <p className="mt-1 text-xs text-foreground/60">
                    {t("pharmacies.deliveryLater")}
                  </p>
                  {q.missing.length > 0 && (
                    <div className="mt-2 text-xs text-foreground/70">
                      <p className="font-semibold">{t("pharmacies.missing")}</p>
                      <ul className="mt-1 space-y-1">
                        {q.missingItems.map((m) => (
                          <li key={m.itemId}>
                            • {m.name}
                            {m.alternatives.length > 0 && (
                              <span className="text-foreground/60">
                                {" "}
                                — {t("pharmacies.availableAt")}{" "}
                                {m.alternatives
                                  .map(
                                    (a) =>
                                      `${a.name} (${formatAmount(a.price)} · ${a.distanceKm} km)`,
                                  )
                                  .join(", ")}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <Button
                    onClick={() => choosePharmacy(q)}
                    className="mt-3 w-full rounded-full"
                  >
                    <Check className="mr-2 h-4 w-4" />
                    {t("pharmacies.choose")}
                  </Button>
                </div>
              ))}
              <Button onClick={changeArea} variant="ghost" className="w-full rounded-full">
                {t("pharmacies.retry")}
              </Button>
            </div>
          )}

          {pendingRx && selectedQuote && !correction && !review && !failed && (
            <div className="mt-6 space-y-4">
              <div className="text-center">
                <div className="flex items-center justify-center gap-2">
                  <Truck className="h-5 w-5 text-accent" />
                  <h3 className="font-display text-lg">{t("delivery.stepTitle")}</h3>
                </div>
                <p className="mt-1 text-sm text-foreground/70">
                  {t("delivery.stepHint", { name: selectedQuote.name })}
                </p>
              </div>

              <div className="flex items-start gap-3 rounded-2xl border border-border px-4 py-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-primary">
                  <Store className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{selectedQuote.name}</div>
                  {selectedQuote.address && (
                    <div className="flex items-center gap-1 truncate text-xs text-muted-foreground">
                      <MapPin className="h-3 w-3 shrink-0" />
                      {selectedQuote.address}
                    </div>
                  )}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {selectedQuote.distanceKm} km
                </span>
              </div>

              <p className="text-sm text-foreground/70">{t("pay.fulfillment")}</p>
              <div className="grid grid-cols-2 gap-2">
                {(["delivery", "pickup"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setFulfillment(m)}
                    aria-pressed={fulfillment === m}
                    disabled={creating}
                    className={`flex items-center justify-center gap-2 rounded-2xl border px-4 py-3 text-sm transition-colors ${
                      fulfillment === m
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border text-foreground/60"
                    }`}
                  >
                    {m === "delivery" ? <Bike className="h-4 w-4" /> : <Store className="h-4 w-4" />}
                    {m === "delivery" ? t("pay.deliverHome") : t("pay.pickupSelf")}
                  </button>
                ))}
              </div>
              {fulfillment === "pickup" && (
                <p className="text-center text-xs text-foreground/60">{t("pay.pickupHint")}</p>
              )}

              {fulfillment === "delivery" ? (
                <div className="flex items-center gap-2 rounded-2xl border border-border px-4 py-3">
                  <MapPin className="h-4 w-4 shrink-0 text-primary" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-muted-foreground">{t("delivery.where")}</p>
                    <p className="truncate text-sm font-medium">
                      {locationLabel || t("delivery.chooseFirst")}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-border px-4 py-3">
                  <p className="text-xs text-muted-foreground">{t("delivery.pickupTitle")}</p>
                  <p className="truncate text-sm font-medium">{selectedQuote.name}</p>
                  {selectedQuote.address && (
                    <p className="truncate text-xs text-foreground/60">{selectedQuote.address}</p>
                  )}
                </div>
              )}

              <dl className="space-y-1 rounded-2xl border border-border px-4 py-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-foreground/60">{t("pay.items")}</dt>
                  <dd className="tabular-nums">{formatAmount(selectedQuote.itemsTotal)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-foreground/60">{t("pay.delivery")}</dt>
                  <dd className="tabular-nums">
                    {formatAmount(fulfillment === "pickup" ? 0 : selectedQuote.deliveryFee)}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-foreground/60">{t("pay.orderFee")}</dt>
                  <dd className="tabular-nums">
                    {formatAmount(selectedQuote.orderFee ?? ORDER_FEE)}
                  </dd>
                </div>
                <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
                  <dt>{t("pay.total")}</dt>
                  <dd className="tabular-nums">
                    {formatAmount(
                      selectedQuote.itemsTotal +
                        (fulfillment === "pickup" ? 0 : selectedQuote.deliveryFee) +
                        (selectedQuote.orderFee ?? ORDER_FEE),
                    )}
                  </dd>
                </div>
              </dl>

              <Button
                onClick={confirmOrder}
                disabled={creating || !deliveryLoc}
                className="w-full rounded-full"
                size="lg"
              >
                {creating ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Check className="mr-2 h-4 w-4" />
                )}
                {t("delivery.continueToPayment")}
              </Button>
              <Button
                onClick={backToPharmacies}
                variant="ghost"
                className="w-full rounded-full"
                disabled={creating}
              >
                {t("pharmacies.change")}
              </Button>
            </div>
          )}

          {review && !correction && (
            <div className="mt-6 space-y-3 text-center">
              <ShieldAlert className="mx-auto h-8 w-8 text-warning" />
              <p className="text-sm text-foreground">{t("auto.review")}</p>
              <ul className="mx-auto max-w-sm space-y-1 rounded-2xl border border-warning/20 bg-warning/5 p-3 text-left text-xs text-foreground/70">
                {review.split(" · ").map((r, i) => (
                  <li key={i}>• {r}</li>
                ))}
              </ul>
              <Button onClick={reset} variant="ghost" className="rounded-full">
                {t("auto.retry")}
              </Button>
            </div>
          )}

          {failed && !correction && (
            <div className="mt-6 space-y-3 text-center">
              <p className="text-sm text-destructive">{failed}</p>
              {lastFile && (
                <Button
                  onClick={() => void run(lastFile, failedRxId)}
                  disabled={running}
                  className="w-full rounded-full"
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  {t("auto.retry")}
                </Button>
              )}
              <Button onClick={reset} disabled={running} variant="ghost" className="w-full rounded-full">
                <Camera className="mr-2 h-4 w-4" />
                {t("scan.startOver")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Titre du scan avec le mot-clé en jaune, comme dans la maquette 3D. */
function ScanHighlight() {
  const { t } = useTranslation();
  const title = t("scan.title");
  const highlight = t("scan.heroHighlight");
  const index = highlight ? title.indexOf(highlight) : -1;
  if (index < 0) return <>{title}</>;
  return (
    <>
      {title.slice(0, index)}
      <span className="text-amber-300">{highlight}</span>
      {title.slice(index + highlight.length)}
    </>
  );
}

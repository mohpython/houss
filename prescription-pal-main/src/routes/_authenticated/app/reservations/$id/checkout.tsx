import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { getReservationCheckout } from "@/lib/reservations.functions";
import { useServerFn } from "@tanstack/react-start";
import { startOrangePayment, getOrangePaymentStatus } from "@/lib/payment.functions";
import { setFulfillmentMethod } from "@/lib/fulfillment.functions";
import { DELIVERY_FEE, ORDER_FEE, canPayPrescription, formatAmount, prescriptionPayBlock } from "@/lib/payment-config";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Bike, Check, Loader2, MapPin, Store } from "lucide-react";
import { Capacitor } from "@capacitor/core";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import i18n from "@/i18n";
import { MissingItemsPanel, type MissingEntry } from "@/components/MissingItemsPanel";
import { Checkbox } from "@/components/ui/checkbox";
import { SpeakButton } from "@/components/speak-button";

export const Route = createFileRoute("/_authenticated/app/reservations/$id/checkout")({
  head: () => ({
    meta: [
      { title: i18n.t("meta.checkoutTitle") },
      { name: "description", content: i18n.t("meta.checkoutDesc") },
      { property: "og:title", content: i18n.t("meta.checkoutTitle") },
      {
        property: "og:description",
        content: i18n.t("meta.checkoutDesc"),
      },
    ],
  }),
  component: Checkout,
});

type Row = {
  id: string;
  items_total: number | null;
  delivery_fee: number | null;
  order_fee: number | null;
  total_amount: number | null;
  payment_status: string;
  orange_enabled: boolean;
  fulfillment_method: string;
  patient_address: string | null;
  patient_phone: string | null;
  is_partial: boolean | null;
  missing_items: MissingEntry[] | null;
  prescription_id: string;
  neighborhood_id: string | null;
  patient_lat: number | null;
  patient_lng: number | null;
  pharmacies: { name: string; address: string | null } | null;
  prescriptions: { status: string; review_status: string | null } | null;
  reservation_items: Array<{
    id: string;
    unit_price: number | null;
    prescription_items: {
      medicine_name_raw: string;
      strength: string | null;
      quantity: string | null;
    } | null;
  }>;
};

/** Total des articles, independent du mode de remise. */
function itemsOf(row: Row) {
  return Number(row.items_total ?? 0);
}

function Checkout() {
  const { t } = useTranslation();
  const { id } = Route.useParams();
  const router = useRouter();
  const [row, setRow] = useState<Row | null>(null);
  const [orangeBusy, setOrangeBusy] = useState(false);
  /** Le paiement est en cours sur la page Orange Money (onglet séparé). */
  const [waitingOrange, setWaitingOrange] = useState(false);
  /** Frais de commande acceptés : condition de paiement. */
  const [orderFeeOk, setOrderFeeOk] = useState(false);
  const startOrange = useServerFn(startOrangePayment);
  const checkOrange = useServerFn(getOrangePaymentStatus);
  const setMethodFn = useServerFn(setFulfillmentMethod);
  /**
   * Numero du dernier changement de mode demande. Une reponse arrivee pour un
   * numero anterieur est ignoree : sans cela, cliquer vite « livraison » puis
   * « retrait » pouvait reappliquer l'ancien mode.
   */
  const fulfillmentSeq = useRef(0);
  const pendingFulfillment = useRef<Promise<unknown> | null>(null);
  const payingRef = useRef(false);
  /** Onglet Orange Money ouvert, et minuteur de surveillance du paiement. */
  const orangeWindow = useRef<Window | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  /**
   * Ouvre la page Orange Money dans un onglet séparé. L'onglet est créé
   * pendant le clic (sinon le navigateur le bloque) ; il sera fermé
   * automatiquement dès que le paiement est confirmé.
   */
  const openOrangeWindow = (): Window | null => {
    let w: Window | null = null;
    try {
      w = window.open("", "saha-orange-money", "width=560,height=780");
    } catch {
      return null;
    }
    if (w) {
      try {
        const msg = t("pay.orange.waiting", "Redirection vers Orange Money…");
        w.document.title = msg;
        w.document.body.innerHTML = `<p style="font-family:system-ui,sans-serif;padding:24px;color:#334155">${msg}</p>`;
      } catch {
        /* fenêtre non accessible : la redirection suivante suffit */
      }
    }
    return w;
  };

  /**
   * Surveille le paiement tant que le patient est sur la page Orange Money.
   * Dès que la transaction est confirmée, l'onglet Orange se ferme et le
   * patient arrive directement sur le suivi de sa commande ; en cas d'échec,
   * il revient sur la page de paiement pour réessayer.
   */
  const watchOrangePayment = () => {
    stopPolling();
    const started = Date.now();
    pollRef.current = setInterval(async () => {
      // Filet de sécurité : on arrête de scruter au bout de 15 minutes.
      if (Date.now() - started > 15 * 60_000) {
        stopPolling();
        return;
      }
      try {
        const st = await checkOrange({ data: { reservationId: id } });
        const state = (st as { state?: string } | null)?.state;
        if (state === "SUCCESS") {
          stopPolling();
          try {
            orangeWindow.current?.close();
          } catch {
            /* l'onglet est déjà fermé */
          }
          orangeWindow.current = null;
          setWaitingOrange(false);
          setOrangeBusy(false);
          router.navigate({ to: "/app/reservations/$id/track", params: { id } });
          return;
        }
        if (state === "FAILED" || state === "EXPIRED" || state === "CANCELLED") {
          stopPolling();
          try {
            orangeWindow.current?.close();
          } catch {
            /* l'onglet est déjà fermé */
          }
          orangeWindow.current = null;
          // Sans cette remise à zéro, le bouton « Payer » restait inactif
          // après un échec tant que la page n'était pas rechargée.
          payingRef.current = false;
          setWaitingOrange(false);
          setOrangeBusy(false);
          toast.error(t("pay.orange.failed", "Le paiement n'a pas abouti."));
          void load();
        }
      } catch {
        // Erreur réseau passagère : on continue de scruter.
      }
    }, 3000);
  };

  const payOnline = async (popup: Window | null) => {
    if (payingRef.current) return;
    payingRef.current = true;
    setOrangeBusy(true);
    try {
      if (pendingFulfillment.current) {
        await pendingFulfillment.current;
      }
      const res = await startOrange({ data: { reservationId: id } });
      const paymentUrl = res?.paymentUrl;
      if (!paymentUrl) {
        throw new Error(t("pay.orange.noUrl", "Lien de paiement Orange Money indisponible."));
      }
      if (popup && !popup.closed) {
        orangeWindow.current = popup;
        popup.location.href = paymentUrl;
        setOrangeBusy(false);
        setWaitingOrange(true);
        watchOrangePayment();
      } else {
        // Pas d'onglet séparé (WebView Android ou popup bloqué par le
        // navigateur) : on surveille le paiement puis on ouvre la page Orange.
        // Sur Android, Capacitor ouvre le navigateur externe et cette page
        // reste active pour surveiller la confirmation ; sur le web, la page
        // courante est remplacée et la page de retour prend le relais.
        setOrangeBusy(false);
        setWaitingOrange(true);
        watchOrangePayment();
        window.location.href = paymentUrl;
      }
    } catch (err) {
      payingRef.current = false;
      try {
        popup?.close();
      } catch {
        /* déjà fermé */
      }
      orangeWindow.current = null;
      setWaitingOrange(false);
      setOrangeBusy(false);
      toast.error(err instanceof Error ? err.message : t("pay.error"));
    }
  };

  /** Ferme l'onglet Orange Money et revient à l'état initial. */
  const cancelOrange = () => {
    stopPolling();
    try {
      orangeWindow.current?.close();
    } catch {
      /* déjà fermé */
    }
    orangeWindow.current = null;
    setWaitingOrange(false);
    payingRef.current = false;
    setOrangeBusy(false);
    load();
  };

  /**
   * Choix du mode de remise. Le mode est enregistre, mais le paiement n'est
   * PAS déclenché automatiquement : le patient garde la main et clique
   * lui-même sur « Payer » quand il est prêt.
   */
  const chooseFulfillment = async (m: "delivery" | "pickup") => {
    const before = row;
    if (!before || payingRef.current) return;

    // Le mode est deja celui choisi : rien a enregistrer.
    if (before.fulfillment_method === m) return;

    // Application immediate : le bouton se selectionne dans la meme image, sans
    // attendre le serveur.
    const fee = m === "pickup" ? 0 : DELIVERY_FEE;
    const seq = ++fulfillmentSeq.current;
    const orderFee = Number(before.order_fee ?? ORDER_FEE);
    setRow({
      ...before,
      fulfillment_method: m,
      delivery_fee: fee,
      order_fee: orderFee,
      total_amount: itemsOf(before) + fee + orderFee,
    });

    const task = (async () => {
      try {
        const res = await setMethodFn({ data: { reservationId: id, method: m } });
        if (seq !== fulfillmentSeq.current) return;
        if (res) {
          setRow((r) =>
            r
              ? { ...r, delivery_fee: res.deliveryFee, total_amount: res.totalAmount }
              : r,
          );
        }
      } catch (err) {
        if (seq !== fulfillmentSeq.current) return;
        setRow(before);
        toast.error(err instanceof Error ? err.message : t("pay.error"));
      }
    })();
    pendingFulfillment.current = task;
    await task;
  };

  const load = async () => {
    const data = await getReservationCheckout({ data: { id } }).catch(() => null);
    const r = (data as unknown as Row) ?? null;
    setRow(r);
  };

  useEffect(() => {
    load();
    return () => stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!row) {
    return (
      <div className="mx-auto max-w-md space-y-3 px-6 py-10">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const settled = row.payment_status !== "unpaid";

  /**
   * Le paiement est possible pour une ordonnance validée (`verified`) ou lue
   * par l'IA et confirmée par le patient (`extracted`). Il reste bloqué
   * uniquement si l'analyse n'est pas finie, en cas de refus ou de nouvelle
   * photo demandée.
   */
  const payBlock = prescriptionPayBlock(row.prescriptions);
  const prescriptionVerified = canPayPrescription(row.prescriptions);
  const payBlockedText =
    payBlock === "failed"
      ? t("pay.rxFailed", "Votre ordonnance n'a pas été validée par notre équipe.")
      : payBlock === "retake"
        ? t(
            "pay.retakeNeeded",
            "Notre équipe vous demande de reprendre la photo de votre ordonnance avant de payer.",
          )
        : t(
            "pay.notVerified",
            "Votre ordonnance est en cours de vérification : le paiement sera disponible dès qu'elle sera prête.",
          );

  return (
    <div className="mx-auto max-w-md px-6 py-8">
      <div className="flex items-center gap-2">
        <h1 className="text-lg font-semibold">{t("pay.title")}</h1>
        <SpeakButton
          text={`${t("pay.title")}. ${t("pay.total")} ${formatAmount(row.total_amount)}. ${t("pay.fulfillment")}`}
          phrase="checkout.payment"
          className="ml-auto"
        />
      </div>

      <div className="mt-4 flex items-center gap-3 rounded-2xl border border-border px-4 py-3">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-primary"
          aria-hidden
        >
          <Store className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{row.pharmacies?.name}</div>
          {row.pharmacies?.address && (
            <div className="flex items-center gap-1 truncate text-xs text-muted-foreground">
              <MapPin className="h-3 w-3" />
              {row.pharmacies.address}
            </div>
          )}
        </div>
      </div>

      <ul className="mt-4 space-y-2">
        {row.reservation_items.map((i) => (
          <li
            key={i.id}
            className="flex items-center gap-3 rounded-2xl border border-border px-4 py-3"
          >
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-success/30 bg-success/10 text-success"
              aria-label={t("pay.available")}
            >
              <Check className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate text-sm">
              {i.prescription_items?.medicine_name_raw}
              {i.prescription_items?.strength && (
                <span className="ml-2 text-muted-foreground">{i.prescription_items.strength}</span>
              )}
            </span>
            <span className="shrink-0 text-right text-sm tabular-nums">
              {i.prescription_items?.quantity
                ? `${i.prescription_items.quantity} × ${formatAmount(i.unit_price ?? 0)}`
                : formatAmount(i.unit_price)}
            </span>
          </li>
        ))}
      </ul>

      {row.is_partial && (row.missing_items?.length ?? 0) > 0 && (
        <MissingItemsPanel
          className="mt-3"
          prescriptionId={row.prescription_id}
          missingItems={row.missing_items!}
          current={{
            neighborhoodId: row.neighborhood_id,
            lat: row.patient_lat,
            lng: row.patient_lng,
            address: row.patient_address,
          }}
        />
      )}

      {!settled && (
        <div className="mt-4">
          <p className="mb-2 text-sm text-foreground/70">{t("pay.fulfillment")}</p>
          <div className="grid grid-cols-2 gap-2">
            {(["delivery", "pickup"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => chooseFulfillment(m)}
                aria-pressed={row.fulfillment_method === m}
                className={`flex items-center justify-center gap-2 rounded-2xl border px-4 py-3 text-sm transition-colors ${
                  row.fulfillment_method === m
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border text-foreground/60"
                }`}
              >
                {m === "delivery" ? <Bike className="h-4 w-4" /> : <Store className="h-4 w-4" />}
                {m === "delivery" ? t("pay.deliverHome") : t("pay.pickupSelf")}
              </button>
            ))}
          </div>
          {row.fulfillment_method === "pickup" && (
            <p className="mt-2 text-center text-xs text-foreground/60">{t("pay.pickupHint")}</p>
          )}
          {row.fulfillment_method === "delivery" && row.patient_address && (
            <p className="mt-2 flex items-center justify-center gap-1.5 text-center text-xs text-foreground/70">
              <MapPin className="h-3.5 w-3.5 text-accent" />
              {row.patient_address}
            </p>
          )}
        </div>
      )}

      <dl className="mt-4 space-y-1 rounded-2xl border border-border px-4 py-3 text-sm">
        <div className="flex justify-between">
          <dt className="text-foreground/60">{t("pay.items")}</dt>
          <dd className="tabular-nums">{formatAmount(row.items_total)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-foreground/60">{t("pay.delivery")}</dt>
          <dd className="tabular-nums">{formatAmount(row.delivery_fee)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-foreground/60">{t("pay.orderFee")}</dt>
          <dd className="tabular-nums">{formatAmount(row.order_fee ?? ORDER_FEE)}</dd>
        </div>
        <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
          <dt>{t("pay.total")}</dt>
          <dd className="tabular-nums">{formatAmount(row.total_amount)}</dd>
        </div>
      </dl>

      {waitingOrange ? (
        <div className="mt-6 space-y-3 text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
          <p className="text-sm font-medium">
            {t(
              "pay.orange.waitingTitle",
              "Paiement en cours sur la page Orange Money",
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {Capacitor.isNativePlatform()
              ? t(
                  "pay.orange.waitingHintNative",
                  "Terminez le paiement sur la page Orange Money. Dès qu'il est confirmé, votre commande passe au suivi : revenez dans l'application SAHA Santé.",
                )
              : t(
                  "pay.orange.waitingHint",
                  "Terminez le paiement dans l'onglet Orange Money : cet onglet se fermera tout seul et vous arriverez sur le suivi de votre commande.",
                )}
          </p>
          <Button className="w-full rounded-full" variant="ghost" onClick={cancelOrange}>
            {t("pay.orange.cancel", "Annuler le paiement")}
          </Button>
        </div>
      ) : settled ? (
        <div className="mt-6 space-y-3 text-center">
          <p className="text-sm text-foreground/70">
            {row.payment_status === "paid" ? t("pay.paid") : t("pay.waiting")}
          </p>
          <Button
            className="w-full rounded-full"
            onClick={() => router.navigate({ to: "/app/reservations/$id/track", params: { id } })}
          >
            {t("pay.track")}
          </Button>
        </div>
      ) : (
        <div className="mt-6">
          {!prescriptionVerified ? (
            <p className="mb-3 text-center text-xs text-foreground/60">{payBlockedText}</p>
          ) : (
            <label
              htmlFor="order-fee-consent"
              className={`mb-3 flex cursor-pointer select-none items-start gap-3 rounded-2xl border px-4 py-3 text-left text-sm transition-colors ${
                orderFeeOk
                  ? "border-primary/50 bg-primary/5 text-foreground"
                  : "border-border text-foreground/80"
              }`}
            >
              <Checkbox
                id="order-fee-consent"
                checked={orderFeeOk}
                onCheckedChange={(v) => setOrderFeeOk(v === true)}
                className="mt-0.5 h-5 w-5 shrink-0"
              />
              <span>{t("pay.orderFeeAccept")}</span>
            </label>
          )}
          <Button
            className="w-full rounded-full"
            size="lg"
            disabled={orangeBusy || !prescriptionVerified || !orderFeeOk}
            onClick={() => {
              // Sur Android (WebView), pas d'onglet séparé : la page Orange
              // Money s'ouvre dans le navigateur du téléphone et cette page
              // continue de surveiller la confirmation du paiement.
              const popup = Capacitor.isNativePlatform() ? null : openOrangeWindow();
              void payOnline(popup);
            }}
          >
            {orangeBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {orangeBusy
              ? t("pay.orange.redirecting", "Redirection…")
              : `${t("pay.pay")} · ${formatAmount(row.total_amount)}`}
          </Button>
        </div>
      )}
    </div>
  );
}

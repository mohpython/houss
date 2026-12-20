import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  findNearbyPharmaciesPlaces,
  findNearbyPharmacies,
  createReservation,
} from "@/lib/pharmacy.functions";
import { getPrescriptionDetail, markPrescriptionVerified } from "@/lib/prescriptions.functions";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { MapPin, Star, Phone, Check, X, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { DeliveryLocationPicker, type DeliveryLocation } from "@/components/DeliveryLocationPicker";
import { useTranslation } from "react-i18next";

export const Route = createFileRoute("/_authenticated/app/prescriptions/$id/pharmacies")({
  component: Pharmacies,
});

type Pharm = {
  placeId: string;
  localPharmacyId: string | null;
  name: string;
  address: string;
  phone: string | null;
  rating: number | null;
  openNow: boolean | null;
  mapsUri: string | null;
  distanceKm: number | null;
  availableCount: number;
  totalItems: number;
  registered: boolean;
  availability: Array<{ itemId: string; name: string; available: boolean; price: number | null }>;
};

// Forme retournée par findNearbyPharmacies (base locale, sans Google)
type DbPharm = {
  id: string;
  name: string;
  address: string;
  city: string | null;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  rating: number | null;
  distanceKm: number | null;
  availableCount: number;
  totalItems: number;
  availability: Array<{ itemId: string; name: string; available: boolean; price: number | null }>;
};

/** Convertit une pharmacie de la base locale au format d'affichage commun. */
function dbToPharm(p: DbPharm): Pharm {
  return {
    placeId: `local-${p.id}`,
    localPharmacyId: p.id,
    name: p.name,
    address: p.city ? `${p.address}, ${p.city}` : p.address,
    phone: p.phone ?? null,
    rating: p.rating ?? null,
    openNow: null,
    mapsUri:
      p.lat != null && p.lng != null
        ? `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lng}#map=16/${p.lat}/${p.lng}`
        : null,
    distanceKm: p.distanceKm ?? null,
    availableCount: p.availableCount,
    totalItems: p.totalItems,
    registered: true,
    availability: p.availability,
  };
}

function Pharmacies() {
  const { id } = Route.useParams();
  const { t } = useTranslation();
  const router = useRouter();
  const [deliveryLoc, setDeliveryLoc] = useState<DeliveryLocation | null>(null);
  const findFn = useServerFn(findNearbyPharmaciesPlaces);
  const findDbFn = useServerFn(findNearbyPharmacies);
  const createRes = useServerFn(createReservation);
  const getDetail = useServerFn(getPrescriptionDetail);
  const markVerifiedFn = useServerFn(markPrescriptionVerified);
  const [pharms, setPharms] = useState<Pharm[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loc, setLoc] = useState<{ lat: number; lng: number } | null>(null);
  const [reserving, setReserving] = useState<string | null>(null);
  const [itemsAll, setItemsAll] = useState<string[]>([]);
  // null = unknown, true = current user owns the prescription, false = viewing someone else's (admin)
  const [isOwner, setIsOwner] = useState<boolean | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const detail = await getDetail({ data: { prescriptionId: id } });
        setItemsAll(detail.items.map((i) => i.id));
        setIsOwner(!!detail.rx && detail.isOwner);
      } catch {
        setItemsAll([]);
        setIsOwner(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const load = async (coords: { lat: number; lng: number }) => {
    setLoading(true);
    setPharms(null);
    try {
      const res = await findFn({
        data: { prescriptionId: id, lat: coords.lat, lng: coords.lng },
      });
      setPharms(res.pharmacies as Pharm[]);
    } catch {
      // Repli : recherche distante indisponible (ex. pas de clé Google),
      // on retombe sur les pharmacies enregistrées en base.
      try {
        const res = await findDbFn({
          data: { prescriptionId: id, lat: coords.lat, lng: coords.lng },
        });
        setPharms((res.pharmacies as unknown as DbPharm[]).map(dbToPharm));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("pharms.searchFailed"));
        setPharms([]);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!deliveryLoc) return;
    const c = { lat: deliveryLoc.lat, lng: deliveryLoc.lng };
    setLoc(c);
    void load(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryLoc?.mode, deliveryLoc?.lat, deliveryLoc?.lng]);

  const reserve = async (pharm: Pharm) => {
    if (!pharm.localPharmacyId) return;
    setReserving(pharm.placeId);
    try {
      const availIds = pharm.availability.filter((a) => a.available).map((a) => a.itemId);
      const ids = availIds.length > 0 ? availIds : itemsAll;
      // La réservation vaut confirmation de la lecture : l'ordonnance passe
      // de `extracted` à `verified` pour débloquer le paiement au checkout.
      await markVerifiedFn({ data: { prescriptionId: id } }).catch(() => undefined);
      const res = await createRes({
        data: {
          prescriptionId: id,
          pharmacyId: pharm.localPharmacyId,
          itemIds: ids,
          patientLat: deliveryLoc?.mode === "gps" ? deliveryLoc.lat : undefined,
          patientLng: deliveryLoc?.mode === "gps" ? deliveryLoc.lng : undefined,
          neighborhoodId:
            deliveryLoc?.mode === "neighborhood" ? deliveryLoc.neighborhoodId : undefined,
          patientAddress: deliveryLoc?.detail?.trim() || undefined,
        },
      });
      toast.success(t("pharms.resCreated"));
      router.navigate({ to: "/app/reservations/$id/checkout", params: { id: res.id } });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setReserving(null);
    }
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("pharms.title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("pharms.liveResults")}
          </p>
        </div>
      </div>

      <Card className="mt-6 p-4">
        <h2 className="mb-1 text-sm font-semibold">{t("delivery.where")}</h2>
        <p className="mb-3 text-xs text-muted-foreground">{t("delivery.whereHint")}</p>
        <DeliveryLocationPicker value={deliveryLoc} onChange={setDeliveryLoc} disabled={loading} />
      </Card>

      {isOwner === false && (
        <Card className="mt-6 border-warning/40 bg-warning/10 p-4 text-sm text-foreground">
          {t("pharms.notOwnerNote")}
        </Card>
      )}

      {!loc && !loading && (
        <Card className="mt-6 p-6 text-center text-sm text-muted-foreground">
          {t("delivery.chooseFirst")}
        </Card>
      )}

      <div className="mt-6 space-y-3">
        {loading && (
          <>
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </>
        )}
        {pharms?.length === 0 && (
          <Card className="p-8 text-center text-sm text-muted-foreground">
            {t("pharms.notFound")}
          </Card>
        )}
        {pharms?.map((p) => (
          <Card key={p.placeId} className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg font-semibold">{p.name}</h3>
                  {p.rating ? (
                    <span className="flex items-center gap-0.5 text-xs text-muted-foreground">
                      <Star className="h-3 w-3 fill-warning text-warning" /> {p.rating.toFixed(1)}
                    </span>
                  ) : null}
                  {p.openNow === true && (
                    <Badge variant="secondary" className="bg-success/10 text-success">
                      {t("pharms.open")}
                    </Badge>
                  )}
                  {p.openNow === false && (
                    <Badge variant="secondary" className="bg-muted text-muted-foreground">
                      {t("pharms.closed")}
                    </Badge>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <MapPin className="h-3 w-3" />
                    {p.address}
                  </span>
                  {p.phone && (
                    <a
                      href={`tel:${p.phone}`}
                      className="flex items-center gap-1 hover:text-primary"
                    >
                      <Phone className="h-3 w-3" />
                      {p.phone}
                    </a>
                  )}
                  {p.distanceKm != null && (
                    <span className="rounded-full bg-secondary px-2 py-0.5">
                      {p.distanceKm.toFixed(1)} km
                    </span>
                  )}
                </div>
              </div>
              {p.registered ? (
                <Badge
                  variant="secondary"
                  className={
                    p.availableCount === p.totalItems
                      ? "bg-success/10 text-success"
                      : p.availableCount > 0
                        ? "bg-warning/10 text-warning"
                        : "bg-destructive/10 text-destructive"
                  }
                >
                  {t("pharms.available", { n: p.availableCount, total: p.totalItems })}
                </Badge>
              ) : (
                <Badge variant="secondary" className="bg-muted text-muted-foreground">
                  {t("pharms.noStock")}
                </Badge>
              )}
            </div>

            {p.registered && p.availability.length > 0 && (
              <div className="mt-4 grid gap-1 text-sm sm:grid-cols-2">
                {p.availability.map((a) => (
                  <div
                    key={a.itemId}
                    className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-1.5"
                  >
                    <span className="flex items-center gap-2 truncate">
                      {a.available ? (
                        <Check className="h-3.5 w-3.5 text-success" />
                      ) : (
                        <X className="h-3.5 w-3.5 text-destructive" />
                      )}
                      <span className="truncate">{a.name}</span>
                    </span>
                    {a.price != null && (
                      <span className="text-xs text-muted-foreground">{a.price} FCFA</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="mt-4 flex flex-wrap gap-2">
              {p.registered && (
                <Button
                  onClick={() => reserve(p)}
                  disabled={reserving === p.placeId || p.availableCount === 0 || isOwner === false}
                  title={
                    isOwner === false ? t("pharms.ownerOnly") : undefined
                  }
                >
                  {reserving === p.placeId ? t("pharms.reserving") : t("pharms.reserveHere")}
                </Button>
              )}
              {p.phone && (
                <Button variant="outline" asChild>
                  <a href={`tel:${p.phone}`}>
                    <Phone className="mr-2 h-4 w-4" />
                    {t("pharms.call")}
                  </a>
                </Button>
              )}
              {p.mapsUri && (
                <Button variant="outline" asChild>
                  <a href={p.mapsUri} target="_blank" rel="noreferrer">
                    <ExternalLink className="mr-2 h-4 w-4" />
                    {t("pharms.onViewMap")}
                  </a>
                </Button>
              )}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}

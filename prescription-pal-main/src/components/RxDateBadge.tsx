import { Badge } from "@/components/ui/badge";
import { CalendarDays } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getDateLocale } from "@/i18n";

export function RxDateBadge({
  date,
  raw,
  className,
}: {
  date: string | null | undefined;
  raw?: string | null;
  className?: string;
}) {
  const { t } = useTranslation();

  const label = date
    ? new Date(`${date}T00:00:00`).toLocaleDateString(getDateLocale(), {
        day: "2-digit",
        month: "short",
        year: "numeric",
      })
    : (raw ?? t("rxDate.missingShort"));

  return (
    <Badge variant="secondary" className={`border ${className ?? ""}`}>
      <CalendarDays className="mr-1 h-3 w-3" />
      {label}
    </Badge>
  );
}

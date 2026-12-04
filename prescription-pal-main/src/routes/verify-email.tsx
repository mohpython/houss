import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import i18n from "@/i18n";
import { auth } from "@/integrations/auth/client";
import { AuroraBackground } from "@/components/AuroraBackground";
import { GlassCard } from "@/components/GlassCard";
import { Button } from "@/components/ui/button";
import sahaLogo from "@/assets/saha-logo.jpeg.asset.json";

export const Route = createFileRoute("/verify-email")({
  ssr: false,
  validateSearch: z.object({ token: z.string().optional() }),
  head: () => ({
    meta: [{ title: i18n.t("auth.verifyTitle") }, { name: "robots", content: "noindex" }],
  }),
  component: VerifyEmailPage,
});

type State = "loading" | "ok" | "error" | "missing";

function VerifyEmailPage() {
  const { t } = useTranslation();
  const { token } = Route.useSearch();
  const [state, setState] = useState<State>(token ? "loading" : "missing");

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void auth
      .verifyEmail(token)
      .then(({ data, error }) => {
        if (cancelled) return;
        setState(!error && data.ok ? "ok" : "error");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <div className="relative flex min-h-screen items-center justify-center px-6">
      <AuroraBackground intense />
      <GlassCard className="w-full max-w-sm p-8">
        <Link to="/" className="mb-6 flex items-center gap-3">
          <img
            src={sahaLogo.url}
            alt="SAHA Santé"
            className="h-10 w-10 rounded-2xl object-cover ring-1 ring-ring"
          />
          <span className="font-display text-xl">SAHA Santé</span>
        </Link>
        <h1 className="font-display text-2xl">{t("auth.verifyTitle")}</h1>
        <p className="mt-4 text-sm text-foreground/70">
          {state === "loading"
            ? "…"
            : state === "ok"
              ? t("auth.verifyDone")
              : state === "error"
                ? t("auth.verifyInvalid")
                : t("auth.verifyMissing")}
        </p>
        {state !== "loading" && (
          <Button
            asChild
            className="mt-6 h-11 w-full rounded-full aurora-bg text-on-aurora shadow-lg shadow-primary/30"
          >
            <Link to={state === "ok" ? "/app" : "/auth"}>
              {state === "ok" ? t("auth.verifyContinue") : t("auth.toSignin")}
            </Link>
          </Button>
        )}
      </GlassCard>
    </div>
  );
}

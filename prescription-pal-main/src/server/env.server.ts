/**
 * Configuration serveur centralisée (variables d'environnement).
 * Voir `.env.example` pour la liste complète et les valeurs par défaut.
 */

function str(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export const env = {
  get nodeEnv() {
    return str("NODE_ENV", "development");
  },
  get isProd() {
    return this.nodeEnv === "production";
  },
  /** URL publique du site, sans slash final (ex. https://sahasantemali.com). */
  get appUrl() {
    return str("APP_URL", "http://localhost:3000").replace(/\/+$/, "");
  },
  /**
   * Hôte public du site, utilisé pour les adresses e-mail et le préfixe des
   * codes OTP. Sur un poste local (`localhost`) on retombe sur « saha » : plus
   * aucune trace du domaine de production dans les messages envoyés.
   */
  get appHost() {
    let host = "";
    try {
      host = new URL(this.appUrl).host;
    } catch {
      host = "";
    }
    if (!host || host.startsWith("localhost") || host.startsWith("127.")) return "saha";
    return host;
  },
  /** Secret servant à signer les URL de fichiers et l'état OAuth. */
  get appSecret() {
    const s = str("APP_SECRET");
    if (!s) {
      if (this.isProd) throw new Error("APP_SECRET manquant dans le fichier .env");
      return "dev-only-insecure-secret-change-me";
    }
    return s;
  },
  get storageDir() {
    return str("STORAGE_DIR", "./storage");
  },
  get sessionTtlDays() {
    return Number(str("SESSION_TTL_DAYS", "60")) || 60;
  },
  get schedulerEnabled() {
    return bool("SCHEDULER_ENABLED", true);
  },

  // --- IA (API compatible OpenAI : OpenRouter, Google AI Studio, OpenAI...) ---
  get aiBaseUrl() {
    return str("AI_BASE_URL", "https://openrouter.ai/api/v1");
  },
  get aiApiKey() {
    return str("AI_API_KEY");
  },
  get aiModelVision() {
    return str("AI_MODEL_VISION", "google/gemini-4-hydrogen");
  },
  /** Modèle de secours utilisé si la lecture d'ordonnance échoue. Vide = désactivé. */
  get aiModelVisionFallback() {
    return str("AI_MODEL_VISION_FALLBACK", "google/gemini-3.8-flash");
  },
  get aiModelText() {
    return str("AI_MODEL_TEXT", "google/gemini-4-hydrogen");
  },

  // --- Synthèse vocale bambara (Svara TTS) ---
  /**
   * Clé API Svara. Vide = voix bambara désactivée : l'interface retombe
   * silencieusement sur la voix française du navigateur.
   */
  get svaraApiKey() {
    return str("SVARA_API_KEY");
  },
  get svaraBaseUrl() {
    return str("SVARA_BASE_URL", "https://api.kenpathlabs.com/v1").replace(/\/+$/, "");
  },
  get svaraModel() {
    return str("SVARA_TTS_MODEL", "svara-tts-turbo");
  },
  get svaraVoice() {
    return str("SVARA_VOICE", "sv_4ah79xne");
  },
  get bambaraTtsConfigured() {
    return Boolean(this.svaraApiKey);
  },

  // --- Authentification ---
  get googleClientId() {
    return str("GOOGLE_CLIENT_ID");
  },
  get googleClientSecret() {
    return str("GOOGLE_CLIENT_SECRET");
  },
  /**
   * Client ID Android (projet même que le web) : audience des ID tokens
   * émis par l'app mobile. Google exige que l'app Android soit "matchée"
   * sur ce client ; l'app mobile récupère cet id via /auth/google/client-config.
   */
  get googleAndroidClientId() {
    return str("GOOGLE_ANDROID_CLIENT_ID", "");
  },
  /** 'log' (dev), 'whatsapp', 'twilio' ou 'orangesms'. */
  get otpChannel() {
    return str("OTP_CHANNEL", "log") as "log" | "whatsapp" | "twilio" | "orangesms";
  },
  get twilioAccountSid() {
    return str("TWILIO_ACCOUNT_SID");
  },
  get twilioAuthToken() {
    return str("TWILIO_AUTH_TOKEN");
  },
  get twilioFrom() {
    return str("TWILIO_FROM");
  },

  // --- Orange SMS (Mali) : canal OTP ---
  get orangeSmsClientId() {
    return str("ORANGE_SMS_CLIENT_ID");
  },
  get orangeSmsClientSecret() {
    return str("ORANGE_SMS_CLIENT_SECRET");
  },
  /** Numéro/alias d'expéditeur Orange, ex. +22370000000. */
  get orangeSmsSender() {
    return str("ORANGE_SMS_SENDER");
  },
  /** Surcharge de l'URL du jeton OAuth (défaut : api.orange.com/oauth/token). */
  get orangeSmsTokenUrl() {
    return str("ORANGE_SMS_TOKEN_URL");
  },
  /** Surcharge complète de l'URL d'envoi (défaut : construit depuis ORANGE_SMS_SENDER). */
  get orangeSmsSendUrl() {
    return str("ORANGE_SMS_SEND_URL");
  },

  // --- Email (SMTP) : réinitialisation du mot de passe ---
  get smtpHost() {
    return str("SMTP_HOST");
  },
  get smtpPort() {
    return Number(str("SMTP_PORT", "587")) || 587;
  },
  get smtpUser() {
    return str("SMTP_USER");
  },
  get smtpPass() {
    return str("SMTP_PASS");
  },
  get smtpFrom() {
    return str("SMTP_FROM", `SAHA Santé <no-reply@${this.appHost}>`);
  },
  get smtpConfigured() {
    return Boolean(this.smtpHost);
  },
};

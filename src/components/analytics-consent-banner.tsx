import { useEffect, useState } from "react";
import {
  analyticsAvailable,
  CONSENT_SETTINGS_EVENT,
  getConsentChoice,
  setAnalyticsConsent,
} from "../analytics/analytics";
import { Button, Card } from "./ui";

// Minimal first-party consent notice. In flow (not a modal, not fixed): it never covers or blocks the seat map or checkout.
// Shown only when analytics can run at all (configured + production traffic) and no choice has been made yet,
// or when the footer link reopens it. Both buttons share one style on purpose: equal prominence.
const choiceButton =
  "rounded-full border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition hover:bg-slate-50";

export function AnalyticsConsentBanner() {
  const [open, setOpen] = useState(() => analyticsAvailable() && getConsentChoice() === null);
  useEffect(() => {
    const reopen = () => setOpen(analyticsAvailable());
    window.addEventListener(CONSENT_SETTINGS_EVENT, reopen);
    return () => window.removeEventListener(CONSENT_SETTINGS_EVENT, reopen);
  }, []);
  if (!open) return null;

  const current = getConsentChoice();
  const choose = (choice: "granted" | "denied") => {
    setAnalyticsConsent(choice);
    setOpen(false);
  };
  return (
    <div className="mx-auto w-full max-w-5xl px-4 pt-4">
      <Card
        className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700"
      >
        <div role="region" aria-label="Analytické cookies" data-testid="consent-banner">
          <p className="font-semibold text-slate-900">Analytické cookies</p>
          <p className="mt-1">
            Chceme měřit návštěvnost a průchod nákupem, abychom mohli web zlepšovat. Analytické cookies (Google Tag Manager,
            Google Analytics) se načtou jen s vaším souhlasem. Jména, e-maily, telefony ani přístupové odkazy
            k objednávkám neodesíláme. Na možnost koupit vstupenky volba nemá vliv. Podrobnosti najdete v{" "}
            <a href="/privacy" className="text-rose-700 underline">zásadách ochrany osobních údajů</a>.
          </p>
          {current ? (
            <p className="mt-1 text-slate-600">
              Aktuálně: {current === "granted" ? "analytické cookies povoleny" : "analytické cookies odmítnuty"}.
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-3">
            <Button type="button" data-testid="consent-accept" className={choiceButton} onClick={() => choose("granted")}>
              Přijmout analytické cookies
            </Button>
            <Button type="button" data-testid="consent-reject" className={choiceButton} onClick={() => choose("denied")}>
              Odmítnout
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

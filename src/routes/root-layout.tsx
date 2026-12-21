import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Menu,
  X,
  Youtube,
  Facebook,
  Instagram,
  ShoppingBasket,
  Phone,
  ArrowUp,
} from "lucide-react";
import { useEffect, useState } from "react";
import comgateLogo from "../assets/payments/comgate-white.svg";
import visaLogo from "../assets/payments/visa-white.svg";
import mastercardLogo from "../assets/payments/mastercard-symbol.svg";
import {
  ACTIVE_ORDER_CHANGED_EVENT,
  clearActiveOrder,
  clearFlashNotice,
  FLASH_NOTICE_EVENT,
  flashNoticeText,
  getActiveOrderCredentials,
  getFlashNotice,
  setFlashNotice,
} from "../app/order-session";
import {
  analyticsAvailable,
  CONSENT_EVENT,
  openConsentSettings,
  trackPageView,
  trackReservationExpired,
} from "../analytics/analytics";
import { AnalyticsConsentBanner } from "../components/analytics-consent-banner";
import { useRuntime } from "../app/runtime-context";
import { HoldCountdown } from "../components/hold-countdown";
import { TestModeBanner } from "../components/test-mode-banner";
import { Notice } from "../components/ui";

const navLinkClass = "flex items-center gap-1.5 text-sm font-medium text-white";

const navLinkActiveClass = "underline decoration-2 underline-offset-4";

const socialLinks = [
  {
    label: "YouTube",
    href: "https://www.youtube.com/@petrakellerova2639",
    Icon: Youtube,
  },
  {
    label: "Facebook",
    href: "https://www.facebook.com/tumbaotanecniskola/",
    Icon: Facebook,
  },
  {
    label: "Instagram",
    href: "https://www.instagram.com/tumbao_tanecni_skola/",
    Icon: Instagram,
  },
  {
    label: "TikTok",
    href: "https://www.tiktok.com/@tumbao_ts",
    Icon: null,
  },
];

export function RootLayout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeCredentials, setActiveCredentials] = useState(
    getActiveOrderCredentials,
  );
  const { service } = useRuntime();
  const activeOrder = useQuery({
    queryKey: ["active-order", activeCredentials?.orderId],
    queryFn: () => service.getOrder(activeCredentials!),
    enabled: Boolean(activeCredentials),
    retry: false,
  });

  useEffect(() => {
    const refreshActiveOrder = () =>
      setActiveCredentials(getActiveOrderCredentials());
    window.addEventListener(ACTIVE_ORDER_CHANGED_EVENT, refreshActiveOrder);
    return () =>
      window.removeEventListener(
        ACTIVE_ORDER_CHANGED_EVENT,
        refreshActiveOrder,
      );
  }, []);

  useEffect(() => {
    if (!activeCredentials || activeOrder.isPending) return;
    if (activeOrder.isError || activeOrder.data?.status !== "PENDING") {
      // The hold ended without a purchase: tell the customer once, then forget the stale order.
      if (activeOrder.data?.status === "EXPIRED") {
        setFlashNotice("expired");
        trackReservationExpired(
          activeOrder.data.id,
          activeOrder.data.seats.length,
        );
      }
      clearActiveOrder(activeCredentials.orderId);
      setActiveCredentials(null);
    }
  }, [
    activeCredentials,
    activeOrder.data,
    activeOrder.isError,
    activeOrder.isPending,
  ]);
  const heldOrder =
    activeOrder.data?.status === "PENDING" ? activeOrder.data : null;
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const [consentTick, setConsentTick] = useState(0);
  useEffect(() => {
    const onConsent = () => setConsentTick((tick) => tick + 1);
    window.addEventListener(CONSENT_EVENT, onConsent);
    return () => window.removeEventListener(CONSENT_EVENT, onConsent);
  }, []);
  // SPA page view; re-sent once when consent is granted so the first page is not lost. Staff pages are skipped.
  useEffect(() => {
    trackPageView(pathname);
  }, [pathname, consentTick]);
  const [flash, setFlash] = useState(getFlashNotice);
  useEffect(() => {
    const refresh = () => setFlash(getFlashNotice());
    window.addEventListener(FLASH_NOTICE_EVENT, refresh);
    return () => window.removeEventListener(FLASH_NOTICE_EVENT, refresh);
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-white">
      <TestModeBanner />

      {/* Main header */}
      <header
        className={`${heldOrder ? "sticky top-0" : "relative"} z-20 border-b border-slate-100 bg-gradient-to-r from-[#931343] to-[#D61A5E] text-white`}
      >
        <div className="mx-auto flex flex-wrap items-center justify-between gap-3 px-6 py-5">
          <Link
            to="/"
            className="text-lg font-bold tracking-tight  transition-colors hover:underline"
          >
            Galavečer Tumbao 2027
          </Link>

          {heldOrder ? (
            <div
              role="timer"
              aria-label="Čas do uvolnění rezervace"
              className="order-last flex w-full items-center justify-center rounded-full bg-amber-50 px-4 py-2 text-sm text-amber-900 lg:order-none lg:w-auto border border-amber-400"
            >
              <HoldCountdown
                expiresAt={heldOrder.expiresAt}
                onExpired={() => void activeOrder.refetch()}
              />
            </div>
          ) : null}

          {/* Desktop navigation */}
          <nav
            aria-label="Hlavní navigace"
            className="hidden items-center gap-4 lg:flex"
          >
            <Link
              to="/"
              activeOptions={{ exact: true }}
              className={navLinkClass}
              activeProps={{
                className: `${navLinkClass} ${navLinkActiveClass}`,
              }}
            >
              Vstupenky
            </Link>

            <Link
              to="/sprava"
              activeOptions={{ exact: true }}
              className={navLinkClass}
              activeProps={{
                className: `${navLinkClass} ${navLinkActiveClass}`,
              }}
            >
              Administrace
            </Link>

            <Link
              to="/sprava/overeni"
              activeOptions={{ exact: true }}
              className={navLinkClass}
              activeProps={{
                className: `${navLinkClass} ${navLinkActiveClass}`,
              }}
            >
              Ověření vstupu
            </Link>
          </nav>

          {/* Mobile hamburger */}
          <button
            type="button"
            aria-label={menuOpen ? "Zavřít menu" : "Otevřít menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className="rounded-sm p-2 text-white transition hover:bg-slate-100 lg:hidden"
          >
            {menuOpen ? <X size={24} /> : <Menu size={24} />}
          </button>
        </div>

        {/* Mobile navigation */}
        {menuOpen && (
          <nav
            aria-label="Mobilní navigace"
            className="border-t border-slate-100 px-6 py-5 lg:hidden"
          >
            <div className="flex flex-col gap-5">
              <Link
                to="/"
                onClick={() => setMenuOpen(false)}
                className={navLinkClass}
                activeProps={{
                  className: `${navLinkClass} ${navLinkActiveClass}`,
                }}
              >
                Vstupenky
              </Link>

              <Link
                to="/sprava"
                onClick={() => setMenuOpen(false)}
                className={navLinkClass}
                activeProps={{
                  className: `${navLinkClass} ${navLinkActiveClass}`,
                }}
              >
                Administrace
              </Link>

              <Link
                to="/sprava/overeni"
                onClick={() => setMenuOpen(false)}
                className={navLinkClass}
                activeProps={{
                  className: `${navLinkClass} ${navLinkActiveClass}`,
                }}
              >
                Ověření vstupu
              </Link>
            </div>
          </nav>
        )}
      </header>

      {/* Page content */}
      {flash && flash !== "incomplete" ? (
        <div
          className="mx-auto w-full max-w-5xl px-4 pt-4"
          data-testid="flash-notice"
        >
          <Notice
            tone={flash === "expired" ? "warning" : "info"}
            className="flex items-start justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
          >
            <span>{flashNoticeText[flash]}</span>
            <button
              type="button"
              className="shrink-0 font-semibold underline"
              onClick={clearFlashNotice}
            >
              Rozumím
            </button>
          </Notice>
        </div>
      ) : null}
      <AnalyticsConsentBanner />
      <main className="flex-1">
        <Outlet />
      </main>

      {/* Footer */}
      <footer className="bg-gradient-to-r from-[#931343] to-[#D61A5E] text-white">
        {/* Main footer */}
        <div className="max-w-5xl mx-auto grid grid-cols-1 gap-10 px-6 py-10 md:grid-cols-2 md:gap-16">
          {/* Social networks */}
          <div>
            <h2 className="mb-5 text-lg font-semibold text-white">
              Sociální sítě
            </h2>

            <ul className="flex flex-col gap-x-6 gap-y-4">
              {socialLinks.map(({ label, href, Icon }) => (
                <li key={label}>
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 text-sm text-white/90 underline-offset-4 transition-opacity hover:text-white hover:underline"
                  >
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          {/* Organization information */}
          <div>
            <h2 className="mb-5 text-lg font-semibold text-white">
              TUMBAO, z.s.
            </h2>

            <div className="space-y-4 text-sm leading-6 text-white/90">
              <p>
                Župní 8
                <br />
                266 01 Tetín
                <br />
                IČO: 06408079
                <br />
                Jedná: Petra Kellerová
              </p>

              <p>
                Kontakt:
                <br />
                <a
                  href="mailto:petra@tumbao.cz"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  petra@tumbao.cz
                </a>
                <br />
                <a
                  href="tel:+420603555461"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  +420 603 555 461
                </a>
              </p>

              <p>
                Bankovní spojení:
                <br />
                224160185/0600 (MONETA Money Bank)
              </p>

              <div className="flex flex-wrap gap-x-2 gap-y-1">
                <Link
                  to="/podminky"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  Obchodní podmínky
                </Link>
                <Link
                  to="/platba"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  Platba a doručení
                </Link>
                <Link
                  to="/gdpr"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  Zásady ochrany osobních údajů
                </Link>
                {analyticsAvailable() ? (
                  <button
                    type="button"
                    data-testid="consent-settings-link"
                    onClick={openConsentSettings}
                    className="underline underline-offset-2 transition-opacity hover:opacity-70"
                  >
                    Nastavení analytických cookies
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          {/* Payment provider and card association logos (Comgate branding: white variants on dark background) */}
          <div className="flex flex-wrap items-center gap-x-8 gap-y-4 border-t border-white/20 pt-6 md:col-span-2">
            <a
              href="https://www.comgate.eu"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Platební brána Comgate"
            >
              <img src={comgateLogo} alt="Comgate" className="h-7 w-auto" />
            </a>
            <img src={visaLogo} alt="Visa" className="h-10 w-auto" />
            <img src={mastercardLogo} alt="Mastercard" className="h-8 w-auto" />
          </div>
        </div>

        {/* Bottom footer */}
        <div className="border-t border-white/20">
          <div className="max-w-5xl mx-auto flex flex-col items-center justify-between gap-4 px-6 py-6 text-sm text-white/90 md:flex-row">
            <span>© 2012 - 2026 TUMBAO, z.s.</span>

            <div id="staff-logout-slot" />

            {/* Quick links */}
            <div className="flex items-center gap-3 flex-wrap justify-center">
              <a
                href="https://tumbao.cz/e-shop/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-[33px] items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-medium leading-[13px] text-white transition-all duration-300 hover:bg-white hover:text-black"
              >
                <ShoppingBasket size={14} />
                Tumbao e-shop
              </a>

              <a
                href="tel:+420603555461"
                className="inline-flex h-[33px] items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-medium leading-[13px] text-white transition-all duration-300 hover:bg-white hover:text-black"
              >
                <Phone size={14} />
                +420 603 555 461
              </a>
            </div>
            <button
              type="button"
              onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
              className="inline-flex h-[33px] items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-medium leading-[13px] text-white transition-all duration-300 hover:bg-white hover:text-black"
            >
              <ArrowUp size={16} />
              Nahoru
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}

import { Link, Outlet } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ScanLine,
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
import {
  ACTIVE_ORDER_CHANGED_EVENT,
  clearActiveOrder,
  getActiveOrderCredentials,
} from "../app/order-session";
import { useRuntime } from "../app/runtime-context";
import { HoldCountdown } from "../components/hold-countdown";
import { TestModeBanner } from "../components/test-mode-banner";

const navLinkClass =
  "flex items-center gap-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-[#D61A5E]";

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
      window.removeEventListener(ACTIVE_ORDER_CHANGED_EVENT, refreshActiveOrder);
  }, []);

  useEffect(() => {
    if (!activeCredentials || activeOrder.isPending) return;
    if (activeOrder.isError || activeOrder.data?.status !== "PENDING") {
      clearActiveOrder(activeCredentials.orderId);
      setActiveCredentials(null);
    }
  }, [
    activeCredentials,
    activeOrder.data?.status,
    activeOrder.isError,
    activeOrder.isPending,
  ]);
  const heldOrder =
    activeOrder.data?.status === "PENDING" ? activeOrder.data : null;

  return (
    <div className="flex min-h-screen flex-col bg-white">
      <TestModeBanner />

      {/* Top gradient bar */}
      <div className="bg-gradient-to-r from-[#931343] to-[#D61A5E] text-white">
        <div className="flex flex-col items-center justify-between gap-3 px-6 py-3 sm:flex-row">
          {/* Social icons */}
          <div className="flex items-center gap-4">
            {socialLinks.map(({ label, href, Icon }) => (
              <a
                key={label}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={label}
                className="transition-opacity hover:opacity-70"
              >
                {Icon ? (
                  <Icon size={18} />
                ) : (
                  <span className="text-sm font-bold">TikTok</span>
                )}
              </a>
            ))}
          </div>

          {/* Quick links */}
          <div className="flex items-center gap-3">
            <a
              href="https://tumbao.cz/e-shop/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-[33px] items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-medium leading-[13px] text-white transition-all duration-300 hover:bg-white hover:text-black"
            >
              <ShoppingBasket size={14} />
              E-SHOP
            </a>

            <a
              href="tel:+420603555461"
              className="inline-flex h-[33px] items-center justify-center gap-2 rounded-full bg-primary px-5 text-sm font-medium leading-[13px] text-white transition-all duration-300 hover:bg-white hover:text-black"
            >
              <Phone size={14} />
              +420 603 555 461
            </a>
          </div>
        </div>
      </div>

      {/* Main header */}
      <header
        className={`${heldOrder ? "sticky top-0" : "relative"} z-20 border-b border-slate-100 bg-white`}
      >
        <div className="mx-auto flex flex-wrap items-center justify-between gap-3 px-6 py-5">
          <Link
            to="/"
            className="text-lg font-bold tracking-tight text-slate-900 transition-colors hover:text-[#D61A5E]"
          >
            Galavečer Tumbao 2027
          </Link>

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
              to="/admin"
              activeOptions={{ exact: true }}
              className={navLinkClass}
              activeProps={{
                className: `${navLinkClass} ${navLinkActiveClass}`,
              }}
            >
              Administrace
            </Link>

            <Link
              to="/admin/scan"
              activeOptions={{ exact: true }}
              className={navLinkClass}
              activeProps={{
                className: `${navLinkClass} ${navLinkActiveClass}`,
              }}
            >
              <ScanLine size={17} />
              Ověření vstupu
            </Link>
          </nav>

          {heldOrder ? (
            <div
              role="timer"
              aria-label="Čas do uvolnění rezervace"
              className="order-last flex w-full items-center justify-center rounded-full bg-amber-50 px-4 py-2 text-sm text-amber-900 lg:order-none lg:w-auto"
            >
              <HoldCountdown
                expiresAt={heldOrder.expiresAt}
                onExpired={() => void activeOrder.refetch()}
              />
            </div>
          ) : null}

          {/* Mobile hamburger */}
          <button
            type="button"
            aria-label={menuOpen ? "Zavřít menu" : "Otevřít menu"}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className="rounded-sm p-2 text-slate-700 transition hover:bg-slate-100 lg:hidden"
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
                to="/admin"
                onClick={() => setMenuOpen(false)}
                className={navLinkClass}
                activeProps={{
                  className: `${navLinkClass} ${navLinkActiveClass}`,
                }}
              >
                Administrace
              </Link>

              <Link
                to="/admin/scan"
                onClick={() => setMenuOpen(false)}
                className={navLinkClass}
                activeProps={{
                  className: `${navLinkClass} ${navLinkActiveClass}`,
                }}
              >
                <ScanLine size={17} />
                Ověření vstupu
              </Link>
            </div>
          </nav>
        )}
      </header>

      {/* Page content */}
      <main className="flex-1">
        <Outlet />
      </main>

      {/* Footer */}
      <footer className="bg-gradient-to-r from-[#931343] to-[#D61A5E] text-white">
        {/* Main footer */}
        <div className="max-w-6xl mx-auto grid grid-cols-1 gap-10 px-6 py-10 md:grid-cols-2 md:gap-16">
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
                Tetín 266 01
                <br />
                IČO: 06408079
              </p>

              <p>
                Bankovní spojení:
                <br />
                224160185/0600 (MONETA Money Bank)
              </p>

              <div className="flex flex-wrap gap-x-2 gap-y-1">
                <Link
                  to="/privacy"
                  className="underline underline-offset-2 transition-opacity hover:opacity-70"
                >
                  Zásady ochrany osobních údajů
                </Link>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom footer */}
        <div className="border-t border-white/20">
          <div className="max-w-6xl mx-auto flex flex-col items-center justify-between gap-4 px-6 py-6 text-sm text-white/90 md:flex-row">
            <span>© 2012 - 2026 TUMBAO, z.s.</span>

            <div id="staff-logout-slot" />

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

import { createRootRoute, createRoute, createRouter, redirect } from '@tanstack/react-router'
import { RootLayout } from '../routes/root-layout'
import { EventPage } from '../routes/event-page'
import { CheckoutPage } from '../routes/checkout-page'
import { OrderPage } from '../routes/order-page'
import { AdminPage } from '../routes/admin-page'
import { ScannerPage } from '../routes/scanner-page'
import { StaffGate } from '../components/staff-gate'
import { PrivacyPage } from '../routes/privacy-page'
import { TermsPage } from '../routes/terms-page'
import { PaymentPage } from '../routes/payment-page'

const rootRoute = createRootRoute({ component: RootLayout })
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: EventPage })
const checkoutRoute = createRoute({ getParentRoute: () => rootRoute, path: '/pokladna/$orderId', component: () => { const { orderId } = checkoutRoute.useParams(); return <CheckoutPage orderId={orderId} /> } })
const orderRoute = createRoute({ getParentRoute: () => rootRoute, path: '/objednavka/$orderId', component: () => { const { orderId } = orderRoute.useParams(); return <OrderPage orderId={orderId} /> } })
const adminRoute = createRoute({ getParentRoute: () => rootRoute, path: '/sprava', component: () => <StaffGate><AdminPage /></StaffGate> })
const scannerRoute = createRoute({ getParentRoute: () => rootRoute, path: '/sprava/overeni', component: () => <StaffGate><ScannerPage /></StaffGate> })
const privacyRoute = createRoute({ getParentRoute: () => rootRoute, path: '/gdpr', component: PrivacyPage })
const termsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/podminky', component: TermsPage })
const paymentRoute = createRoute({ getParentRoute: () => rootRoute, path: '/platba', component: PaymentPage })

// Backward-compatible redirects from the former English paths (bookmarks, links in sent e-mails, payment
// sessions opened before the rename). Path params, query string and fragment are preserved.
const legacyRedirect = (to: string) => ({ params, location }: { params: Record<string, string>; location: { searchStr: string; hash: string } }) => {
  const path = Object.entries(params).reduce((acc, [key, value]) => acc.replace(`$${key}`, encodeURIComponent(value)), to)
  throw redirect({ href: `${path}${location.searchStr}${location.hash ? `#${location.hash}` : ''}`, replace: true })
}
const legacyRoute = (path: string, to: string) =>
  createRoute({ getParentRoute: () => rootRoute, path, beforeLoad: legacyRedirect(to) })
const legacyRoutes = [
  legacyRoute('/checkout/$orderId', '/pokladna/$orderId'),
  legacyRoute('/order/$orderId', '/objednavka/$orderId'),
  legacyRoute('/admin', '/sprava'),
  legacyRoute('/admin/scan', '/sprava/overeni'),
  legacyRoute('/privacy', '/gdpr'),
  legacyRoute('/terms', '/podminky'),
]

const routeTree = rootRoute.addChildren([indexRoute, checkoutRoute, orderRoute, adminRoute, scannerRoute, privacyRoute, termsRoute, paymentRoute, ...legacyRoutes])
export const router = createRouter({ routeTree, defaultPreload: 'intent', scrollRestoration: true })

declare module '@tanstack/react-router' {
  interface Register { router: typeof router }
}

declare module '@tanstack/history' {
  interface HistoryState { releasedSeatIds?: string[] }
}

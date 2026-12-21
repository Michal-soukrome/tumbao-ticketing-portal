import { createRootRoute, createRoute, createRouter } from '@tanstack/react-router'
import { RootLayout } from '../routes/root-layout'
import { EventPage } from '../routes/event-page'
import { CheckoutPage } from '../routes/checkout-page'
import { OrderPage } from '../routes/order-page'
import { AdminPage } from '../routes/admin-page'
import { ScannerPage } from '../routes/scanner-page'
import { StaffGate } from '../components/staff-gate'
import { PrivacyPage } from '../routes/privacy-page'
import { TermsPage } from '../routes/terms-page'

const rootRoute = createRootRoute({ component: RootLayout })
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: EventPage })
const checkoutRoute = createRoute({ getParentRoute: () => rootRoute, path: '/pokladna/$orderId', component: () => { const { orderId } = checkoutRoute.useParams(); return <CheckoutPage orderId={orderId} /> } })
const orderRoute = createRoute({ getParentRoute: () => rootRoute, path: '/objednavka/$orderId', component: () => { const { orderId } = orderRoute.useParams(); return <OrderPage orderId={orderId} /> } })
const adminRoute = createRoute({ getParentRoute: () => rootRoute, path: '/sprava', component: () => <StaffGate><AdminPage /></StaffGate> })
const scannerRoute = createRoute({ getParentRoute: () => rootRoute, path: '/sprava/overeni', component: () => <StaffGate><ScannerPage /></StaffGate> })
const privacyRoute = createRoute({ getParentRoute: () => rootRoute, path: '/gdpr', component: PrivacyPage })
const termsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/podminky', component: TermsPage })

const routeTree = rootRoute.addChildren([indexRoute, checkoutRoute, orderRoute, adminRoute, scannerRoute, privacyRoute, termsRoute])
export const router = createRouter({ routeTree, defaultPreload: 'intent', scrollRestoration: true })

declare module '@tanstack/react-router' {
  interface Register { router: typeof router }
}

declare module '@tanstack/history' {
  interface HistoryState { releasedSeatIds?: string[] }
}

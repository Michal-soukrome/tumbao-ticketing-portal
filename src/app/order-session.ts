import type { OrderCredentials } from '../services/ticketing-service'

const orderAccessPrefix = 'tumbao:order-access:'
const key = (orderId: string) => `${orderAccessPrefix}${orderId}`
const activeOrderKey = 'tumbao:active-order'
const activeOrderMigrationKey = 'tumbao:active-order-migrated'
const seatChangeOrderKey = 'tumbao:seat-change-order'
const seatChangeTokenKey = 'tumbao:seat-change-token'
export const ACTIVE_ORDER_CHANGED_EVENT = 'tumbao:active-order-changed'

export function rememberOrder(credentials: OrderCredentials) {
  clearFlashNotice() // a notice about an earlier, ended reservation is stale once a new one starts
  sessionStorage.setItem(key(credentials.orderId), credentials.accessToken)
  sessionStorage.setItem(activeOrderKey, credentials.orderId)
  sessionStorage.setItem(activeOrderMigrationKey, 'true')
  window.dispatchEvent(new Event(ACTIVE_ORDER_CHANGED_EVENT))
}

export function getOrderCredentials(orderId: string): OrderCredentials | null {
  const accessToken = sessionStorage.getItem(key(orderId))
  return accessToken ? { orderId, accessToken } : null
}

export function getActiveOrderCredentials(): OrderCredentials | null {
  const activeOrderId = sessionStorage.getItem(activeOrderKey)
  if (activeOrderId) return getOrderCredentials(activeOrderId)
  if (sessionStorage.getItem(activeOrderMigrationKey)) return null

  // Orders created before the active-order pointer was introduced still have
  // their scoped access token. Adopt the newest one once for session continuity.
  sessionStorage.setItem(activeOrderMigrationKey, 'true')
  for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
    const storageKey = sessionStorage.key(index)
    if (!storageKey?.startsWith(orderAccessPrefix)) continue
    const orderId = storageKey.slice(orderAccessPrefix.length)
    sessionStorage.setItem(activeOrderKey, orderId)
    return getOrderCredentials(orderId)
  }
  return null
}

export function clearActiveOrder(orderId?: string) {
  if (!orderId || sessionStorage.getItem(activeOrderKey) === orderId) {
    sessionStorage.removeItem(activeOrderKey)
    window.dispatchEvent(new Event(ACTIVE_ORDER_CHANGED_EVENT))
  }
}

export function rememberSeatChange(credentials: OrderCredentials) {
  sessionStorage.setItem(seatChangeOrderKey, credentials.orderId)
  sessionStorage.setItem(seatChangeTokenKey, credentials.accessToken)
}

export function getSeatChangeContinuation(): OrderCredentials | null {
  const orderId = sessionStorage.getItem(seatChangeOrderKey)
  const accessToken = sessionStorage.getItem(seatChangeTokenKey)
  return orderId && accessToken ? { orderId, accessToken } : null
}

export function clearSeatChangeContinuation() {
  sessionStorage.removeItem(seatChangeOrderKey)
  sessionStorage.removeItem(seatChangeTokenKey)
}

// One-shot Czech notice shown at the top of the next page: set when a reservation ended without a purchase.
export type FlashNotice = 'cancelled' | 'expired' | 'incomplete'
const flashKey = 'tumbao:flash-notice'
export const FLASH_NOTICE_EVENT = 'tumbao:flash-notice'
export const flashNoticeText: Record<FlashNotice, string> = {
  cancelled: 'Objednávka byla zrušena a sedadla jsou znovu k dispozici. Vyberte prosím sedadla znovu.',
  expired: 'Rezervace vypršela a sedadla byla uvolněna. Vyberte prosím sedadla znovu.',
  incomplete: 'Platba nebyla dokončena. Rezervace stále platí do původního času – můžete platbu zopakovat, nebo objednávku zrušit.',
}
export function setFlashNotice(notice: FlashNotice) {
  sessionStorage.setItem(flashKey, notice)
  window.dispatchEvent(new Event(FLASH_NOTICE_EVENT))
}
export function getFlashNotice(): FlashNotice | null {
  const value = sessionStorage.getItem(flashKey)
  return value === 'cancelled' || value === 'expired' || value === 'incomplete' ? value : null
}
export function clearFlashNotice() {
  sessionStorage.removeItem(flashKey)
  window.dispatchEvent(new Event(FLASH_NOTICE_EVENT))
}

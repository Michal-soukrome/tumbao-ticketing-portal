import { serviceClient } from './supabase.ts'

const orderColumns = `id, order_number, status, customer_name, customer_email, customer_phone,
  billing_company, billing_tax_id, total_minor, currency, created_at, expires_at, paid_at,
  order_seats(seat_id, price_category_name, price_minor, currency, seats(section, row_label, seat_number)),
  tickets(id, ticket_code, qr_token, status, checked_in_at, seat_id, seats(section, row_label, seat_number))`

// Returns the public OrderDto, or null when the id/token pair does not match.
export async function loadOrder(orderId: string, accessTokenHash: string) {
  const { data, error } = await serviceClient()
    .from('orders')
    .select(orderColumns)
    .eq('id', orderId)
    .eq('access_token_hash', accessTokenHash)
    .maybeSingle()
  if (error) throw error
  if (!data) return null

  const paid = data.status === 'PAID'
  return {
    id: data.id,
    orderNumber: data.order_number,
    status: data.status,
    customer: data.customer_email
      ? {
          name: data.customer_name,
          email: data.customer_email,
          phone: data.customer_phone ?? undefined,
          billingCompany: data.billing_company ?? undefined,
          billingTaxId: data.billing_tax_id ?? undefined,
        }
      : undefined,
    totalMinor: data.total_minor,
    currency: data.currency,
    createdAt: data.created_at,
    expiresAt: data.expires_at,
    paidAt: data.paid_at ?? undefined,
    seats: data.order_seats.map((item: any) => ({
      id: item.seat_id,
      section: item.seats.section,
      rowLabel: item.seats.row_label,
      seatNumber: item.seats.seat_number,
      priceCategory: item.price_category_name,
      priceMinor: item.price_minor,
      currency: item.currency,
      status: paid ? 'SOLD' : 'HELD',
    })),
    // QR tokens are bearer secrets: only expose them once the order is paid.
    tickets: paid
      ? data.tickets.map((ticket: any) => ({
          id: ticket.id,
          ticketCode: ticket.ticket_code,
          qrToken: ticket.qr_token,
          status: ticket.status,
          checkedInAt: ticket.checked_in_at ?? undefined,
          seat: {
            id: ticket.seat_id,
            section: ticket.seats.section,
            rowLabel: ticket.seats.row_label,
            seatNumber: ticket.seats.seat_number,
          },
        }))
      : [],
  }
}

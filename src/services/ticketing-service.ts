import type {
  AdminOrderDto,
  AdminStatsDto,
  CheckinResult,
  CustomerDetails,
  OrderDto,
  ReservationDto,
  SeatAvailabilityDto,
  SeatMapDto,
} from "../domain/models";

export interface OrderCredentials {
  orderId: string;
  accessToken: string;
}

export interface ListOrdersOptions {
  search?: string;
  offset?: number;
  limit?: number;
}

export interface TicketingService {
  getSeatMap(): Promise<SeatMapDto>;
  getSeatAvailability(eventId: string): Promise<SeatAvailabilityDto>;
  reserveSeats(
    eventId: string,
    seatIds: string[],
    continuation?: OrderCredentials,
  ): Promise<ReservationDto>;
  updateCustomer(
    credentials: OrderCredentials,
    customer: CustomerDetails,
  ): Promise<OrderDto>;
  getOrder(credentials: OrderCredentials): Promise<OrderDto>;
  cancelOrder(credentials: OrderCredentials): Promise<void>;
  startPayment(
    credentials: OrderCredentials,
  ): Promise<
    { kind: "redirect"; url: string } | { kind: "paid"; order: OrderDto }
  >;
  getAdminStats(): Promise<AdminStatsDto>;
  listOrders(options?: ListOrdersOptions): Promise<AdminOrderDto[]>;
  checkinTicket(tokenOrCode: string): Promise<CheckinResult>;
  subscribeToSeatChanges(onChange: () => void): () => void;
}

export interface TestModeControls {
  reset(): Promise<void>;
  expirePendingOrders(): Promise<void>;
}

export interface StaffAuth {
  hasSession(): Promise<boolean>;
  signIn(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
}

export interface ServiceRuntime {
  service: TicketingService;
  testMode: boolean;
  testControls?: TestModeControls;
  staffAuth?: StaffAuth;
}

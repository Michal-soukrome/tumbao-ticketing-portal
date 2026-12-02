import { describe, expect, it } from "vitest";
import {
  renderConfirmationEmail,
  type ConfirmationEmailData,
} from "../../supabase/functions/_shared/confirmation-email";

const order: ConfirmationEmailData = {
  orderNumber: "TUM-2027-12345",
  customerName: 'Ada <script>alert("x")</script>',
  event: {
    name: "Galavečer Tumbao",
    eventDate: "2027-05-29T17:00:00Z",
    timezone: "Europe/Prague",
    venue: "GoJa Music Hall",
  },
  totalMinor: 198000,
  currency: "CZK",
  tickets: [
    { ticketCode: "TUM-ABC", seat: { section: "A", rowLabel: "1", seatNumber: "2" }, qrPngBase64: "qr-one-base64" },
    { ticketCode: "TUM-DEF", seat: { section: "B", rowLabel: "2", seatNumber: "3" }, qrPngBase64: "qr-two-base64" },
  ],
};

describe("confirmation email template", () => {
  it("renders each ticket with a matching inline attachment and text fallback", () => {
    const email = renderConfirmationEmail(order);
    expect(email.subject).toContain(order.orderNumber);
    expect(email.html).toContain('src="cid:ticket-qr-1"');
    expect(email.html).toContain('src="cid:ticket-qr-2"');
    expect(email.attachments).toEqual([
      { filename: "vstupenka-1.png", content: "qr-one-base64", content_id: "ticket-qr-1" },
      { filename: "vstupenka-2.png", content: "qr-two-base64", content_id: "ticket-qr-2" },
    ]);
    expect(email.text).toContain("Sektor A · řada 1 · sedadlo 2\nKód vstupenky: TUM-ABC");
    expect(email.text).toContain("Sektor B · řada 2 · sedadlo 3\nKód vstupenky: TUM-DEF");
    expect(email.text).toContain("19:00");
    expect(email.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(email.html).not.toContain("<script>");
  });

  it("rejects orders without tickets or a QR image for each ticket", () => {
    expect(() => renderConfirmationEmail({ ...order, tickets: [] })).toThrow();
    expect(() => renderConfirmationEmail({
      ...order,
      tickets: [{ ...order.tickets[0]!, qrPngBase64: "" }],
    })).toThrow();
    expect(() => renderConfirmationEmail({
      ...order,
      orderNumber: "123\r\nBcc: other@example.test",
    })).toThrow();
  });
});

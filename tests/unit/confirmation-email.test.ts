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

  it("renders one card per ticket with seat parts, manual code, summary and only cid images", () => {
    const { html } = renderConfirmationEmail(order);
    expect(html).toContain("Vstupenka&nbsp;1&nbsp;/&nbsp;2"); // non-breaking: the counter never wraps
    expect(html).toContain("Vstupenka&nbsp;2&nbsp;/&nbsp;2");
    for (const ticket of order.tickets) {
      expect(html).toContain(ticket.ticketCode);
      expect(html).toContain(`>${ticket.seat.section}<`);
    }
    expect(html).toContain("2 vstupenky");
    expect(html).toContain("Platba potvrzena");
    expect(html).toContain("1&nbsp;980,00&nbsp;Kč".replaceAll("&nbsp;", " "));
    expect(html).not.toMatch(/src="(https?:|\/\/)/); // no remote images, no tracking pixels
    expect(html).not.toContain("Pořadatel"); // optional, absent unless provided
  });

  it("renders the optional organizer contact escaped, links only valid addresses, and extends the text version", () => {
    const withContact = renderConfirmationEmail({
      ...order,
      organizer: { name: "Tumbao <b>z.s.</b>", email: "info@example.test", phone: "+420 123 456 789" },
    });
    expect(withContact.html).toContain("Pořadatel");
    expect(withContact.html).toContain("Tumbao &lt;b&gt;z.s.&lt;/b&gt;");
    expect(withContact.html).toContain('href="mailto:info@example.test"');
    expect(withContact.html).toContain('href="tel:+420123456789"');
    expect(withContact.text).toContain("Pořadatel:\nTumbao <b>z.s.</b>\ninfo@example.test\n+420 123 456 789");

    const hostile = renderConfirmationEmail({ ...order, organizer: { email: '"><script>x</script>@evil', phone: "call me" } });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.html).not.toContain("mailto:");
    expect(hostile.html).not.toContain("tel:");
    // Without a contact the plain text is exactly what it was before the redesign.
    expect(renderConfirmationEmail(order).text.endsWith("nesdílejte je veřejně.")).toBe(true);
  });

  it("copes with an empty customer name and the singular/plural of tickets", () => {
    const one = renderConfirmationEmail({ ...order, customerName: "  ", tickets: [order.tickets[0]!] });
    expect(one.html).toContain("Dobrý den,");
    expect(one.html).not.toContain("Dobrý den, ,");
    expect(one.text.startsWith("Dobrý den,\n")).toBe(true);
    expect(one.html).toContain("1 vstupenka");
    const five = renderConfirmationEmail({ ...order, tickets: Array.from({ length: 5 }, () => order.tickets[0]!) });
    expect(five.html).toContain("5 vstupenek");
    expect(five.attachments.map((a) => a.content_id)).toEqual(["ticket-qr-1", "ticket-qr-2", "ticket-qr-3", "ticket-qr-4", "ticket-qr-5"]);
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

export interface ConfirmationEmailData {
  orderNumber: string;
  customerName: string;
  event: {
    name: string;
    eventDate: string;
    timezone: string;
    venue: string;
  };
  totalMinor: number;
  currency: string;
  tickets: Array<{
    ticketCode: string;
    seat: { section: string; rowLabel: string; seatNumber: string };
    qrPngBase64: string;
  }>;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });

export function renderConfirmationEmail(data: ConfirmationEmailData) {
  if (!data.orderNumber.trim() || /[\r\n]/.test(data.orderNumber)) {
    throw new Error("Confirmation email requires a valid order number.");
  }
  if (!data.tickets.length || data.tickets.some((ticket) => !ticket.qrPngBase64.trim())) {
    throw new Error("Confirmation email requires a QR image for every ticket.");
  }

  const date = new Intl.DateTimeFormat("cs-CZ", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: data.event.timezone,
  }).format(new Date(data.event.eventDate));
  const total = new Intl.NumberFormat("cs-CZ", {
    style: "currency",
    currency: data.currency,
  }).format(data.totalMinor / 100);
  const seatLabel = (ticket: ConfirmationEmailData["tickets"][number]) =>
    `Sektor ${ticket.seat.section} · řada ${ticket.seat.rowLabel} · sedadlo ${ticket.seat.seatNumber}`;

  const attachments = data.tickets.map((ticket, index) => ({
    filename: `vstupenka-${index + 1}.png`,
    content: ticket.qrPngBase64,
    content_id: `ticket-qr-${index + 1}`,
  }));
  const ticketsHtml = data.tickets.map((ticket, index) => `
    <div style="border:1px solid #deddd7;border-radius:12px;padding:20px;margin:16px 0;text-align:center">
      <p style="font-weight:bold;margin:0 0 12px">${escapeHtml(seatLabel(ticket))}</p>
      <img src="cid:${attachments[index]!.content_id}" width="220" height="220" alt="QR kód vstupenky" style="display:block;margin:0 auto" />
      <p style="font-family:monospace;font-size:16px;word-break:break-all">${escapeHtml(ticket.ticketCode)}</p>
    </div>`).join("");
  const ticketsText = data.tickets.map((ticket) =>
    `${seatLabel(ticket)}\nKód vstupenky: ${ticket.ticketCode}`,
  ).join("\n\n");

  return {
    subject: `Vaše vstupenky – objednávka ${data.orderNumber}`,
    html: `<!doctype html>
<html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;background:#f6f5f1;color:#182038;font-family:Arial,sans-serif">
  <div style="max-width:600px;margin:0 auto;padding:24px">
    <h1>Vaše vstupenky jsou připraveny</h1>
    <p>Dobrý den, ${escapeHtml(data.customerName)},</p>
    <p>děkujeme za váš nákup. Platba za objednávku <strong>${escapeHtml(data.orderNumber)}</strong> byla potvrzena.</p>
    <p><strong>${escapeHtml(data.event.name)}</strong><br>${escapeHtml(date)}<br>${escapeHtml(data.event.venue)}<br>Celkem: ${escapeHtml(total)}</p>
    <p>U vstupu předložte QR kód příslušné vstupenky. Pokud čtečka nefunguje, sdělte personálu kód uvedený pod ním.</p>
    ${ticketsHtml}
    <p>Každá vstupenka platí pro jedno odbavení. Uchovávejte své kódy v bezpečí a nesdílejte je veřejně.</p>
  </div>
</body></html>`,
    text: `Dobrý den, ${data.customerName},

děkujeme za váš nákup. Platba za objednávku ${data.orderNumber} byla potvrzena.

${data.event.name}
${date}
${data.event.venue}
Celkem: ${total}

U vstupu předložte QR kód příslušné vstupenky. Pokud čtečka nefunguje, sdělte personálu její kód.

${ticketsText}

Každá vstupenka platí pro jedno odbavení. Uchovávejte své kódy v bezpečí a nesdílejte je veřejně.`,
    attachments,
  };
}

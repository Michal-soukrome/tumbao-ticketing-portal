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
  /** Optional organizer contact for the footer. Omitted sections are simply not rendered. */
  organizer?: { name?: string; email?: string; phone?: string };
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

// Brand palette of the storefront (src/styles.css, header/footer gradient).
const NAVY = "#161d35";
const PRIMARY = "#931343";
const SECONDARY = "#d61a5e";
const CREAM = "#f6f5f1";
const LINE = "#deddd7";
const MUTED = "#6d7280";
const GREEN = "#17765b";
const SERIF = "Georgia,'Times New Roman',Times,serif";
const SANS = "Rubik,'Helvetica Neue',Helvetica,Arial,sans-serif";

const ticketWord = (count: number) => (count === 1 ? "vstupenka" : count >= 2 && count <= 4 ? "vstupenky" : "vstupenek");

export function renderConfirmationEmail(data: ConfirmationEmailData) {
  if (!data.orderNumber.trim() || /[\r\n]/.test(data.orderNumber)) {
    throw new Error("Confirmation email requires a valid order number.");
  }
  if (!data.tickets.length || data.tickets.some((ticket) => !ticket.qrPngBase64.trim())) {
    throw new Error("Confirmation email requires a QR image for every ticket.");
  }

  const eventInstant = new Date(data.event.eventDate);
  const date = new Intl.DateTimeFormat("cs-CZ", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: data.event.timezone,
  }).format(eventInstant);
  const dateOnly = new Intl.DateTimeFormat("cs-CZ", { dateStyle: "full", timeZone: data.event.timezone }).format(eventInstant);
  const timeOnly = new Intl.DateTimeFormat("cs-CZ", { timeStyle: "short", timeZone: data.event.timezone }).format(eventInstant);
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

  const count = data.tickets.length;
  const countLabel = `${count} ${ticketWord(count)}`;
  const name = data.customerName.trim();
  const greetingHtml = name ? `Dobrý den, ${escapeHtml(name)},` : "Dobrý den,";
  const greetingText = name ? `Dobrý den, ${name},` : "Dobrý den,";

  // ---- optional organizer contact -------------------------------------------------------------
  const organizer = data.organizer ?? {};
  const orgName = organizer.name?.trim() ?? "";
  const orgEmail = organizer.email?.trim() ?? "";
  const orgPhone = organizer.phone?.trim() ?? "";
  const validEmail = /^[^\s<>"'@;,]+@[^\s<>"'@;,]+\.[^\s<>"'@;,]+$/.test(orgEmail);
  const phoneDigits = orgPhone.replace(/[^\d+]/g, "");
  const linkStyle = `color:${PRIMARY};text-decoration:underline`;
  const contactLines = [
    orgName && `<strong style="color:${NAVY}">${escapeHtml(orgName)}</strong>`,
    orgEmail && (validEmail
      ? `<a href="mailto:${escapeHtml(encodeURI(orgEmail))}" style="${linkStyle}">${escapeHtml(orgEmail)}</a>`
      : escapeHtml(orgEmail)),
    orgPhone && (/^\+?\d{6,15}$/.test(phoneDigits)
      ? `<a href="tel:${phoneDigits}" style="${linkStyle}">${escapeHtml(orgPhone)}</a>`
      : escapeHtml(orgPhone)),
  ].filter(Boolean) as string[];
  const contactText = [orgName, orgEmail, orgPhone].filter(Boolean).join("\n");
  const contactHtml = contactLines.length ? `
          <tr><td class="px" style="padding:0 32px 28px 32px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${LINE}">
              <tr><td style="padding-top:20px;font-family:${SANS};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${MUTED}">Pořadatel · máte dotaz?</td></tr>
              <tr><td style="padding-top:8px;font-family:${SANS};font-size:15px;line-height:24px;color:${NAVY}">${contactLines.join("<br>")}</td></tr>
            </table>
          </td></tr>` : "";

  // ---- one card per ticket --------------------------------------------------------------------
  const label = (text: string) =>
    `<div style="font-family:${SANS};font-size:10px;letter-spacing:2px;text-transform:uppercase;color:${MUTED};padding-bottom:4px">${text}</div>`;
  // Times has lining numerals; Georgia's old-style figures made row and seat numbers look small and low.
  const seatCell = (title: string, value: string, width: string) =>
    `<td width="${width}" align="center" valign="top" style="width:${width};padding:16px 4px">${label(title)}<div class="sv" style="font-family:'Times New Roman',Times,serif;font-size:28px;line-height:32px;font-weight:bold;color:${NAVY}">${escapeHtml(value)}</div></td>`;

  const ticketsHtml = data.tickets.map((ticket, index) => `
          <tr><td class="px" style="padding:0 32px 20px 32px">
            <table role="presentation" class="nobreak" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border:1px solid ${LINE};border-radius:14px;border-collapse:separate;page-break-inside:avoid;break-inside:avoid">
              <tr><td bgcolor="${NAVY}" style="background:${NAVY};border-radius:13px 13px 0 0;padding:12px 20px">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
                  <td nowrap="nowrap" style="white-space:nowrap;font-family:${SANS};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#ffffff">Vstupenka&nbsp;${index + 1}&nbsp;/&nbsp;${count}</td>
                  <td align="right" style="font-family:${SANS};font-size:11px;letter-spacing:1px;color:#c9cbd6">${escapeHtml(data.event.name)}</td>
                </tr></table>
              </td></tr>
              <tr><td style="padding:8px 12px 0 12px">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
                  ${seatCell("Sektor", ticket.seat.section, "44%")}${seatCell("Řada", ticket.seat.rowLabel, "28%")}${seatCell("Sedadlo", ticket.seat.seatNumber, "28%")}
                </tr></table>
              </td></tr>
              <tr><td style="padding:0 20px"><div style="border-top:2px dashed ${LINE};font-size:0;line-height:0">&nbsp;</div></td></tr>
              <tr><td align="center" style="padding:20px 20px 8px 20px">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto"><tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid ${LINE};border-radius:10px;padding:10px">
                  <img class="qr" src="cid:${attachments[index]!.content_id}" width="236" height="236" alt="QR kód vstupenky – ${escapeHtml(seatLabel(ticket))}" style="display:block;width:236px;height:236px;max-width:100%;border:0;outline:none;text-decoration:none" />
                </td></tr></table>
              </td></tr>
              <tr><td align="center" style="padding:4px 20px 0 20px;font-family:${SANS};font-size:12px;color:${MUTED}">Naskenujte u vstupu</td></tr>
              <tr><td align="center" style="padding:16px 20px 22px 20px">
                ${label("Kód pro ruční odbavení")}
                <div style="display:inline-block;background:${CREAM};border:1px solid ${LINE};border-radius:8px;padding:10px 16px;font-family:'Courier New',Courier,monospace;font-size:20px;line-height:24px;font-weight:bold;letter-spacing:2px;color:${NAVY};word-break:break-all">${escapeHtml(ticket.ticketCode)}</div>
              </td></tr>
            </table>
          </td></tr>`).join("");

  const ticketsText = data.tickets.map((ticket) =>
    `${seatLabel(ticket)}\nKód vstupenky: ${ticket.ticketCode}`,
  ).join("\n\n");

  const summaryRow = (title: string, value: string, strong = false) => `
              <tr>
                <td style="padding:10px 0;border-bottom:1px solid ${LINE};font-family:${SANS};font-size:14px;color:${MUTED}">${title}</td>
                <td align="right" style="padding:10px 0;border-bottom:1px solid ${LINE};font-family:${SANS};font-size:${strong ? 18 : 14}px;${strong ? `font-weight:bold;color:${PRIMARY}` : `color:${NAVY}`}">${value}</td>
              </tr>`;

  const preheader = `Platba potvrzena · ${countLabel} · ${data.event.name}, ${dateOnly}`;

  return {
    subject: `Vaše vstupenky – objednávka ${data.orderNumber}`,
    html: `<!doctype html>
<html lang="cs" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,address=no,email=no,date=no">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>${escapeHtml(`Vaše vstupenky – objednávka ${data.orderNumber}`)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>
  body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
  table,td{mso-table-lspace:0pt;mso-table-rspace:0pt}
  img{-ms-interpolation-mode:bicubic}
  @media only screen and (max-width:620px){
    .w{width:100%!important}
    .px{padding-left:16px!important;padding-right:16px!important}
    .h1{font-size:26px!important;line-height:32px!important}
    .ev{font-size:22px!important;line-height:28px!important}
    .qr{width:212px!important;height:212px!important}
    .sv{font-size:22px!important;line-height:26px!important}
  }
  @media print{
    body,.page{background:#ffffff!important}
    .nobreak{page-break-inside:avoid!important;break-inside:avoid!important}
    .noprint{display:none!important}
    a{color:${NAVY}!important;text-decoration:none!important}
  }
</style>
</head>
<body style="margin:0;padding:0;background:${CREAM};color:${NAVY};font-family:${SANS}">
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${CREAM}">${escapeHtml(preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
  <table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${CREAM}" style="background:${CREAM}">
    <tr><td align="center" style="padding:24px 12px">
      <!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" class="w" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid ${LINE};border-radius:16px;border-collapse:separate">
        <tr><td bgcolor="${PRIMARY}" align="center" style="background-color:${PRIMARY};background-image:linear-gradient(90deg,${PRIMARY},${SECONDARY});border-radius:15px 15px 0 0;padding:26px 24px">
          <div style="font-family:${SERIF};font-size:30px;line-height:34px;letter-spacing:8px;text-transform:uppercase;color:#ffffff">Tumbao</div>
          <div style="padding-top:6px;font-family:${SANS};font-size:11px;letter-spacing:4px;text-transform:uppercase;color:#f3c9d9">Galavečer</div>
        </td></tr>

        <tr><td class="px" align="center" style="padding:36px 32px 8px 32px">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto"><tr>
            <td bgcolor="${GREEN}" align="center" width="44" height="44" style="background:${GREEN};border-radius:22px;width:44px;height:44px;font-family:${SANS};font-size:24px;line-height:44px;color:#ffffff">&#10003;</td>
          </tr></table>
          <div style="padding-top:14px;font-family:${SANS};font-size:12px;letter-spacing:3px;text-transform:uppercase;color:${GREEN};font-weight:bold">Platba potvrzena</div>
          <h1 class="h1" style="margin:10px 0 0 0;font-family:${SERIF};font-size:32px;line-height:38px;font-weight:normal;color:${NAVY}">Vaše vstupenky jsou připraveny</h1>
        </td></tr>

        <tr><td class="px" style="padding:20px 32px 8px 32px;font-family:${SANS};font-size:15px;line-height:24px;color:${NAVY}">
          <p style="margin:0 0 10px 0">${greetingHtml}</p>
          <p style="margin:0">děkujeme za váš nákup. Platba za objednávku <strong>${escapeHtml(data.orderNumber)}</strong> byla potvrzena.</p>
        </td></tr>

        <tr><td class="px" style="padding:20px 32px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${NAVY}" style="background:${NAVY};border-radius:14px;border-collapse:separate">
            <tr><td align="center" style="padding:28px 24px 8px 24px;font-family:${SANS};font-size:11px;letter-spacing:4px;text-transform:uppercase;color:#f08db3">Vaše akce</td></tr>
            <tr><td align="center" class="ev" style="padding:4px 24px 18px 24px;font-family:${SERIF};font-size:28px;line-height:34px;color:#ffffff">${escapeHtml(data.event.name)}</td></tr>
            <tr><td style="padding:0 24px"><div style="border-top:1px solid #38405c;font-size:0;line-height:0">&nbsp;</div></td></tr>
            <tr><td style="padding:18px 16px 26px 16px">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" valign="top" style="padding:6px 8px;font-family:${SANS};color:#ffffff">
                    <div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#a3a8bd;padding-bottom:4px">Datum</div>
                    <div style="font-size:16px;line-height:22px;font-weight:bold">${escapeHtml(dateOnly)}</div>
                  </td>
                </tr>
                <tr>
                  <td align="center" valign="top" style="padding:6px 8px;font-family:${SANS};color:#ffffff">
                    <div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#a3a8bd;padding-bottom:4px">Začátek</div>
                    <div style="font-size:16px;line-height:22px;font-weight:bold">${escapeHtml(timeOnly)}</div>
                  </td>
                </tr>
                <tr>
                  <td align="center" valign="top" style="padding:6px 8px;font-family:${SANS};color:#ffffff">
                    <div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#a3a8bd;padding-bottom:4px">Místo konání</div>
                    <div style="font-size:16px;line-height:22px;font-weight:bold">${escapeHtml(data.event.venue)}</div>
                  </td>
                </tr>
              </table>
            </td></tr>
          </table>
        </td></tr>

        <tr><td class="px" style="padding:4px 32px 20px 32px;font-family:${SANS};font-size:15px;line-height:24px;color:${NAVY}">
          U vstupu předložte QR kód příslušné vstupenky. Pokud čtečka nefunguje, sdělte personálu kód uvedený pod ním. Na představení se dostavte nejméně 30 minut před zahájením.
        </td></tr>
${ticketsHtml}
        <tr><td class="px" style="padding:8px 32px 24px 32px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr><td colspan="2" style="padding-bottom:6px;font-family:${SANS};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${MUTED}">Souhrn objednávky</td></tr>${summaryRow("Číslo objednávky", escapeHtml(data.orderNumber))}${summaryRow("Počet vstupenek", escapeHtml(countLabel))}${summaryRow("Stav platby", `<span style="color:${GREEN};font-weight:bold">Zaplaceno</span>`)}${summaryRow("Celkem", escapeHtml(total), true)}
          </table>
        </td></tr>
${contactHtml}
        <tr><td class="px" style="padding:0 32px 28px 32px;font-family:${SANS};font-size:12px;line-height:19px;color:${MUTED}">
          Každá vstupenka platí pro jedno odbavení. Uchovávejte své kódy v bezpečí a nesdílejte je veřejně.
          <span class="noprint"><br>Zprávu si můžete vytisknout; vstupenky jsou uspořádány tak, aby se nelámaly mezi stránky.</span>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body></html>`,
    text: `${greetingText}

děkujeme za váš nákup. Platba za objednávku ${data.orderNumber} byla potvrzena.

${data.event.name}
${date}
${data.event.venue}
Celkem: ${total}

U vstupu předložte QR kód příslušné vstupenky. Pokud čtečka nefunguje, sdělte personálu kód uvedený pod ním. Na představení se dostavte nejméně 30 minut před zahájením.

${ticketsText}

Každá vstupenka platí pro jedno odbavení. Uchovávejte své kódy v bezpečí a nesdílejte je veřejně.${contactText ? `\n\nPořadatel:\n${contactText}` : ""}`,
    attachments,
  };
}

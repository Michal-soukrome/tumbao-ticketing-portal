# Ticket confirmation email

`supabase/functions/_shared/confirmation-email.ts` renders a Czech subject,
HTML, plain text, and Resend REST API-style inline image attachments. It does
not send email, create QR images, or connect to Resend.

The future server-side outbox worker must:

1. Load a verified paid order and its existing tickets from the database.
   Never issue or regenerate ticket credentials as part of email delivery.
2. Encode each ticket's existing QR token into its own PNG with a quiet zone,
   then pass the PNG bytes as a base64 string in `qrPngBase64` alongside that
   ticket's manual code and seat. Never use a third-party QR-generation URL or
   put ticket tokens in image URLs, logs, or analytics.
3. Pass the event's actual date, timezone and venue, order total, and customer
   name to `renderConfirmationEmail`. Send its `subject`, `html`, `text`, and
   `attachments` through Resend's single-email REST API, adding the verified
   sender and recipient on the server. If using the Resend JavaScript SDK,
   convert attachment `content_id` to `contentId`. The batch endpoint does not
   support inline image attachments.
4. Handle retries, duplicate sends, bounces and authorized resends through the
   durable outbox. Check current ticket statuses before resending; do not
   present void tickets as valid. Keep provider credentials server-side.

## Design and compatibility

The layout follows the storefront branding (raspberry gradient `#931343 -> #d61a5e`, navy
`#161d35`, cream `#f6f5f1`, serif headings, Rubik/Helvetica body) and is built for e-mail clients:
nested `role="presentation"` tables, inline CSS, a 600 px fluid container, no external images or
web fonts, a hidden preheader, light-only colour scheme hints, a small `<style>` block only for
mobile and print refinements, and `mso` conditionals for Outlook. Dynamic values are HTML-escaped;
the plain-text part and the CID attachments (`ticket-qr-N`, `vstupenka-N.png`) are unchanged.

Graceful degradation, by design: Outlook desktop shows the header in solid `#931343` (no CSS
gradient) with square corners; clients that drop `<style>` keep the inline desktop layout.
**These properties are built in, not yet tested in Gmail, Outlook or Apple Mail**: send a staging
test to real accounts before launch (checklist item).

`ConfirmationEmailData` gained one **optional** field, `organizer: { name?, email?, phone? }`,
shown as "Pořadatel" and appended to the text version when present. The outbox worker does not pass
it yet, so production e-mails omit the section until the organizer supplies the real contact and the
worker is wired to it.

Local preview (synthetic data, sends nothing, resolves `cid:` to `data:` for the browser only):
`$env:PREVIEW_QR_FROM = "<folder whose node_modules has qrcode>"; npx vite-node scripts/preview-confirmation-email.ts -- after`
writes `email-preview/after.html`, `after.txt` and `index.html` (desktop and mobile frames).

Images can be blocked by some email clients. The text version includes each
seat and manual ticket code for staff lookup. A secure web-ticket link and
recovery flow still need implementation; do not link to the current order page
without implementing access-token handling for emailed links.

Before launch, test the actual generated QR images and emails on common mobile
and desktop clients, verify the sender domain, and check Resend limits and
deliverability. The event details and pricing are provisional.

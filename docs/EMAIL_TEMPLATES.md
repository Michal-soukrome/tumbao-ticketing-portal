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

Images can be blocked by some email clients. The text version includes each
seat and manual ticket code for staff lookup. A secure web-ticket link and
recovery flow still need implementation; do not link to the current order page
without implementing access-token handling for emailed links.

Before launch, test the actual generated QR images and emails on common mobile
and desktop clients, verify the sender domain, and check Resend limits and
deliverability. The event details and pricing are provisional.

import { getSupabase } from '$lib/server/supabase';
import { getResend } from '$lib/server/resend';
import { getDigitalSlugsFromSession } from '$lib/server/checkoutSlugs';
import { escapeHtml } from '$lib/server/digitalDelivery';
import { formatTombstone } from '$lib/utils/artwork';
import { formatPrice } from '$lib/utils/formatPrice';
import { DIGITAL_LICENSE, DIGITAL_FILE_DESCRIPTION, DIGITAL_SELLER_NOTE } from '$lib/digitalLicense';
import { SITE_URL } from '$lib/seo';
import { error } from '@sveltejs/kit';

// One purchased file as the emails present it. `priceCents` is the drawing's
// own digital price (what the orders row records) and only the artist email
// prints it; null when the drawing row has since lost its price or vanished.
type DigitalItem = { slug: string; title: string; tombstone: string; priceCents: number | null };

const mutedLine = (text: string) =>
    `<div style="font-size:13px;color:#999;">${escapeHtml(text)}</div>`;

// The download page mints fresh signed URLs on every visit, so the email links
// the page rather than the files: a link that never expires, and no object
// path or signed URL sitting in an inbox. Same origin the buyer checked out
// on, so a dev purchase links back to dev.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function downloadPageUrl(session: any): string {
    let origin = SITE_URL;
    try {
        origin = new URL(session.success_url).origin;
    } catch {
        /* no usable success_url on the session — fall back to the live site */
    }
    return `${origin}/drawing/digital?session_id=${encodeURIComponent(session.id)}`;
}

// Deliberately not a receipt and carries no amounts: under Managed Payments
// Stripe/Link is the merchant of record and sends the receipt (with the tax
// it charged, in the buyer's currency). Any figure printed here could only
// disagree with it.
function buildDigitalCustomerEmail(customerName: string, items: DigitalItem[], downloadUrl: string) {
    const multiple = items.length > 1;
    const filesHtml = items
        .map((i) => `<li><strong>${escapeHtml(i.title)}</strong>${i.tombstone ? mutedLine(i.tombstone) : ''}</li>`)
        .join('');

    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#999;margin:0 0 32px;">iansebelius.com</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 24px;">Your digital ${multiple ? 'files are' : 'file is'} ready.</h1>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            Hi ${escapeHtml(customerName)},
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            Thank you for your purchase. ${multiple ? 'Each file is' : 'The file is'} ${escapeHtml(DIGITAL_FILE_DESCRIPTION)}:
          </p>
          <ul style="font-size:16px;color:#444;line-height:1.7;margin:0 0 24px;padding-left:20px;">${filesHtml}</ul>
          <p style="margin:0 0 16px;">
            <a href="${escapeHtml(downloadUrl)}" style="font-size:16px;color:#111;">Download your ${multiple ? 'files' : 'file'}</a>
          </p>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:0 0 32px;">
            This link keeps working — come back to it whenever you need ${multiple ? 'the files' : 'the file'} again.
          </p>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:0 0 10px;">
            ${escapeHtml(DIGITAL_LICENSE)}
          </p>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:0 0 32px;">
            ${escapeHtml(DIGITAL_SELLER_NOTE)} This email isn't a receipt; your receipt is sent separately by Link (Stripe).
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 32px;">
            If you have any questions, reply to this email or reach me at
            <a href="mailto:sebeliusancira@gmail.com" style="color:#111;">sebeliusancira@gmail.com</a>.
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0;">
            Thank you for supporting my work.<br/>
            — Ian
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/**
 * The email for a FREE file claimed through /api/digital/free. Same layout as
 * buildDigitalCustomerEmail, minus everything that belongs to a sale: no name
 * (the visitor only typed an address), no "thank you for your purchase", no
 * DIGITAL_SELLER_NOTE and no receipt sentence — nothing was sold and Link
 * sends nothing. Keeps the file description, the "link keeps working" line
 * and the licence, which apply to the file however it was obtained.
 */
export function buildFreeDigitalEmail(item: { title: string; tombstone: string }, downloadUrl: string) {
    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#999;margin:0 0 32px;">iansebelius.com</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 24px;">Your digital file is ready.</h1>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            Hi,
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            Here is the file you asked for. It is ${escapeHtml(DIGITAL_FILE_DESCRIPTION)}:
          </p>
          <ul style="font-size:16px;color:#444;line-height:1.7;margin:0 0 24px;padding-left:20px;"><li><strong>${escapeHtml(item.title)}</strong>${item.tombstone ? mutedLine(item.tombstone) : ''}</li></ul>
          <p style="margin:0 0 16px;">
            <a href="${escapeHtml(downloadUrl)}" style="font-size:16px;color:#111;">Download your file</a>
          </p>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:0 0 32px;">
            This link keeps working — come back to it whenever you need the file again.
          </p>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:0 0 32px;">
            ${escapeHtml(DIGITAL_LICENSE)}
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 32px;">
            If you have any questions, reply to this email or reach me at
            <a href="mailto:sebeliusancira@gmail.com" style="color:#111;">sebeliusancira@gmail.com</a>.
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0;">
            Thank you for your interest in my work.<br/>
            — Ian
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Prices are per file, straight from digital_price_cents — NOT
// session.amount_total, which under Managed Payments includes the tax Stripe
// withholds and remits, and so overstates what the sale earned.
function buildDigitalArtistEmail(items: DigitalItem[], customerName: string, customerEmail: string) {
    const multiple = items.length > 1;
    const filesHtml = items
        .map(
            (i) =>
                `${escapeHtml(i.title)} — ${i.priceCents != null ? escapeHtml(formatPrice(i.priceCents)) : 'price unknown'}${i.tombstone ? mutedLine(i.tombstone) : ''}`
        )
        .join('<br/>');

    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#999;margin:0 0 32px;">Sale Notification</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 32px;">You sold ${multiple ? `${items.length} digital files` : 'a digital file'}.</h1>
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;vertical-align:top;">File${multiple ? 's' : ''}</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${filesHtml}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Buyer</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${escapeHtml(customerName)} &lt;${escapeHtml(customerEmail)}&gt;</td>
            </tr>
          </table>
          <p style="font-size:13px;color:#999;line-height:1.6;margin:16px 0 0;">
            Prices are before tax. Stripe collects and remits the tax as merchant of record. Nothing to ship.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Undo a delivery claim after a failed customer email, so Stripe's retry can
// claim the rows again. Best effort: never throws, because the caller is about
// to 500 anyway. If it fails, the rows stay marked delivered and no retry will
// mail them, so the log line is the only trace.
async function releaseDeliveryClaim(sessionId: string, slugs: string[]) {
    const logFailure = (reason: unknown) =>
        console.error(`Error releasing delivery claim on ${slugs.join(', ')} for session ${sessionId} — buyer NOT emailed, retries will skip them:`, reason);
    try {
        const { error: releaseError } = await getSupabase()
            .from('orders')
            .update({ delivered_at: null })
            .eq('stripe_session_id', sessionId)
            .eq('kind', 'digital')
            .in('drawing_slug', slugs);
        if (releaseError) logFailure(releaseError);
    } catch (e) {
        logFailure(e);
    }
}

/**
 * Fulfil a paid digital-file session: one `kind = 'digital'` orders row per
 * file, then the buyer's email, then the artist's. Touches nothing on
 * `drawings` — a file has no `sold` flag to flip and no reservation to clear.
 *
 * Two guards, because recording and mailing can fail separately: the orders
 * unique constraint keeps a sale from being recorded twice, and an atomic claim
 * on `orders.delivered_at` keeps the buyer from being mailed twice. Throws a
 * 500, so Stripe retries, until the sale is recorded and Resend has accepted
 * the buyer's email. The artist email is only ever logged.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fulfillDigitalOrder(session: any) {
    const slugs = [...new Set(getDigitalSlugsFromSession(session).filter((s) => typeof s === 'string'))];
    if (slugs.length === 0) return;

    const { data: drawings, error: readError } = await getSupabase()
        .from('drawings')
        .select('slug, title, year, medium, width_cm, height_cm, digital_price_cents')
        .in('slug', slugs);

    if (readError) {
        console.error(`Error reading drawings for digital session ${session.id}:`, readError);
        throw error(500, 'Failed to record digital sale');
    }

    // Built from the session's slug list, not from the rows that came back: the
    // buyer has paid, so a drawing row that has since vanished still gets its
    // order recorded (price unknown) and its file named in the emails.
    const bySlug = new Map((drawings ?? []).map((d) => [d.slug, d]));
    const items: DigitalItem[] = slugs.map((slug) => {
        const d = bySlug.get(slug);
        return {
            slug,
            title: d?.title?.trim() || slug,
            tombstone: d
                ? formatTombstone({ year: d.year, medium: d.medium, widthCm: d.width_cm, heightCm: d.height_cm })
                : '',
            priceCents: d?.digital_price_cents ?? null,
        };
    });

    const customerEmail = session.customer_details?.email;
    const customerName  = session.customer_details?.name || 'there';

    // Guard for RECORDING the sale = the orders unique constraint. There is no
    // sold flag to flip atomically here (the same file sells to any number of
    // buyers), so ON CONFLICT DO NOTHING on (stripe_session_id, drawing_slug)
    // makes a replay a no-op. The rows this call actually inserted come back,
    // but only the missing-column fallback below reads them.
    //
    // amount_total is that file's own digital_price_cents, pre-tax — never the
    // session total (see buildDigitalArtistEmail).
    const { data: inserted, error: insertError } = await getSupabase()
        .from('orders')
        .upsert(
            items.map((i) => ({
                drawing_slug: i.slug,
                stripe_session_id: session.id,
                payment_intent: session.payment_intent ?? null,
                amount_total: i.priceCents,
                customer_name: customerName,
                customer_email: customerEmail ?? null,
                shipping_address: null,
                shipped_at: null,
                kind: 'digital' as const,
            })),
            { onConflict: 'stripe_session_id,drawing_slug', ignoreDuplicates: true }
        )
        .select('drawing_slug');

    // Fatal — the OPPOSITE of the physical path, where an orders-insert failure
    // is only logged. There, the sold-flip has already committed and is the
    // record of the sale; a retry would no-op on it, so throwing gains nothing.
    // Here the orders row IS the record (and what the download page reads), and
    // no email has gone out, so a 500 makes Stripe retry safely. That holds even
    // if the insert committed and only its response was lost: the retry inserts
    // nothing, but the rows are still unclaimed, so it mails them.
    //
    // The same reasoning makes a failed CUSTOMER email fatal further down: the
    // email is the delivery, and undoing the claim lets a retry send it.
    if (insertError) {
        console.error(`Error inserting digital order records for ${slugs.join(', ')}:`, insertError);
        throw error(500, 'Failed to record digital sale');
    }

    // Guard for MAILING = this claim. One UPDATE, so when two deliveries race
    // only one gets each row back. An error is fatal: nothing has been sent yet.
    const { data: claimed, error: claimError } = await getSupabase()
        .from('orders')
        .update({ delivered_at: new Date().toISOString() })
        .eq('stripe_session_id', session.id)
        .eq('kind', 'digital')
        .is('delivered_at', null)
        .select('drawing_slug');

    // delivered_at is newer than the table. On a DB without it, fall back to the
    // behaviour from before it existed: mail only the rows just inserted, and
    // log a failed send rather than throw, since a retry would insert nothing
    // and so mail nothing.
    const markerMissing = claimError?.code === 'PGRST204' || claimError?.code === '42703';
    if (markerMissing) {
        console.error('orders.delivered_at missing — run scripts/migrations/2026-12-22-orders-delivered-at.sql. Mailing without the delivery marker.');
    } else if (claimError) {
        console.error(`Error claiming delivery of ${slugs.join(', ')} for session ${session.id}:`, claimError);
        throw error(500, 'Failed to claim digital delivery');
    }

    // Nothing to mail: this session was already fulfilled (a Stripe retry or a
    // manual resend). Stay quiet — no second email.
    const toMail = new Set(((markerMissing ? inserted : claimed) ?? []).map((o) => o.drawing_slug));
    const fulfilled = items.filter((i) => toMail.has(i.slug));
    if (fulfilled.length === 0) {
        console.log(`Digital files already fulfilled by this session, skipping: ${slugs.join(', ')}`);
        return;
    }
    const fulfilledSlugs = fulfilled.map((i) => i.slug);
    console.log(`Digital files sold: ${fulfilledSlugs.join(', ')}`);

    // Reports success instead of throwing, and logs a failure with its label so
    // the log names which email was lost. getResend() is called inside the try
    // because it throws when RESEND_API_KEY is unset: that is a failed send
    // like any other, not a crash that would skip the unclaim below.
    type EmailPayload = Parameters<ReturnType<typeof getResend>['emails']['send']>[0];
    const sendEmail = async (label: string, payload: EmailPayload): Promise<boolean> => {
        try {
            // Resend resolves with an `error` field rather than rejecting; check both.
            const { error: sendError } = await getResend().emails.send(payload);
            if (!sendError) return true;
            console.error(`Error sending ${label} for ${fulfilledSlugs.join(', ')}:`, sendError);
        } catch (e) {
            console.error(`Error sending ${label} for ${fulfilledSlugs.join(', ')}:`, e);
        }
        return false;
    };

    // No address on the session: nothing to deliver, so the claim stands.
    if (customerEmail) {
        const delivered = await sendEmail('digital customer confirmation', {
            from:    'Ian Sebelius <no-reply@iansebelius.com>',
            to:      customerEmail,
            subject: fulfilled.length > 1 ? `Your digital files (${fulfilled.length})` : `Your digital file — ${fulfilled[0].title}`,
            html:    buildDigitalCustomerEmail(customerName, fulfilled, downloadPageUrl(session)),
        });
        if (!delivered && !markerMissing) {
            await releaseDeliveryClaim(session.id, fulfilledSlugs);
            throw error(500, 'Failed to send digital delivery email');
        }
    }

    // Second, and only once the buyer's email is settled: a customer failure
    // above throws before this is sent, so Stripe's retries can't notify the
    // artist twice. Never fatal: by now the buyer has their file, and the sale
    // shows in /admin/sales either way.
    await sendEmail('digital artist notification', {
        from:    'Store <no-reply@iansebelius.com>',
        to:      'sebeliusancira@gmail.com',
        subject: fulfilled.length > 1 ? `Sold: ${fulfilled.length} digital files` : `Sold: digital file ${fulfilledSlugs[0]}`,
        html:    buildDigitalArtistEmail(fulfilled, customerName, customerEmail ?? 'unknown'),
    });
}

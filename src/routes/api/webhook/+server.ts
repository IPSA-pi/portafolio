import { getStripe } from '$lib/server/stripe';
import { getSupabase } from '$lib/server/supabase';
import { getResend } from '$lib/server/resend';
import { getSlugsFromSession, isDigitalSession } from '$lib/server/checkoutSlugs';
import { fulfillDigitalOrder } from '$lib/server/digitalOrders';
import { releaseSessionReservations } from '$lib/server/reservations';
import { formatTombstone } from '$lib/utils/artwork';
import { shippingOptionForAmount, type ShippingOption } from '$lib/shipping';
import { escapeHtml, signDownloads, buildDownloadSection, DOWNLOAD_URL_TTL_SECONDS, type EmailItem } from '$lib/server/digitalDelivery';
import { env } from '$env/dynamic/private';
import { error, json } from '@sveltejs/kit';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toEmailItems(rows: any[], downloads?: Map<string, string>): EmailItem[] {
    return rows.map((d) => ({
        slug:  d.slug,
        title: d.title?.trim() || d.slug,
        tombstone: formatTombstone({
            year:     d.year,
            medium:   d.medium,
            widthCm:  d.width_cm,
            heightCm: d.height_cm,
        }),
        downloadUrl: downloads?.get(d.slug),
    }));
}

const mutedLine = (text: string) =>
    `<div style="font-size:13px;color:#999;">${escapeHtml(text)}</div>`;

function buildCustomerEmail(customerName: string, items: EmailItem[], shipping: ShippingOption | null) {
    const multiple = items.length > 1;
    const downloadsHtml = buildDownloadSection(items);
    const drawingsHtml = multiple
        ? `<ul style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;padding-left:20px;">${items
              .map((i) => `<li><strong>${escapeHtml(i.title)}</strong>${i.tombstone ? mutedLine(i.tombstone) : ''}</li>`)
              .join('')}</ul>`
        : `<strong>${escapeHtml(items[0].title)}</strong>`;

    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#999;margin:0 0 32px;">iansebelius.com</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 24px;">Thank you for your purchase.</h1>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            Hi ${escapeHtml(customerName)},
          </p>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            ${multiple
                ? `Your original drawings are on their way to you soon:`
                : `Your original drawing ${drawingsHtml} is on its way to you soon.`}
          </p>
          ${multiple
              ? drawingsHtml
              : items[0].tombstone
                  ? `<p style="font-size:13px;color:#999;line-height:1.7;margin:0 0 16px;">${escapeHtml(items[0].tombstone)}</p>`
                  : ''}
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            I'll pack ${multiple ? 'them' : 'it'} carefully and ship ${multiple ? 'them' : 'it'} within 3–5 business days.
            ${shipping?.id === 'standard'
                ? `You'll receive a follow-up email once ${multiple ? 'they ship' : 'it ships'}. Standard international mail isn't tracked, so please allow a few weeks for delivery.`
                : `You'll receive a follow-up email with tracking information once ${multiple ? 'they ship' : 'it ships'}.`}
          </p>
          ${downloadsHtml}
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

function artistNotificationEmail(items: EmailItem[], customerName: string, customerEmail: string, address: any, amountTotal: number, shippingCents: number | null, shipping: ShippingOption | null) {
    const cad = (cents: number) => new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(cents / 100);
    // Which mail service the buyer paid for — the one thing the owner must
    // not get wrong at the post office. An amount that matches no current
    // option (prices edited since the session was created) still shows.
    const formattedShipping = shipping
        ? `${escapeHtml(shipping.label)} — ${shipping.amountCents === 0 ? 'free' : cad(shipping.amountCents)}`
        : shippingCents != null ? cad(shippingCents) : 'Not recorded';
    const formattedAmount = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(amountTotal / 100);
    const formattedAddress = escapeHtml(
        address
            ? [address.line1, address.line2, address.city, address.state, address.postal_code, address.country].filter(Boolean).join(', ')
            : 'No address provided',
    );

    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#999;margin:0 0 32px;">Sale Notification</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 32px;">You sold ${items.length > 1 ? `${items.length} drawings` : 'a drawing'}.</h1>
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Drawing${items.length > 1 ? 's' : ''}</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${items
                  .map((i) => `${escapeHtml(i.title)}${i.tombstone ? mutedLine(i.tombstone) : ''}`)
                  .join('<br/>')}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Amount</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${formattedAmount}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Shipping</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${formattedShipping}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Buyer</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${escapeHtml(customerName)} &lt;${escapeHtml(customerEmail)}&gt;</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;vertical-align:top;">Ship to</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${formattedAddress}</td>
            </tr>
          </table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Sent to the owner only, when a buyer paid for a drawing that had already
// been sold in person. Plain and loud on purpose — it's a to-do, not a receipt.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collisionEmail(collided: string[], session: any) {
    const multiple = collided.length > 1;
    const buyerEmail = session.customer_details?.email ?? 'unknown';
    const buyerName  = session.customer_details?.name ?? 'unknown';

    return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f9f9;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:48px;">
        <tr><td>
          <p style="font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#c00;margin:0 0 32px;">Action needed</p>
          <h1 style="font-size:28px;font-weight:400;color:#111;margin:0 0 24px;">
            Someone paid for ${multiple ? 'drawings that were' : 'a drawing that was'} already sold.
          </h1>
          <p style="font-size:16px;color:#444;line-height:1.7;margin:0 0 16px;">
            ${multiple ? 'These were' : 'This was'} marked sold in person, so the online buyer
            can't be fulfilled. <strong>Refund them in Stripe</strong> and let them know.
          </p>
          <ul style="font-size:16px;color:#444;line-height:1.7;margin:0 0 24px;padding-left:20px;">
            ${collided.map((s) => `<li><strong>${escapeHtml(s)}</strong></li>`).join('')}
          </ul>
          <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;">
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Buyer</td>
              <td style="font-size:16px;color:#111;padding-bottom:16px;">${escapeHtml(buyerName)} — ${escapeHtml(buyerEmail)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Session</td>
              <td style="font-size:14px;color:#111;padding-bottom:16px;font-family:monospace;">${escapeHtml(session.id)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#999;padding-bottom:4px;">Payment</td>
              <td style="font-size:14px;color:#111;padding-bottom:16px;font-family:monospace;">${escapeHtml(session.payment_intent ?? 'unknown')}</td>
            </tr>
          </table>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

async function fulfillOrder(session: any) {
    const slugs = getSlugsFromSession(session);
    if (slugs.length === 0) return;

    // Atomic idempotency guard: only proceed for slugs that actually flip
    // sold false -> true. If two deliveries of the same (or related) event
    // race, or a retry arrives after a partial success, only the
    // still-unsold slugs come back — already-fulfilled ones are silently
    // skipped instead of being fulfilled (and emailed) twice.
    const { data: updated, error: updateError } = await getSupabase()
        .from('drawings')
        .update({ sold: true, reserved: false, reserved_at: null })
        .in('slug', slugs)
        .eq('sold', false)
        // Artwork metadata comes back on the same query the sold-flip already
        // runs — the emails below need it; the orders insert still uses only
        // slug + price_cents. digital_object_path rides along for the free
        // download link, and stays server-side: it names an object in a private
        // bucket. It is only handed to signDownloads, which uses it as a
        // "has a master" check and never puts it in the link (the link
        // carries the slug).
        .select('slug, price_cents, title, year, medium, width_cm, height_cm, digital_object_path');

    if (updateError) {
        console.error('Error marking drawings sold:', updateError);
        throw error(500, 'Failed to record sale');
    }

    const rows = updated ?? [];
    const soldSlugs = rows.map((d) => d.slug);
    const missing = slugs.filter((s) => !soldSlugs.includes(s));

    // A slug we didn't flip is one of two things: one this same session already
    // fulfilled (a Stripe webhook retry — normal, stay quiet), or one that was
    // sold out from under this buyer at the booth while they were in checkout,
    // who then went on to pay. Our own fulfilment always writes an orders row
    // keyed by this session id, so the table tells the two apart.
    //
    // Note this also catches the partial case — a cart where only some of the
    // drawings were taken at the booth still fulfils the rest below.
    if (missing.length > 0) {
        const { data: ourOrders } = await getSupabase()
            .from('orders')
            .select('drawing_slug')
            .eq('stripe_session_id', session.id);
        const alreadyOurs = new Set((ourOrders ?? []).map((o) => o.drawing_slug));
        const collided = missing.filter((s) => !alreadyOurs.has(s));

        if (collided.length > 0) {
            // Deliberately no orders row for these — the booth sale already
            // wrote one, and a second would double-count the revenue — and no
            // automated customer email: the refund and the apology are the
            // owner's to make, not a template's. Just make sure they hear.
            console.error(
                `COLLISION: session ${session.id} paid for already-sold ${collided.join(', ')} — refund required`
            );
            // This is the one email whose delivery really matters — a buyer is
            // owed money until the owner acts on it. Resend resolves with an
            // `error` field rather than rejecting, so a bare try/catch would
            // let a failed send pass silently; check both.
            try {
                const { error: sendError } = await getResend().emails.send({
                    from:    'Store <no-reply@iansebelius.com>',
                    to:      'sebeliusancira@gmail.com',
                    subject: `ACTION NEEDED — refund ${collided.join(', ')}`,
                    html:    collisionEmail(collided, session),
                });
                if (sendError) {
                    console.error(`Collision alert REJECTED for ${session.id}:`, sendError);
                }
            } catch (e) {
                console.error(`Collision alert FAILED to send for ${session.id}:`, e);
            }
        } else {
            console.log(`Drawings already fulfilled by this session, skipping: ${missing.join(', ')}`);
        }
    }

    if (rows.length === 0) return;

    // Sign the free digital copies before building the emails. Non-fatal
    // throughout: a drawing with no master, or a signing failure, simply drops
    // out of the download section — the sale is already recorded and the
    // original still ships.
    const downloads = await signDownloads(rows, DOWNLOAD_URL_TTL_SECONDS);
    const emailItems = toEmailItems(rows, downloads);
    console.log(`Drawings marked as sold: ${soldSlugs.join(', ')}`);

    const customerEmail = session.customer_details?.email;
    const customerName  = session.customer_details?.name || 'there';
    // Stripe moved this field to collected_information in the API versions
    // this webhook is pinned to; fall back to the legacy location just in case.
    const shippingAddress = session.collected_information?.shipping_details?.address
        ?? session.shipping_details?.address;
    const amountTotal   = session.amount_total;
    // What the buyer paid for shipping, and which option that was (free in
    // Canada; standard or registered abroad — see $lib/shipping).
    const shippingCents: number | null = session.shipping_cost?.amount_total ?? null;
    const shipping = shippingOptionForAmount(shippingCents);

    // Durable sale record, one row per drawing. Independent of the emails
    // below (which can fail to send) — an insert failure here must never
    // throw, since the sale is already recorded on the drawings and a
    // Stripe retry after sold=true would just re-enter fulfillOrder and
    // no-op on the idempotency guard above.
    //
    // amount_total is per-drawing (that row's price_cents), not the whole
    // session's total — writing the session total on every row would
    // overcount revenue N times for an N-item cart. No discounts today, and
    // the shipping fee (a per-order cost passed through to Canada Post) is
    // deliberately left out, so per-item price is the honest allocation.
    const orderRows = rows.map(({ slug, price_cents }) => ({
        drawing_slug: slug,
        stripe_session_id: session.id,
        payment_intent: session.payment_intent ?? null,
        amount_total: price_cents ?? null,
        customer_name: customerName,
        customer_email: customerEmail ?? null,
        shipping_address: shippingAddress ?? null,
    }));
    // The shipping option goes on every row of the session (one package),
    // like shipped_at — it's what /admin/sales shows the owner at the post
    // office. These two columns are newer than the table
    // (scripts/migrations/2026-10-02-orders-shipping-method.sql): if a DB
    // doesn't have them yet, insert again without them rather than lose the
    // whole order record over a display field.
    let { error: insertError } = await getSupabase()
        .from('orders')
        .insert(orderRows.map((r) => ({
            ...r,
            shipping_method: shipping?.id ?? null,
            shipping_cents: shippingCents,
        })));
    if (insertError && (insertError.code === 'PGRST204' || insertError.code === '42703')) {
        console.error('orders.shipping_method / shipping_cents missing — run the 2026-10-02 migration. Inserting without them.');
        ({ error: insertError } = await getSupabase().from('orders').insert(orderRows));
    }

    // supabase-js does not throw on a DB/PostgREST error — it comes back on
    // the result object — so this must be checked explicitly or a failure
    // here is silently swallowed (which is exactly what was happening: the
    // live DB doesn't have the orders table yet, so every insert has been
    // failing with zero log output).
    if (insertError) {
        console.error(`Error inserting order records for ${soldSlugs.join(', ')}:`, insertError);
    }

    // The DB write above is now committed, so these drawings are already
    // sold — a Stripe retry would hit the idempotency guard and skip this
    // block entirely. That means a failed send here can't be fixed by
    // retrying; we log each failure (for manual follow-up) instead of
    // throwing, so we don't return a false 500 for an already-recorded sale.
    // Promise.allSettled (rather than sequential awaits) so a slow/failed
    // customer email doesn't delay or block the artist notification.
    // Labelled so a failure names which email was lost: the buyer's confirmation
    // and the artist notification have different consequences, and an unlabelled
    // log leaves the owner unable to tell whether the buyer heard anything.
    const emailSends: { label: string; send: Promise<{ error: unknown }> }[] = [];
    if (customerEmail) {
        emailSends.push({ label: 'customer confirmation', send: getResend().emails.send({
            from:    'Ian Sebelius <no-reply@iansebelius.com>',
            to:      customerEmail,
            subject: soldSlugs.length > 1 ? `Your original drawings (${soldSlugs.length})` : `Your original drawing — ${soldSlugs[0]}`,
            html:    buildCustomerEmail(customerName, emailItems, shipping),
        }) });
    }
    emailSends.push({ label: 'artist notification', send: getResend().emails.send({
        from:    'Store <no-reply@iansebelius.com>',
        to:      'sebeliusancira@gmail.com',
        subject: soldSlugs.length > 1 ? `Sold: ${soldSlugs.length} drawings` : `Sold: ${soldSlugs[0]}`,
        html:    artistNotificationEmail(emailItems, customerName, customerEmail ?? 'unknown', shippingAddress, amountTotal, shippingCents, shipping),
    }) });

    const results = await Promise.allSettled(emailSends.map((e) => e.send));
    results.forEach((result, i) => {
        const { label } = emailSends[i];
        // Resend resolves with an `error` field rather than rejecting — the same
        // shape the collision alert above already guards against. Checking only
        // for `rejected` here let every send failure pass silently, which is the
        // one thing this block exists to prevent. Check both.
        if (result.status === 'rejected') {
            console.error(`Error sending ${label} for ${soldSlugs.join(', ')}:`, result.reason);
        } else if (result.value?.error) {
            console.error(`Error sending ${label} for ${soldSlugs.join(', ')}:`, result.value.error);
        }
    });
}

export const POST = async ({ request }) => {
    const body = await request.text();
    const signature = request.headers.get('stripe-signature');

    if (!signature) {
        throw error(400, 'Missing stripe-signature');
    }

    let event;
    try {
        // constructEventAsync, not constructEvent: on Cloudflare Workers the
        // only crypto is SubtleCrypto, which is async-only — the sync variant
        // works in local dev (Node) but throws on every real delivery.
        event = await getStripe().webhooks.constructEventAsync(body, signature, env.STRIPE_WEBHOOK_SECRET as string);
    } catch (err: any) {
        console.error('Webhook signature verification failed:', err.message);
        throw error(400, `Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
        const session = event.data.object as any;
        // checkout.session.completed also fires for delayed payment methods
        // (e.g. OXXO/bank transfers in MX) with payment_status 'unpaid' — the
        // async_payment_succeeded/failed events below are what actually settle
        // those. Only fulfill here once payment has actually cleared.
        if (session.payment_status === 'paid') {
            await (isDigitalSession(session) ? fulfillDigitalOrder(session) : fulfillOrder(session));
        }
    }

    if (event.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data.object as any;
        await (isDigitalSession(session) ? fulfillDigitalOrder(session) : fulfillOrder(session));
    }

    // The two release handlers below need no digital branch: a digital session
    // carries no `slug`/`slugs` metadata, so releaseSessionReservations no-ops.
    if (event.type === 'checkout.session.async_payment_failed') {
        const session = event.data.object as any;
        await releaseSessionReservations(session);
    }

    if (event.type === 'checkout.session.expired') {
        const session = event.data.object as any;
        await releaseSessionReservations(session);
    }

    return json({ received: true });
};

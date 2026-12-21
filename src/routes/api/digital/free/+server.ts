import { getSupabase } from '$lib/server/supabase';
import { getResend } from '$lib/server/resend';
import { digitalIsFree } from '$lib/server/digital';
import { buildFreeDigitalEmail } from '$lib/server/digitalOrders';
import { formatTombstone } from '$lib/utils/artwork';
import { json } from '@sveltejs/kit';

// Resend's free plan allows 100 emails a day, and purchase confirmations
// (two per physical sale, two per paid digital sale) share that quota. Free
// claims are capped well below it so a burst of claims can never starve a
// paying buyer's confirmation, and one address gets at most one mail per
// drawing per window.
const FREE_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_FREE_CLAIMS_PER_WINDOW = 40;

const MAX_EMAIL_LENGTH = 254;
// Deliberately loose: one @, something on each side, a dot in the domain, no
// whitespace. The real check is whether the mail arrives.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const NOT_FREE = 'This file isn’t available for free.';

// Claim a FREE digital file (Free ⇔ digitalIsFree: a master exists and the
// price is exactly 0). The visitor gives an address and gets an email linking
// the download page. The record is an orders row whose stripe_session_id is
// `free_<uuid>` — that prefix is the only marker — and that id is the bearer
// credential for /drawing/digital, so it is never returned here: the inbox is
// the only way to the file. Responses are only `{ ok: true }` or `{ error }`.
export const POST = async ({ request, url }) => {
    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return json({ error: 'Invalid request' }, { status: 400 });
    }
    const { slug, email: rawEmail } = (body ?? {}) as { slug?: unknown; email?: unknown };

    if (typeof slug !== 'string' || slug.length === 0) {
        return json({ error: 'Missing drawing' }, { status: 400 });
    }
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_SHAPE.test(email)) {
        return json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }

    const supabase = getSupabase();

    const { data: drawing, error: readError } = await supabase
        .from('drawings')
        .select('slug, title, year, medium, width_cm, height_cm, digital_object_path, digital_price_cents')
        .eq('slug', slug)
        .maybeSingle();
    if (readError) {
        console.error(`Free claim: error reading drawing ${slug}:`, readError);
        return json({ error: 'Something went wrong — please try again.' }, { status: 500 });
    }
    // Same wording for "no such drawing" and "not free": a paid or unoffered
    // file can never be claimed here.
    if (!drawing || !digitalIsFree(drawing)) {
        return json({ error: NOT_FREE }, { status: 409 });
    }

    const since = new Date(Date.now() - FREE_CLAIM_WINDOW_MS).toISOString();

    // (a) The same address already claimed this drawing in the window: answer
    // exactly as a fresh claim would, and send nothing.
    const { count: repeatCount, error: repeatError } = await supabase
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .like('stripe_session_id', 'free\\_%')
        .eq('customer_email', email)
        .eq('drawing_slug', slug)
        .gte('created_at', since);
    if (repeatError) {
        console.error(`Free claim: error checking repeat claims for ${slug}:`, repeatError);
        return json({ error: 'Something went wrong — please try again.' }, { status: 500 });
    }
    if ((repeatCount ?? 0) > 0) {
        return json({ ok: true });
    }

    // (b) Site-wide daily cap, to protect the shared Resend quota.
    const { count: dailyCount, error: dailyError } = await supabase
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .like('stripe_session_id', 'free\\_%')
        .gte('created_at', since);
    if (dailyError) {
        console.error('Free claim: error counting daily claims:', dailyError);
        return json({ error: 'Something went wrong — please try again.' }, { status: 500 });
    }
    if ((dailyCount ?? 0) >= MAX_FREE_CLAIMS_PER_WINDOW) {
        return json({ error: 'Too many requests today — please try again tomorrow.' }, { status: 429 });
    }

    const sessionId = `free_${crypto.randomUUID()}`;
    const { error: insertError } = await supabase.from('orders').insert({
        drawing_slug: slug,
        stripe_session_id: sessionId,
        payment_intent: null,
        amount_total: 0,
        customer_name: null,
        customer_email: email,
        shipping_address: null,
        kind: 'digital',
    });
    if (insertError) {
        console.error(`Free claim: error inserting order for ${slug}:`, insertError);
        return json({ error: 'Something went wrong — please try again.' }, { status: 500 });
    }

    const title = drawing.title?.trim() || drawing.slug;
    const tombstone = formatTombstone({
        year: drawing.year,
        medium: drawing.medium,
        widthCm: drawing.width_cm,
        heightCm: drawing.height_cm,
    });
    // Same origin the visitor claimed on, so a dev claim links back to dev.
    const downloadUrl = `${url.origin}/drawing/digital?session_id=${encodeURIComponent(sessionId)}`;

    let sendError: unknown = null;
    try {
        // getResend() reads RESEND_API_KEY per request and throws if unset —
        // caught here like any other send failure.
        const result = await getResend().emails.send({
            from: 'Ian Sebelius <no-reply@iansebelius.com>',
            to: email,
            subject: `Your digital file — ${title}`,
            html: buildFreeDigitalEmail({ title, tombstone }, downloadUrl),
        });
        // Resend resolves with an `error` field rather than rejecting.
        sendError = result.error ?? null;
    } catch (err) {
        sendError = err ?? new Error('unknown send failure');
    }

    if (sendError) {
        console.error(`Free claim: error sending free digital file email for ${slug}:`, sendError);
        // Undo the claim so the 24 h repeat rule doesn't swallow the retry.
        const { error: deleteError } = await supabase.from('orders').delete().eq('stripe_session_id', sessionId);
        if (deleteError) {
            console.error(`Free claim: error deleting unsent claim ${sessionId}:`, deleteError);
        }
        return json({ error: 'Couldn’t send the email — please try again.' }, { status: 502 });
    }

    return json({ ok: true });
};

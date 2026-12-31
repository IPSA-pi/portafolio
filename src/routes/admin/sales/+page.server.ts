import { getSupabase } from '$lib/server/supabase';
import { STALE_RESERVATION_MS } from '$lib/server/reservations';
import { variantUrl } from '$lib/server/loadNotebook';
import { shippingOptionById } from '$lib/shipping';
import type { PageServerLoad } from './$types';

// Owner-only sales & inventory dashboard. Dynamic data — never prerender.
// The /admin layout load + Cloudflare Access already gate this page; the
// service-role Supabase client reads the private `orders` table safely
// because this only ever runs server-side.
export const prerender = false;

type NotebookRow = {
    notebook: string;
    total: number;
    sold: number;
    forSale: number; // priced, unsold, not actively reserved — buyable right now
    reserved: number; // active hold (reserved within the stale window)
    unlisted: number; // no price set — not for sale yet
};

export type RecentOrder = {
    sessionId: string;
    createdAt: string;
    customerName: string | null;
    customerEmail: string | null;
    address: string;
    slugs: string[];
    amount: number;
    // Same on every row of a session (a checkout ships as one package) —
    // taken from whichever row is seen first.
    shippedAt: string | null;
    trackingNumber: string | null;
    // Which shipping option the buyer paid for, and the fee for the whole
    // order. Same on every row of a session. Both null when not recorded:
    // orders from before the columns existed, in-person sales, digital files.
    // `shippingTracked` is the part the owner acts on — registered mail needs
    // a tracking number from the counter.
    shippingLabel: string | null;
    shippingCents: number | null;
    shippingTracked: boolean;
    // In-person (booth) sale — stripe_session_id is 'manual_<uuid>', not a
    // real Stripe session. customerName/customerEmail/address are always
    // null/empty for these (see /admin/drawings/sold).
    manual: boolean;
    paymentMethod: string | null;
    // Paid digital file (orders.kind = 'digital') — nothing to ship, no address.
    digital: boolean;
    // Free digital claim (stripe_session_id 'free_<uuid>') — not a sale. These
    // are kept out of recentOrders and listed separately as FreeClaim.
    free: boolean;
    // Paid digital order whose delivery email Resend never accepted (any row of
    // the session). Stays false on a DB without orders.delivered_at.
    emailNotSent: boolean;
};

// The public gallery variants of a drawing named on this page.
export type DrawingPreview = { sm: string; md: string; lg: string };

export type FreeClaim = {
    id: string;
    createdAt: string;
    email: string | null;
    slug: string;
};

const isFreeClaim = (o: { stripe_session_id: string }) => o.stripe_session_id.startsWith('free_');

// How old an unstamped digital order must be before it is flagged: younger than
// this, the webhook may still be in flight.
const UNDELIVERED_AFTER_MS = 15 * 60 * 1000;

export const load: PageServerLoad = async () => {
    try {
        const supabase = getSupabase();
        const [ordersRes, drawingsRes] = await Promise.all([
            supabase
                .from('orders')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000),
            supabase
                .from('drawings')
                .select('slug, notebook, storage_url, price_cents, sold, reserved, reserved_at'),
        ]);

        const orders = ordersRes.data ?? [];
        const drawings = drawingsRes.data ?? [];
        const now = Date.now();

        // ── Revenue & orders ─────────────────────────────────────────────
        // amount_total is per-drawing (see schema.sql), so summing rows is the
        // honest revenue total. One Stripe session can span several rows (a
        // cart), so distinct session ids give the order count.
        const day = 24 * 60 * 60 * 1000;
        const since7 = now - 7 * day;
        const since30 = now - 30 * day;

        let totalRevenue = 0;
        let revenue7 = 0;
        let revenue30 = 0;
        const sessions = new Set<string>();

        for (const o of orders) {
            const amt = o.amount_total ?? 0;
            const t = new Date(o.created_at).getTime();
            totalRevenue += amt;
            if (t >= since7) revenue7 += amt;
            if (t >= since30) revenue30 += amt;
            // Free claims are $0 rows, not orders: keep them out of the count
            // (and so the average). Revenue sums above are unaffected.
            if (!isFreeClaim(o)) sessions.add(o.stripe_session_id);
        }

        const orderCount = sessions.size;
        // The tile says "N drawings sold": a digital file is a row here but not
        // a drawing sold, and the same file can sell any number of times.
        const unitsSold = orders.filter((o) => o.kind !== 'digital').length;
        const avgOrderValue = orderCount > 0 ? Math.round(totalRevenue / orderCount) : 0;

        // ── Recent orders, grouped by session (one card = one checkout) ───
        // orders arrive newest-first, so Map insertion order is newest-first too.
        // Free claims are skipped here so they can't crowd real orders out of
        // the 25; they get their own list below.
        const grouped = new Map<string, RecentOrder>();
        for (const o of orders) {
            if (isFreeClaim(o)) continue;
            const g =
                grouped.get(o.stripe_session_id) ??
                ({
                    sessionId: o.stripe_session_id,
                    createdAt: o.created_at,
                    customerName: o.customer_name,
                    customerEmail: o.customer_email,
                    address: formatAddress(o.shipping_address),
                    slugs: [],
                    amount: 0,
                    shippedAt: o.shipped_at ?? null,
                    trackingNumber: o.tracking_number ?? null,
                    // A method this code no longer knows (options renamed
                    // since) still shows, as its raw id.
                    shippingLabel: shippingOptionById(o.shipping_method)?.label ?? o.shipping_method ?? null,
                    shippingCents: o.shipping_cents ?? null,
                    shippingTracked: shippingOptionById(o.shipping_method)?.tracked ?? false,
                    manual: o.stripe_session_id.startsWith('manual_'),
                    paymentMethod: o.payment_method ?? null,
                    digital: o.kind === 'digital',
                    free: false,
                    emailNotSent: false,
                } as RecentOrder);
            g.slugs.push(o.drawing_slug);
            g.amount += o.amount_total ?? 0;
            // Strictly null: without the column the key is absent (undefined),
            // which means unknown, not undelivered.
            if (
                o.kind === 'digital' &&
                o.delivered_at === null &&
                now - new Date(o.created_at).getTime() > UNDELIVERED_AFTER_MS
            ) {
                g.emailNotSent = true;
            }
            grouped.set(o.stripe_session_id, g);
        }
        const recentOrders = [...grouped.values()].slice(0, 25);

        // One claim = one row (newest-first). Newest 25.
        const freeClaims: FreeClaim[] = orders
            .filter(isFreeClaim)
            .slice(0, 25)
            .map((o) => ({
                id: o.id ?? `${o.stripe_session_id}:${o.drawing_slug}`,
                createdAt: o.created_at,
                email: o.customer_email ?? null,
                slug: o.drawing_slug,
            }));

        // Preview images, only for the slugs listed above. A slug whose drawing
        // row is gone has no entry, and the page shows it as plain text.
        const shownSlugs = new Set([
            ...recentOrders.flatMap((o) => o.slugs),
            ...freeClaims.map((c) => c.slug),
        ]);
        const previews: Record<string, DrawingPreview> = {};
        for (const d of drawings) {
            if (!d.storage_url || !shownSlugs.has(d.slug)) continue;
            previews[d.slug] = {
                sm: variantUrl(d.storage_url, 'sm'),
                md: variantUrl(d.storage_url, 'md'),
                lg: variantUrl(d.storage_url, 'lg'),
            };
        }

        // ── Inventory, per notebook ──────────────────────────────────────
        const byNotebook = new Map<string, NotebookRow>();
        const totals: Omit<NotebookRow, 'notebook'> = {
            total: 0,
            sold: 0,
            forSale: 0,
            reserved: 0,
            unlisted: 0,
        };

        for (const d of drawings) {
            const row =
                byNotebook.get(d.notebook) ??
                ({ notebook: d.notebook, total: 0, sold: 0, forSale: 0, reserved: 0, unlisted: 0 } as NotebookRow);

            const activelyReserved =
                d.reserved &&
                d.reserved_at != null &&
                now - new Date(d.reserved_at).getTime() < STALE_RESERVATION_MS;

            row.total++;
            totals.total++;
            if (d.sold) {
                row.sold++;
                totals.sold++;
            } else if (d.price_cents == null) {
                row.unlisted++;
                totals.unlisted++;
            } else if (activelyReserved) {
                row.reserved++;
                totals.reserved++;
            } else {
                row.forSale++;
                totals.forSale++;
            }

            byNotebook.set(d.notebook, row);
        }

        const inventory = [...byNotebook.values()].sort((a, b) => a.notebook.localeCompare(b.notebook));

        // Full per-drawing order history as CSV (one row per orders-table row),
        // for accounting/taxes. Built here so the page just triggers a download.
        const csv = buildOrdersCsv(orders);

        return {
            kpis: {
                totalRevenue,
                revenue30,
                revenue7,
                orderCount,
                unitsSold,
                avgOrderValue,
                forSale: totals.forSale,
                reserved: totals.reserved,
                unlisted: totals.unlisted,
            },
            totals,
            recentOrders,
            freeClaims,
            previews,
            inventory,
            csv,
            ok: !ordersRes.error && !drawingsRes.error,
        };
    } catch (err) {
        // Missing env / table not created yet — render an empty dashboard, not a 500.
        console.error('sales dashboard load error:', (err as Error).message);
        return {
            kpis: {
                totalRevenue: 0,
                revenue30: 0,
                revenue7: 0,
                orderCount: 0,
                unitsSold: 0,
                avgOrderValue: 0,
                forSale: 0,
                reserved: 0,
                unlisted: 0,
            },
            totals: { total: 0, sold: 0, forSale: 0, reserved: 0, unlisted: 0 },
            recentOrders: [] as RecentOrder[],
            freeClaims: [] as FreeClaim[],
            previews: {} as Record<string, DrawingPreview>,
            inventory: [] as NotebookRow[],
            csv: '',
            ok: false,
        };
    }
};

// One CSV row per orders-table row (per drawing). amount is in dollars (CAD).
// Free digital claims are included unchanged in shape: kind stays 'digital',
// amount is 0.00 and session_id starts with 'free_' — that prefix is what
// tells them apart from paid digital rows.
function buildOrdersCsv(orders: Array<{
    created_at: string;
    stripe_session_id: string;
    drawing_slug: string;
    amount_total: number | null;
    customer_name: string | null;
    customer_email: string | null;
    shipping_address: unknown;
    shipped_at?: string | null;
    tracking_number?: string | null;
    payment_method?: string | null;
    kind?: string | null;
    shipping_method?: string | null;
    shipping_cents?: number | null;
    delivered_at?: string | null;
}>): string {
    const header = ['date', 'session_id', 'slug', 'amount_cad', 'customer_name', 'customer_email', 'address', 'shipped_at', 'tracking_number', 'payment_method', 'kind', 'shipping_method', 'shipping_cad', 'delivered_at'];
    const rows = orders.map((o) => [
        o.created_at,
        o.stripe_session_id,
        o.drawing_slug,
        ((o.amount_total ?? 0) / 100).toFixed(2),
        o.customer_name ?? '',
        o.customer_email ?? '',
        formatAddress(o.shipping_address),
        o.shipped_at ?? '',
        o.tracking_number ?? '',
        o.payment_method ?? '',
        o.kind ?? 'original',
        o.shipping_method ?? '',
        // Per order, repeated on each of its rows — don't total this column.
        o.shipping_cents != null ? (o.shipping_cents / 100).toFixed(2) : '',
        o.delivered_at ?? '',
    ]);
    return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}

// RFC-4180 quoting: wrap in quotes when the value contains a comma, quote, or
// newline, doubling any embedded quotes.
function csvCell(value: string): string {
    return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// Stripe shipping addresses arrive as a loose JSON blob. Flatten the common
// fields into one line for display; tolerate missing/oddly-shaped data.
function formatAddress(raw: unknown): string {
    if (!raw || typeof raw !== 'object') return '';
    const a = raw as Record<string, unknown>;
    const parts = [a.line1, a.line2, a.city, a.state, a.postal_code, a.country]
        .filter((p): p is string => typeof p === 'string' && p.length > 0);
    return parts.join(', ');
}

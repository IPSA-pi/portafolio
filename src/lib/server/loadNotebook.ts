import { error } from '@sveltejs/kit';
import { getStripe } from '$lib/server/stripe';
import { getSupabase } from '$lib/server/supabase';
import { getSlugsFromSession } from '$lib/server/checkoutSlugs';
import { digitalIsFree, digitalListing } from '$lib/server/digital';
import { displayOrder } from '$lib/utils/shuffle';
import { chronologyKey } from '$lib/utils/chronology';
import type { ArtworkImage } from '$lib/utils/artwork';

export function variantUrl(storageUrl: string, variant: 'sm' | 'md' | 'lg'): string {
    return storageUrl.replace(/\.webp$/, `-${variant}.webp`);
}

// Exactly the columns buildImages + buildProducts read, plus display_order for
// the sort — never `*`. These queries run per request at the edge over every
// drawing in the table, so the unread columns (id, drawing_number,
// stripe_product_id, reserved_at, created_at, updated_at) are pure transfer
// cost. Keep this in sync when either builder starts reading a new column.
//
// `digital_object_path` is selected for the Listed and Free rules only
// (digitalListing / digitalIsFree, in buildProducts). It names an object in
// the private masters bucket: it is read here and never emitted — neither builder may copy it into its output.
const GALLERY_COLUMNS =
    'slug, notebook, storage_url, display_order, stripe_price_id, price_cents, sold, reserved, title, year, medium, width_cm, height_cm, digital_stripe_price_id, digital_price_cents, digital_object_path';

// Public gallery reads are effectively static between sales. `max-age=0` keeps
// the buyer's own browser revalidating — so a drawing they just bought never
// looks available on the way back — while shared caches may serve up to a
// minute old, and up to five more while revalidating. Availability is never
// trusted from this payload anyway: /cart re-checks it live through
// /api/drawings/status, and /api/checkout re-checks it atomically at
// reservation time.
export const GALLERY_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';

// Artwork metadata rides the images array rather than `products`: `products`
// only has entries for drawings with something to sell (see buildProducts),
// and Gallery never receives it at all. Every field is nullable — most rows
// carry none.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildImages(drawings: any[]): ArtworkImage[] {
    return drawings.map(d => ({
        slug:     d.slug,
        notebook: d.notebook,
        sm:       variantUrl(d.storage_url, 'sm'),
        md:       variantUrl(d.storage_url, 'md'),
        lg:       variantUrl(d.storage_url, 'lg'),
        title:    d.title,
        year:     d.year,
        medium:   d.medium,
        widthCm:  d.width_cm,
        heightCm: d.height_cm,
    }));
}

type GalleryProduct = {
    priceId:      string | null;
    price:        number | null;
    sold:         boolean;
    reserved:     boolean;
    // The digital file: the listed price in cents, `0` when the file is free,
    // `null` when there is no file on offer. Read `0` as "free", never as
    // falsy "none" — compare against null.
    digitalPrice: number | null;
};

// An entry exists when there is something to offer: the original is priced,
// its digital file is Listed, or its digital file is Free — the original and
// the file are independent, so either half can be null. A file stays on offer
// after the original is sold or while it is on hold, which is why
// `digitalPrice` ignores both flags.
//
// Only the file's price is emitted. `digital_object_path` is read by
// digitalListing / digitalIsFree for the two rules and goes no further; the
// digital Stripe price id stays server-side too (/api/checkout/digital looks it up by slug).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildProducts(drawings: any[]) {
    const products: Record<string, GalleryProduct> = {};
    for (const d of drawings) {
        const original = Boolean(d.stripe_price_id && d.price_cents);
        const digital = digitalListing(d);
        const free = digitalIsFree(d);
        if (!original && !digital && !free) continue;
        products[d.slug] = {
            priceId:      original ? d.stripe_price_id : null,
            price:        original ? d.price_cents : null,
            sold:         d.sold,
            reserved:     d.reserved && !d.sold,
            digitalPrice: digital ? digital.priceCents : free ? 0 : null,
        };
    }
    return products;
}

export async function loadNotebook(
    slug: string,
    seed: number,
    sessionId?: string | null
) {
    const { data: drawings, error: dbError } = await getSupabase()
        .from('drawings')
        .select(GALLERY_COLUMNS)
        .eq('notebook', slug)
        .order('display_order', { ascending: true });

    if (dbError) {
        console.error('Supabase query error:', dbError.message);
        throw error(500, 'Failed to load drawings');
    }

    if (!drawings || drawings.length === 0) {
        throw error(404, 'Notebook not found');
    }

    const images = displayOrder(buildImages(drawings), seed);
    const products = buildProducts(drawings);

    if (sessionId) {
        try {
            const session = await getStripe().checkout.sessions.retrieve(sessionId);
            if (session.payment_status === 'paid') {
                // A cart session may cover several drawings, not just this
                // notebook's — only the ones present in `products` apply here.
                for (const soldSlug of getSlugsFromSession(session)) {
                    if (products[soldSlug]) {
                        products[soldSlug] = { ...products[soldSlug], sold: true, reserved: false };
                    }
                }
            }
        } catch (e) {
            console.error('Error verifying session:', e);
        }
    }

    return { images, products, slug };
}

// Loads every drawing across all notebooks for the "All Drawings" view at
// /drawing/feed. Returns them in `display_order`-ascending order (unshuffled)
// so the page can stable-sort by the chronology key client-side — grouping by
// notebook while preserving each notebook's own page order. The random-feed
// shuffle was dropped here on purpose (Part H): this view is chronological +
// filterable; only the per-notebook galleries stay seeded-shuffled.
export async function loadAllDrawings() {
    const { data: drawings, error: dbError } = await getSupabase()
        .from('drawings')
        .select(GALLERY_COLUMNS)
        .order('display_order', { ascending: true });

    if (dbError) {
        console.error('Supabase query error:', dbError.message);
        throw error(500, 'Failed to load drawings');
    }

    if (!drawings || drawings.length === 0) {
        throw error(404, 'No drawings found');
    }

    return {
        images:   buildImages(drawings),
        products: buildProducts(drawings),
    };
}

export type NotebookCard = { slug: string; title: string; cover: string };

// Derives the /drawing notebook index straight from the DB: one card per
// distinct `notebook`, titled by its dir name, with the cover taken from that
// notebook's first drawing (lowest display_order) via its `-md` variant — no
// static cover file or notebooks.ts entry needed, so new notebooks appear
// automatically. Sorted by the chronology key, newest first, to match the
// All Drawings view. Degrades to an empty list on error rather than 500ing.
export async function loadNotebookCards(): Promise<NotebookCard[]> {
    const { data: drawings, error: dbError } = await getSupabase()
        .from('drawings')
        .select('slug, notebook, storage_url, display_order')
        .order('display_order', { ascending: true });

    if (dbError) {
        console.error('Supabase query error:', dbError.message);
        return [];
    }
    if (!drawings) return [];

    // The query is display_order-ascending, so the first row seen for each
    // notebook is that notebook's first drawing — the one we cover it with.
    const coverByNotebook = new Map<string, string>();
    for (const d of drawings) {
        if (!coverByNotebook.has(d.notebook)) {
            coverByNotebook.set(d.notebook, d.storage_url);
        }
    }

    const cards: NotebookCard[] = [...coverByNotebook.entries()].map(
        ([notebook, storageUrl]) => ({
            slug:  notebook,
            title: notebook,
            cover: variantUrl(storageUrl, 'md'),
        })
    );

    // Newest first; an unknown key (not yymmdd, not one of the six legacy)
    // sorts as oldest so a bad key never destabilises the comparison.
    const key = (n: string) => {
        const k = chronologyKey(n);
        return Number.isFinite(k) ? k : -1;
    };
    cards.sort((a, b) => key(b.slug) - key(a.slug));

    return cards;
}

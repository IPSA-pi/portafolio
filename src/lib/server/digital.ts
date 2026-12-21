import type { Drawing } from '$lib/server/supabase';

// Two rules live here, and only here: Listed (the paid file, digitalListing)
// and Free (the file delivered free by email, digitalIsFree). Both are derived
// from the row, never stored, and both read `digital_object_path` without ever
// returning it: it names an object in the private masters bucket and never
// leaves the server. `digital_price_cents IS NULL` means "not offered" under
// both; `0` means free, a positive price means listed (given a Stripe price).

type ListingRow = Pick<Drawing, 'digital_object_path' | 'digital_stripe_price_id' | 'digital_price_cents'>;
type FreeRow = Pick<Drawing, 'digital_object_path' | 'digital_price_cents'>;

/**
 * The Listed rule — the only place it lives. A drawing's paid digital file is
 * for sale iff a master exists, a Stripe price exists, and the price is
 * positive. Derived, never stored; independent of `sold` / `reserved`.
 *
 * Returns only what a checkout needs. `digital_object_path` is read for the
 * rule and deliberately not returned: it names an object in the private
 * masters bucket and never leaves the server.
 */
export function digitalListing(row: ListingRow): { priceId: string; priceCents: number } | null {
    if (!row.digital_object_path) return null;
    if (!row.digital_stripe_price_id) return null;
    if (row.digital_price_cents == null || row.digital_price_cents <= 0) return null;
    return { priceId: row.digital_stripe_price_id, priceCents: row.digital_price_cents };
}

/**
 * The Free rule — the only place it lives. A drawing's digital file is free
 * iff a master exists and its price is exactly 0. A null price is "not
 * offered", not free. Derived, never stored; independent of `sold` /
 * `reserved`. Returns a boolean only, never the path.
 */
export function digitalIsFree(row: FreeRow): boolean {
    return Boolean(row.digital_object_path) && row.digital_price_cents === 0;
}

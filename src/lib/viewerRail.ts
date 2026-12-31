// When the drawing viewer (Feed.svelte) puts its controls in a rail beside the
// artwork instead of a bar under it. Shared by tailwind.config.ts (the `rail`
// and `rail-phone` screens) and the viewer's own measuring code.

/** A phone held sideways: a bar would take most of the little height there is. */
export const RAIL_PHONE_QUERY = '(orientation: landscape) and (max-height: 500px)';

/** Large screens (Tailwind's `lg`), or a phone held sideways. */
export const RAIL_QUERY = `(min-width: 1024px), ${RAIL_PHONE_QUERY}`;

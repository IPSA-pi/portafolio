// The terms attached to every digital copy of a drawing — the one free with a
// physical purchase, the free one sent by email, and the one sold on its own.
//
// One constant, shared by the confirmation and delivery emails, the download
// page and the /terms page. They must say the
// same thing, so the legal page can never drift from what a buyer was actually
// shown at purchase.
//
// Plain text, no markup — the email escapes it into HTML and /terms renders it
// as a paragraph.

export const DIGITAL_LICENSE =
    'Personal use. Print it for your own home or private workspace, or as a gift, and ' +
    'share the image on personal social media with credit. To display a print in a café, ' +
    'waiting room or other space open to customers, please ask first. Please don’t sell ' +
    'prints, resell or pass on the file, use it commercially, or put it on merchandise. ' +
    'Copyright stays with the artist.';

// What the buyer actually receives, stated once so the email and /terms agree.
// Deliberately states no pixel size: files span scan generations (260619 is
// ~1637 × 2523 at 600 DPI; the later notebooks ~3200 × 5950 at 1200 DPI), so
// the wording must stay true for the smallest of them.
// Deliberately makes no claim of exclusive resolution: the gallery's -lg variant
// is a re-encode at native resolution, so these are not pixels unavailable
// elsewhere. What the file adds is losslessness, a print-ready density tag, a
// named colour profile, and the licence above.
export const DIGITAL_FILE_DESCRIPTION =
    'a lossless PNG at the full resolution of the scan (at least 600 DPI, tagged with its print ' +
    'density), which prints cleanly at postcard size and enlarges to at least roughly A5 at ' +
    '300 DPI';

// Who the buyer's receipt says sold a paid digital file. Under Stripe Managed
// Payments, Stripe/Link is the merchant of record, so say it identically on
// /terms, the download page and the delivery email.
export const DIGITAL_SELLER_NOTE =
    'Digital files are sold through Link, LLC, a Stripe company, as merchant of record.';

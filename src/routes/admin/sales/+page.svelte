<script lang="ts">
    import { invalidateAll } from '$app/navigation';
    import Seo from '$lib/components/Seo.svelte';
    import { formatPrice } from '$lib/utils/formatPrice';
    import type { PageData } from './$types';

    let { data }: { data: PageData } = $props();

    // Per-card mark-shipped state, keyed by Stripe session id.
    let tracking = $state<Record<string, string>>({});
    let shipping = $state<Record<string, boolean>>({});
    let shipError = $state<Record<string, string>>({});

    async function markShipped(sessionId: string) {
        shipping[sessionId] = true;
        shipError[sessionId] = '';
        try {
            const res = await fetch('/admin/sales/ship', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, trackingNumber: tracking[sessionId] ?? '' }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const out = await res.json();
            if (!out.emailSent && !out.alreadyShipped) {
                shipError[sessionId] = 'Marked shipped, but the buyer email failed — send it manually.';
            }
            await invalidateAll();
        } catch {
            shipError[sessionId] = 'Failed to mark shipped — try again.';
        } finally {
            shipping[sessionId] = false;
        }
    }

    // Hover (or keyboard-focus) thumbnail. One for the page, `fixed` and placed
    // from the slug's own rect, so no card can clip it. Sizes match the
    // h-64 w-40 box in the markup.
    const TIP_W = 160;
    const TIP_H = 256;
    const TIP_GAP = 8;
    let tip = $state<{ slug: string; left: number; top: number } | null>(null);

    function showTip(slug: string, el: HTMLElement) {
        const r = el.getBoundingClientRect();
        const above = r.top - TIP_H - TIP_GAP;
        tip = {
            slug,
            left: Math.max(TIP_GAP, Math.min(r.left, document.documentElement.clientWidth - TIP_W - TIP_GAP)),
            top: above >= TIP_GAP ? above : r.bottom + TIP_GAP,
        };
    }

    // Storage takes over half a second to answer, so fetch a slug's image when
    // its name scrolls into view, not on hover. Holding the Image keeps it in
    // memory: the thumbnail and the fullscreen view both reuse it.
    const preloaded = new Map<string, HTMLImageElement>();

    function preload(node: HTMLElement, src: string) {
        const observer = new IntersectionObserver((entries) => {
            if (!entries.some((e) => e.isIntersecting)) return;
            observer.disconnect();
            if (preloaded.has(src)) return;
            const img = new Image();
            img.src = src;
            preloaded.set(src, img);
        });
        observer.observe(node);
        return { destroy: () => observer.disconnect() };
    }

    // Fullscreen view, one native modal dialog shared by every slug.
    let viewer = $state<HTMLDialogElement>();
    let viewing = $state<string | null>(null);

    function openViewer(slug: string) {
        tip = null;
        viewing = slug;
        viewer?.showModal();
    }

    const kpis = $derived(data.kpis);
    const totals = $derived(data.totals);

    function formatDate(iso: string): string {
        return new Date(iso).toLocaleDateString('en-CA', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        });
    }

    // Download the server-built CSV of the full order history.
    function downloadCsv() {
        const blob = new Blob([data.csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `orders-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    }
</script>

<Seo title="Sales" description="Owner sales & inventory dashboard." path="/admin/sales" />
<svelte:head>
    <meta name="robots" content="noindex, nofollow" />
</svelte:head>

{#snippet tile(label: string, value: string, sub?: string)}
    <div class="border border-line/12 bg-surface-raised p-4">
        <div class="font-mono text-label uppercase text-content-dim">{label}</div>
        <div class="mt-2 font-mono text-2xl tabular-nums text-content">{value}</div>
        {#if sub}<div class="mt-1 text-meta text-content-dim">{sub}</div>{/if}
    </div>
{/snippet}

<svelte:window onscroll={() => (tip = null)} />

<!-- A drawing's slug: hover shows a thumbnail, click or tap opens it fullscreen.
     Touch skips the thumbnail. Closing the viewer returns focus here while
     `viewing` is still set, and that must not bring the thumbnail back. -->
{#snippet drawingName(slug: string, look: string)}
    {#if data.previews[slug]}
        <button
            type="button"
            use:preload={data.previews[slug]}
            onclick={() => openViewer(slug)}
            onpointerenter={(e) => { if (e.pointerType === 'mouse') showTip(slug, e.currentTarget); }}
            onpointerleave={() => (tip = null)}
            onfocus={(e) => { if (!viewing && e.currentTarget.matches(':focus-visible')) showTip(slug, e.currentTarget); }}
            onblur={() => (tip = null)}
            aria-label="View {slug} fullscreen"
            aria-haspopup="dialog"
            class="{look} cursor-pointer underline decoration-line/30 underline-offset-2 transition-colors hover:border-signal hover:text-signal [@media(pointer:coarse)]:py-2"
        >{slug}</button>
    {:else}
        <span class={look}>{slug}</span>
    {/if}
{/snippet}

<!-- No page background of its own: the layout's <main> already paints
     bg-surface here. Left-aligned inside .shell so it lines up with the nav. -->
<div class="shell pb-20">
    <div class="max-w-4xl pt-10">
        <header class="mb-6 flex items-end justify-between gap-3">
            <div>
                <a href="/admin" class="font-mono text-label uppercase text-content-dim transition-colors hover:text-signal">← Admin</a>
                <h1 class="mt-3 text-display text-content">Sales</h1>
                <p class="mt-2 text-meta text-content-dim">Revenue, orders &amp; inventory.</p>
            </div>
            <button
                onclick={downloadCsv}
                disabled={!data.csv}
                class="shrink-0 border border-line/15 bg-surface-raised px-3 py-2 font-mono text-label uppercase text-content transition-colors hover:border-signal disabled:opacity-40 disabled:hover:border-line/15"
            >
                Export CSV
            </button>
        </header>

        {#if !data.ok}
            <p class="mb-6 border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
                Couldn't load some data — showing what's available. Check the server logs.
            </p>
        {/if}

        <!-- Revenue KPIs -->
        <section class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
            {@render tile('Revenue', formatPrice(kpis.totalRevenue), 'all time')}
            {@render tile('Last 30 days', formatPrice(kpis.revenue30))}
            {@render tile('Orders', String(kpis.orderCount), `${kpis.unitsSold} drawing${kpis.unitsSold === 1 ? '' : 's'} sold`)}
            {@render tile('Avg order', formatPrice(kpis.avgOrderValue))}
        </section>

        <!-- Inventory KPIs -->
        <section class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-8">
            {@render tile('For sale', String(kpis.forSale), 'buyable now')}
            {@render tile('Reserved', String(kpis.reserved), 'active holds')}
            {@render tile('Unlisted', String(kpis.unlisted), 'no price set')}
            {@render tile('Sold', String(totals.sold), `of ${totals.total} total`)}
        </section>

        <!-- Inventory by notebook -->
        <section class="mb-8">
            <h2 class="mb-3 font-mono text-label uppercase text-content-dim">Inventory by notebook</h2>
            <div class="overflow-x-auto border border-line/12 bg-surface-raised">
                <table class="w-full text-meta">
                    <thead>
                        <tr class="border-b border-line/12 text-left font-mono text-label uppercase text-content-dim">
                            <th class="px-3 py-2 font-medium">Notebook</th>
                            <th class="px-3 py-2 font-medium text-right">Total</th>
                            <th class="px-3 py-2 font-medium text-right">Sold</th>
                            <th class="px-3 py-2 font-medium text-right">For sale</th>
                            <th class="px-3 py-2 font-medium text-right">Reserved</th>
                            <th class="px-3 py-2 font-medium text-right">Unlisted</th>
                        </tr>
                    </thead>
                    <tbody>
                        {#each data.inventory as n (n.notebook)}
                            <tr class="border-b border-line/5 last:border-0 text-content">
                                <td class="px-3 py-2 font-medium text-content">{n.notebook}</td>
                                <td class="px-3 py-2 text-right tabular-nums">{n.total}</td>
                                <td class="px-3 py-2 text-right tabular-nums">{n.sold}</td>
                                <td class="px-3 py-2 text-right tabular-nums">{n.forSale}</td>
                                <td class="px-3 py-2 text-right tabular-nums">{n.reserved || '—'}</td>
                                <td
                                    class="px-3 py-2 text-right tabular-nums {n.unlisted > 0
                                        ? 'text-amber-600 dark:text-amber-400 font-medium'
                                        : ''}"
                                >
                                    {n.unlisted || '—'}
                                </td>
                            </tr>
                        {:else}
                            <tr><td colspan="6" class="px-3 py-6 text-center text-content-dim">No drawings yet.</td></tr>
                        {/each}
                    </tbody>
                </table>
            </div>
            {#if kpis.unlisted > 0}
                <p class="mt-2 text-meta text-content-dim">
                    {kpis.unlisted} unlisted drawing{kpis.unlisted === 1 ? '' : 's'} have no price — set one with
                    <code class="font-mono text-content">scripts/set-price.js</code> to list them.
                </p>
            {/if}
        </section>

        <!-- Recent orders -->
        <section>
            <h2 class="mb-3 font-mono text-label uppercase text-content-dim">Recent orders</h2>
            <ul class="space-y-2">
                {#each data.recentOrders as o (o.sessionId)}
                    <li class="border border-line/12 bg-surface-raised p-4">
                        <div class="flex items-start justify-between gap-3">
                            <div class="min-w-0">
                                {#if o.manual}
                                    <span class="inline-flex items-center border border-line/15 px-2 py-0.5 font-mono text-label uppercase text-content">
                                        In person · {o.paymentMethod === 'etransfer' ? 'e-transfer' : 'cash'}
                                    </span>
                                {:else}
                                    {#if o.digital || o.free}
                                        <span class="mb-1 inline-flex items-center border border-line/15 px-2 py-0.5 font-mono text-label uppercase text-content">
                                            {o.free ? 'Free file' : 'Digital'}
                                        </span>
                                    {/if}
                                    {#if o.emailNotSent}
                                        <span class="mb-1 inline-flex items-center border border-signal px-2 py-0.5 font-mono text-label uppercase text-signal">
                                            Email not sent
                                        </span>
                                    {/if}
                                    {#if o.customerName || !o.free}
                                        <div class="truncate font-medium text-content">
                                            {o.customerName || 'Unknown buyer'}
                                        </div>
                                    {/if}
                                    {#if o.customerEmail}
                                        <div class="truncate text-meta text-content-dim">{o.customerEmail}</div>
                                    {/if}
                                {/if}
                            </div>
                            <div class="shrink-0 text-right">
                                <div class="font-mono tabular-nums text-content">{formatPrice(o.amount)}</div>
                                <div class="mt-1 text-meta text-content-dim">{formatDate(o.createdAt)}</div>
                            </div>
                        </div>
                        <div class="mt-2 flex flex-wrap gap-1">
                            {#each o.slugs as slug (slug)}
                                {@render drawingName(slug, 'border border-line/12 px-1.5 py-0.5 font-mono text-xs text-content-dim')}
                            {/each}
                        </div>
                        {#if o.address && !o.digital && !o.free}
                            <div class="mt-2 text-meta text-content-dim">{o.address}</div>
                        {/if}
                        <!-- What the buyer paid to have it sent. Registered
                             carries the signal colour: it's the one that
                             changes what happens at the post office. Absent
                             on orders from before the method was recorded. -->
                        {#if o.shippingLabel && !o.digital && !o.manual}
                            <div class="mt-2 font-mono text-label uppercase {o.shippingTracked ? 'text-signal' : 'text-content-dim'}">
                                {o.shippingLabel}{o.shippingCents ? ` · ${formatPrice(o.shippingCents)}` : ''}
                            </div>
                        {/if}
                        {#if o.digital || o.free}
                            <!-- Delivered by email at fulfillment; nothing to ship. -->
                        {:else if o.shippedAt}
                            <div class="mt-2 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                                {#if o.manual}
                                    Sold in person {formatDate(o.shippedAt)}
                                {:else}
                                    Shipped {formatDate(o.shippedAt)}{o.trackingNumber ? ` · ${o.trackingNumber}` : ''}
                                {/if}
                            </div>
                        {:else}
                            <div class="mt-3 flex flex-wrap items-center gap-2">
                                <input
                                    bind:value={tracking[o.sessionId]}
                                    placeholder="Tracking number or link"
                                    class="min-w-0 flex-1 border border-line/15 bg-surface px-2.5 py-1.5 text-meta text-content placeholder:text-content-dim focus:border-signal focus:outline-none"
                                />
                                <button
                                    onclick={() => markShipped(o.sessionId)}
                                    disabled={shipping[o.sessionId]}
                                    class="shrink-0 border border-line/15 bg-surface-raised px-2.5 py-1.5 font-mono text-label uppercase text-content transition-colors hover:border-signal disabled:opacity-40"
                                >
                                    {shipping[o.sessionId] ? 'Shipping…' : 'Mark shipped'}
                                </button>
                            </div>
                            <p class="mt-1 text-[11px] text-content-dim">Emails the buyer their tracking info.</p>
                            {#if shipError[o.sessionId]}
                                <p class="mt-1 text-meta text-alert">{shipError[o.sessionId]}</p>
                            {/if}
                        {/if}
                    </li>
                {:else}
                    <li class="border border-line/12 bg-surface-raised p-6 text-center font-body text-body text-content-dim">
                        No orders yet.
                    </li>
                {/each}
            </ul>
        </section>

        <!-- Free downloads: claims of a free digital file. Not sales, so they
             stay out of the order count and the cards above. -->
        {#if data.freeClaims.length > 0}
            <section class="mt-8">
                <h2 class="mb-3 font-mono text-label uppercase text-content-dim">Free downloads</h2>
                <ul class="border border-line/12 bg-surface-raised text-meta">
                    {#each data.freeClaims as c (c.id)}
                        <li class="flex items-baseline gap-3 border-b border-line/5 px-3 py-2 last:border-0">
                            <span class="shrink-0 text-content-dim">{formatDate(c.createdAt)}</span>
                            <span class="min-w-0 flex-1 truncate text-content">{c.email ?? '—'}</span>
                            {@render drawingName(c.slug, 'shrink-0 font-mono text-xs text-content-dim')}
                        </li>
                    {/each}
                </ul>
            </section>
        {/if}
    </div>
</div>

{#if tip}
    <div
        aria-hidden="true"
        class="pointer-events-none fixed z-50 h-64 w-40 border border-line/15 bg-surface-raised p-1 shadow-lg"
        style="left: {tip.left}px; top: {tip.top}px"
    >
        {#key tip.slug}
            <img src={data.previews[tip.slug]} alt="" class="h-full w-full object-contain" />
        {/key}
    </div>
{/if}

<!-- Native modal: focus trap, Esc and the Android back gesture close it. The
     button covers the screen, so a click anywhere closes it too. -->
<dialog
    bind:this={viewer}
    onclose={() => (viewing = null)}
    aria-label={viewing ?? 'Drawing'}
    class="m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden border-0 bg-black p-0 text-white"
>
    {#if viewing && data.previews[viewing]}
        <button
            type="button"
            onclick={() => viewer?.close()}
            aria-label="Close"
            class="flex h-full w-full cursor-zoom-out flex-col items-center gap-3 p-4"
        >
            <span class="flex w-full shrink-0 items-center justify-between font-mono text-label uppercase text-white/70">
                {viewing}
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="h-6 w-6" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
            </span>
            <img
                src={data.previews[viewing]}
                alt={viewing}
                class="min-h-0 w-full flex-1 object-contain"
            />
        </button>
    {/if}
</dialog>

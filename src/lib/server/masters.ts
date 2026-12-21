// Signed links to the private PNG masters in R2 (Part S).
//
// A link is `<origin>/api/master/<token>`, where
//   token = base64url(JSON { s: slug, e: expiryEpochSeconds, d: 0|1 })
//           + '.' + base64url(HMAC-SHA256(payloadPart, DOWNLOAD_SIGNING_SECRET))
// The token carries the slug, never the object path: /api/master/[token] looks
// `digital_object_path` up by slug at request time, so the path never leaves
// the server and clearing it revokes every outstanding link.
//
// The secret is read from $env/dynamic/private inside each call — Cloudflare's
// env is per-request, so a module-top-level read would be undefined on Workers.
import { env } from '$env/dynamic/private';

/** Longest TTL a link may be signed for (the physical-purchase email uses 1 year). */
export const MAX_MASTER_TTL_SECONDS = 400 * 24 * 60 * 60;

export type MasterToken = { slug: string; expiresAt: number; download: boolean };

type Payload = { s: string; e: number; d: 0 | 1 };

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
	try {
		const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		[usage]
	);
}

/**
 * Mint an absolute download URL for a drawing's master. Throws if the secret
 * is missing or the arguments are invalid — callers decide whether that is
 * fatal (it isn't for the bonus link in the physical-purchase email).
 */
export async function signMasterUrl(
	origin: string,
	slug: string,
	ttlSeconds: number,
	{ download = false }: { download?: boolean } = {}
): Promise<string> {
	const secret = env.DOWNLOAD_SIGNING_SECRET;
	if (!secret) throw new Error('DOWNLOAD_SIGNING_SECRET is not set');
	if (!slug) throw new Error('signMasterUrl: empty slug');
	if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_MASTER_TTL_SECONDS) {
		throw new Error(`signMasterUrl: ttlSeconds must be in (0, ${MAX_MASTER_TTL_SECONDS}]`);
	}

	const payload: Payload = {
		s: slug,
		e: Math.floor(Date.now() / 1000) + Math.floor(ttlSeconds),
		d: download ? 1 : 0
	};
	const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
	const key = await hmacKey(secret, 'sign');
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
	return `${origin.replace(/\/+$/, '')}/api/master/${body}.${toBase64Url(sig)}`;
}

/**
 * Check a token's signature and expiry. Returns null for every failure —
 * malformed, tampered, expired, or no secret configured — so the route can
 * answer one indistinguishable 404. Signature comparison is Web Crypto's
 * constant-time `verify`.
 */
export async function verifyMasterToken(token: string): Promise<MasterToken | null> {
	const secret = env.DOWNLOAD_SIGNING_SECRET;
	if (!secret) {
		console.error('verifyMasterToken: DOWNLOAD_SIGNING_SECRET is not set');
		return null;
	}

	const parts = token.split('.');
	if (parts.length !== 2) return null;
	const [body, sigPart] = parts;
	const sig = fromBase64Url(sigPart);
	if (!body || !sig || sig.length !== 32) return null;

	const key = await hmacKey(secret, 'verify');
	const ok = await crypto.subtle.verify('HMAC', key, sig, encoder.encode(body));
	if (!ok) return null;

	const raw = fromBase64Url(body);
	if (!raw) return null;
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		return null;
	}
	if (typeof payload !== 'object' || payload === null) return null;
	const { s, e, d } = payload as Partial<Payload>;
	if (typeof s !== 'string' || !s) return null;
	if (typeof e !== 'number' || !Number.isFinite(e)) return null;
	if (d !== 0 && d !== 1) return null;
	if (e <= Math.floor(Date.now() / 1000)) return null;

	return { slug: s, expiresAt: e, download: d === 1 };
}

import { getSupabase } from '$lib/server/supabase';
import { verifyMasterToken, type MasterToken } from '$lib/server/masters';
import type { RequestHandler } from './$types';

// Serves a private PNG master from R2 (the MASTERS binding) for a signed token
// minted by signMasterUrl. The token names a slug; the object path is looked up
// here, used only as the R2 key, and never leaves this handler.
//
// Every failure — bad/expired/tampered token, unknown slug, no master, missing
// object, missing binding or secret — is the SAME 404 with the same body, so a
// caller can't tell which. Details go to the server log only. No CORS.

const NOT_FOUND_BODY = 'Not found';

function notFound(): Response {
	return new Response(NOT_FOUND_BODY, {
		status: 404,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'private, no-store',
			'x-robots-tag': 'noindex'
		}
	});
}

type Resolved = { token: MasterToken; path: string; bucket: NonNullable<App.Platform['env']['MASTERS']> };

async function resolve(rawToken: string, platform: App.Platform | undefined): Promise<Resolved | null> {
	const token = await verifyMasterToken(rawToken);
	if (!token) return null;

	const bucket = platform?.env?.MASTERS;
	if (!bucket) {
		console.error('api/master: MASTERS R2 binding is missing');
		return null;
	}

	const { data, error } = await getSupabase()
		.from('drawings')
		.select('digital_object_path')
		.eq('slug', token.slug)
		.maybeSingle();
	if (error) {
		console.error('api/master: drawings lookup failed', error.message);
		return null;
	}
	const path = data?.digital_object_path;
	if (!path) {
		console.warn('api/master: valid token but no master for this drawing');
		return null;
	}
	return { token, path, bucket };
}

function fileHeaders(token: MasterToken, size: number): Headers {
	const headers = new Headers({
		'content-type': 'image/png',
		'content-length': String(size),
		'cache-control': 'private, no-store',
		'x-robots-tag': 'noindex'
	});
	if (token.download) {
		// Slugs are [a-z0-9_-]; strip anything else so the header can't be broken.
		const name = token.slug.replace(/[^A-Za-z0-9_-]/g, '_');
		headers.set('content-disposition', `attachment; filename="${name}.png"`);
	}
	return headers;
}

export const GET: RequestHandler = async ({ params, platform }) => {
	try {
		const resolved = await resolve(params.token, platform);
		if (!resolved) return notFound();
		const object = await resolved.bucket.get(resolved.path);
		if (!object) {
			console.error('api/master: object missing from R2 for a drawing with a master path');
			return notFound();
		}
		// Streamed straight through, never buffered. The cast only bridges
		// workers-types' ReadableStream and the DOM lib's; at runtime it's the same.
		return new Response(object.body as unknown as ReadableStream, { status: 200, headers: fileHeaders(resolved.token, object.size) });
	} catch (err) {
		console.error('api/master: GET failed', err instanceof Error ? err.message : err);
		return notFound();
	}
};

export const HEAD: RequestHandler = async ({ params, platform }) => {
	try {
		const resolved = await resolve(params.token, platform);
		if (!resolved) return notFound();
		const object = await resolved.bucket.head(resolved.path);
		if (!object) {
			console.error('api/master: object missing from R2 for a drawing with a master path');
			return notFound();
		}
		return new Response(null, { status: 200, headers: fileHeaders(resolved.token, object.size) });
	} catch (err) {
		console.error('api/master: HEAD failed', err instanceof Error ? err.message : err);
		return notFound();
	}
};

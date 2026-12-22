import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import adapter from '@sveltejs/adapter-cloudflare';


// `npm run build` (also what CI and Cloudflare run); env survives the prerender fork, argv does not.
const isBuild = process.env.npm_lifecycle_event === 'build' || process.argv.includes('build');

/** @type {import('@sveltejs/kit').Config} */
const config = {
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: vitePreprocess(),

	kit: {
		// adapter-auto only supports some environments, see https://svelte.dev/docs/kit/adapter-auto for a list.
		// If your environment is not supported, or you settled on a specific environment, switch out the adapter.
		// See https://svelte.dev/docs/kit/adapters for more information about adapters.
		// `vite dev` only: platform.env comes from wrangler.jsonc's `env.dev`
		// (MASTERS → the real drawings-masters-dev R2 bucket, a remote binding).
		// Not during `vite build`: prerendering also starts the platform proxy, and
		// a remote binding needs a Cloudflare login that CI deliberately lacks.
		// `wrangler deploy` uses the top-level (prod) config either way.
		adapter: adapter(isBuild ? {} : { platformProxy: { environment: 'dev' } })
	}
};

export default config;

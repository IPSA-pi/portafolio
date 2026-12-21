import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import adapter from '@sveltejs/adapter-cloudflare';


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
		// The build and `wrangler deploy` still use the top-level (prod) config.
		adapter: adapter({ platformProxy: { environment: 'dev' } })
	}
};

export default config;

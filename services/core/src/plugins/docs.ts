import { ScalarRender } from '@elysiajs/openapi/scalar';
import { Elysia } from 'elysia';

/**
 * The Scalar bundle the docs page loads: one exact release of dist/browser/standalone.js, the
 * package's own browser build as published to npm (not a CDN-generated .min.js), with the sha384 of
 * that file so the browser refuses any other bytes. CSP_DOCS allows this URL and no other path on the
 * CDN. The gateway's static/docs.html pins the same file, so bump both, with a new hash, together.
 */
export const SCALAR_BUNDLE = {
  url: 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.85.0/dist/browser/standalone.js',
  integrity: 'sha384-AFQZ3EtrUL5WZ6bmH4IJDGTnipFpTk1ot4TwMFuHfnV6KGSF31Q2aXGNuyhu0nNZ',
} as const;

export interface DocsPluginOptions {
  /** Route that serves the docs page. */
  path: string;
  /** Root-relative URL of the OpenAPI document Scalar loads. */
  specUrl: string;
  /** Title and description for the page head. */
  info: Parameters<typeof ScalarRender>[0];
}

/**
 * Serves the same Scalar page @elysiajs/openapi renders, plus an integrity attribute on the
 * bundle's script tag, which the plugin has no option for. Pair it with openapi({ provider: null })
 * so the plugin keeps serving the spec but not its own page.
 */
export function createDocsPlugin({ path, specUrl, info }: DocsPluginOptions) {
  const page = ScalarRender(info, {
    url: specUrl,
    theme: 'deepSpace',
    cdn: SCALAR_BUNDLE.url,
    _integration: 'elysiajs',
  });
  const scriptTag = `<script src="${SCALAR_BUNDLE.url}" crossorigin></script>`;
  // Fail at startup (and in the tests) rather than serve the bundle without its integrity hash.
  if (!page.includes(scriptTag)) {
    throw new Error('Scalar page template changed: cannot add the integrity hash to the bundle script tag');
  }
  const html = page.replace(
    scriptTag,
    `<script src="${SCALAR_BUNDLE.url}" integrity="${SCALAR_BUNDLE.integrity}" crossorigin="anonymous"></script>`
  );

  return new Elysia({ name: 'core.docs' }).get(
    path,
    () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    { detail: { hide: true } }
  );
}

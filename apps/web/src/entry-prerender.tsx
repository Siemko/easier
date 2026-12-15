/**
 * Server entry used only at build time (see the prerender plugin in vite.config.ts): renders the landing page to
 * static HTML so crawlers and link-preview bots that don't run JavaScript still see the real content.
 */
import { renderToString } from "solid-js/web";
import { faqStructuredData } from "./faq.ts";
import { LandingPage } from "./LandingPage.tsx";

export function renderLanding(): { readonly html: string; readonly structuredData: readonly unknown[] } {
  const html = renderToString(() => (
    <LandingPage
      loginEmail=""
      onEmailInput={() => {}}
      onRequestMagicLink={async () => {}}
      statusMsg=""
      errorMsg=""
      magicLinkPreview=""
      googleSignInUrl=""
    />
  ));
  return { html, structuredData: [faqStructuredData()] };
}

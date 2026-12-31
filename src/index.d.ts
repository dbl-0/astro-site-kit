import type { AstroIntegration } from 'astro';

export interface SiteKitOptions {
  /** Inline the Turnstile sitekey from wrangler.jsonc and check the hostname
      allowlist. Pass false on a site with no form. Default true. */
  turnstile?: boolean;
  /** Extra or replacement response headers for static pages. */
  headers?: Record<string, string>;
}

export default function siteKit(options?: SiteKitOptions): AstroIntegration;

export const DEFAULT_HEADERS: Record<string, string>;
export function checkTurnstile(wrangler: any): string;
export function mergeHeaders(existing: string, headers: Record<string, string>): string;
export function parseJsonc(text: string): any;

// Cloudflare Access JWT verification.

/** Per-hostname Access logout: CF_Authorization is scoped to the host that set it. */
export const CF_ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout';

const JWKS_TTL = 3_600_000;
const JWKS_MIN_REFRESH = 60_000;

interface JsonWebKeyWithKid extends JsonWebKey {
  kid?: string;
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}
interface JwtPayload {
  exp?: unknown;
  nbf?: unknown;
  iss?: string;
  aud?: string | string[];
  email?: string;
  sub?: string;
  // Service-token JWTs carry the token's Client ID as `common_name` and
  // `type === 'app'`, with no `email` claim.
  common_name?: string;
  type?: string;
}

function decodeJwtParts(token: string): { header: JwtHeader; payload: JwtPayload; parts: string[] } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]))) as JwtHeader;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]))) as JwtPayload;
    // `null` is valid JSON, and reading a claim off it would throw.
    if (!header || !payload) return null;
    return { header, payload, parts };
  } catch {
    return null;
  }
}

export type VerifiedAccess =
  | { kind: 'user'; email: string }
  | { kind: 'service'; principal: string };

export type VerifyAccess = (token: string, expectedAud: string | string[]) => Promise<VerifiedAccess | null>;

/**
 * A verifier for one Zero Trust team (`<team>.cloudflareaccess.com`). Create it
 * once at module scope: it holds the signing-key cache. Every app in a team
 * shares those keys, so the AUD check is what keeps a token minted for another
 * app out. Resolves null for a bad token; throws when the keys can't be fetched.
 */
export function createAccessVerifier(team: string): VerifyAccess {
  const issuer = `https://${team}.cloudflareaccess.com`;
  // Keyed by `kid`, so verification is exactly one crypto.subtle.verify call.
  let jwksCache: { keys: Map<string, CryptoKey>; fetched: number } | null = null;

  async function fetchJwks(): Promise<Map<string, CryptoKey>> {
    const resp = await fetch(`${issuer}/cdn-cgi/access/certs`);
    if (!resp.ok) throw new Error(`Failed to fetch JWKS: ${resp.status}`);
    const { keys } = (await resp.json()) as { keys: JsonWebKeyWithKid[] };
    const map = new Map<string, CryptoKey>();
    await Promise.all(
      keys
        .filter((k) => k.kty === 'RSA' && k.use === 'sig' && typeof k.kid === 'string')
        .map(async (k) => {
          const cryptoKey = await crypto.subtle.importKey(
            'jwk',
            k,
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify'],
          );
          map.set(k.kid as string, cryptoKey);
        }),
    );
    jwksCache = { keys: map, fetched: Date.now() };
    return map;
  }

  async function getKeyByKid(kid: string): Promise<CryptoKey | null> {
    if (jwksCache && Date.now() - jwksCache.fetched < JWKS_TTL) {
      const hit = jwksCache.keys.get(kid);
      if (hit) return hit;
      // The AUD is public, so a forged token with a random kid reaches this
      // branch unauthenticated: refresh at most once a minute, which still
      // picks up a real Access rotation.
      if (Date.now() - jwksCache.fetched < JWKS_MIN_REFRESH) return null;
      // kid miss inside TTL — force one refresh in case Access rotated.
      const refreshed = await fetchJwks();
      return refreshed.get(kid) ?? null;
    }
    const fresh = await fetchJwks();
    return fresh.get(kid) ?? null;
  }

  return async (token, expectedAud) => {
    const decoded = decodeJwtParts(token);
    if (!decoded) return null;
    const { header, payload, parts } = decoded;

    if (header.alg !== 'RS256') return null;
    if (typeof header.kid !== 'string' || header.kid.length === 0) return null;

    // exp is required and must be a number; nbf is optional but if present
    // must also be a number.
    const now = Date.now() / 1000;
    if (typeof payload.exp !== 'number') return null;
    if (payload.exp < now) return null;
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number') return null;
      if (payload.nbf > now + 60) return null;
    }

    if (payload.iss !== issuer) return null;

    const aud = payload.aud;
    const tokenAuds = Array.isArray(aud) ? aud : typeof aud === 'string' ? [aud] : [];
    const expected = Array.isArray(expectedAud) ? expectedAud : [expectedAud];
    if (!tokenAuds.some((a) => expected.includes(a))) return null;

    // Pin verification to the kid the token claims. One verify call total.
    const key = await getKeyByKid(header.kid);
    if (!key) return null;

    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    let valid: boolean;
    try {
      const signature = base64UrlDecode(parts[2]);
      valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature as BufferSource, data);
    } catch {
      return null;
    }
    if (!valid) return null;

    // Service tokens identify themselves with `common_name` and carry no
    // `email`. Pinning the principal is the caller's job.
    if (typeof payload.common_name === 'string' && payload.common_name.length > 0) {
      return { kind: 'service', principal: payload.common_name };
    }

    if (!payload.email) return null;
    return { kind: 'user', email: payload.email };
  };
}

export function jwtFromRequest(request: Request): string | null {
  return (
    request.headers.get('Cf-Access-Jwt-Assertion') ||
    parseCookie(request.headers.get('Cookie'), 'CF_Authorization')
  );
}

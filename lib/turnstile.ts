// Cloudflare Turnstile: checks that a login comes from a person, not a bot.
// Switched on only when both keys are set. The app also runs on office PCs that have no keys.
import { Problem } from './check.ts';

export interface Turnstile {
  siteKey: string;
  secret: string;
}

export function turnstileKeys(env: NodeJS.ProcessEnv): Turnstile | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() || '',
    secret = env.TURNSTILE_SECRET_KEY?.trim() || '';
  if (!siteKey && !secret) return null;
  // With only one key the check would silently be off, or nobody could log in.
  if (!siteKey || !secret) throw new Error('Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither.');
  return { siteKey, secret };
}

/** Throws unless Cloudflare confirms the token. Each token works once. */
export async function proveHuman({ secret }: Turnstile, token: unknown) {
  const again = () => new Problem(403, 'The security check did not finish. Wait for it, then log in again. If it does not appear, reload the page.');
  if (typeof token !== 'string' || !token || token.length > 2048) throw again();
  let answer: { success?: boolean; 'error-codes'?: string[] };
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(8000),
    });
    answer = (await r.json()) as typeof answer;
  } catch (e) {
    console.error('Could not reach Cloudflare Turnstile:', (e as Error).message);
    throw new Problem(503, 'The security check is not answering. Try again in a minute.');
  }
  if (answer.success === true) return;
  const codes = answer['error-codes'] || [];
  if (codes.some(c => c.endsWith('-input-secret'))) {
    console.error('Cloudflare did not accept TURNSTILE_SECRET_KEY. Nobody can log in until it is corrected.');
    throw new Problem(503, 'The security check is not set up correctly. Contact the office.');
  }
  throw again();
}

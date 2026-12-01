/**
 * Custom hostname validation schedule as documented by Cloudflare: 75 attempts,
 * 60s * 1.05^n for the first ten, 60s * 1.15^n after that, capped at four hours.
 */
export const MAX_ATTEMPTS = 75;
const CAP_SECONDS = 4 * 60 * 60;

export function validationDelaySeconds(attempt: number): number {
  const growth = attempt < 10 ? 1.05 : 1.15;
  return Math.min(Math.floor(60 * growth ** attempt), CAP_SECONDS);
}

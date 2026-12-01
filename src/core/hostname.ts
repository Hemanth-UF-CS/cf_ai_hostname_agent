export class HostnameError extends Error {}

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

/**
 * Accepts what people paste (URLs, trailing dots, mixed case, IDNs) and returns
 * the canonical ASCII form, or throws with a message that is safe to show.
 */
export function normalizeHostname(input: string): string {
  let raw = input.trim().toLowerCase();
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  const wildcard = raw.startsWith("*.");
  let base = wildcard ? raw.slice(2) : raw;

  if (!base) throw new HostnameError("Hostname is empty.");
  if (/[\s@:\\[\]]/.test(base)) throw new HostnameError(`"${input.slice(0, 80)}" is not a hostname.`);
  if (/[^\x00-\x7f]/.test(base)) {
    try {
      base = new URL(`http://${base}`).hostname;
    } catch {
      throw new HostnameError("Hostname contains characters that cannot be encoded.");
    }
  }
  if (/^\d+(\.\d+){3}$/.test(base)) throw new HostnameError("IP addresses cannot be custom hostnames.");

  const labels = base.split(".");
  if (labels.length < 2) throw new HostnameError("Hostname needs at least two labels, like app.example.com.");
  if (!labels.every((l) => LABEL.test(l))) throw new HostnameError(`"${base.slice(0, 80)}" has an invalid DNS label.`);
  if (/^\d+$/.test(labels[labels.length - 1])) throw new HostnameError("The top-level domain cannot be numeric.");
  const result = wildcard ? `*.${base}` : base;
  if (result.length > 253) throw new HostnameError("Hostname is longer than 253 characters.");
  return result;
}

export const isWildcard = (h: string) => h.startsWith("*.");
export const baseName = (h: string) => (isWildcard(h) ? h.slice(2) : h);
export const stripDot = (n: string) => n.toLowerCase().replace(/\.$/, "");

/** RFC 6761 reserves .test, so simulated zones can never shadow a real domain. */
export const isSimulated = (h: string) => h.endsWith(".test");

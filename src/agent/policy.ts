import type { UIMessage } from "ai";
import type { ToolName } from "./tools";

/**
 * Llama 3.3 tends to keep calling tools after it already has the answer, and
 * will sometimes open a request nobody asked for. These rules bound that in
 * code instead of hoping the prompt holds.
 */
const READS: ToolName[] = ["diagnose_hostname", "list_hostnames", "hostname_history", "explain_error"];
const LOOKUPS: ToolName[] = ["list_hostnames", "hostname_history"];
const WRITES: ToolName[] = ["start_onboarding", "request_removal"];
const LASTING = /\b(remember|note that|keep in mind|always|never|prefer|from now on|by default|we use|our (policy|default|standard))\b/i;

export const userText = (m: UIMessage) =>
  m.parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join(" ")
    .toLowerCase();

export function toolsForStep(used: string[][], lastUserMessage: string): ToolName[] {
  if (used.length === 0) return [...READS, ...WRITES, ...(LASTING.test(lastUserMessage) ? (["remember"] as ToolName[]) : [])];
  // A lookup may lead to one diagnosis. Anything else is followed by the answer.
  const first = used[0];
  if (used.length === 1 && first.length > 0 && first.every((t) => (LOOKUPS as string[]).includes(t))) return ["diagnose_hostname"];
  return [];
}

/** A hostname may only be acted on if the user recently typed it. */
export function userNamed(hostname: string, messages: UIMessage[]): boolean {
  const name = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!name) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const whole = new RegExp(`(?<![a-z0-9_.*-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`);
  return messages
    .filter((m) => m.role === "user")
    .slice(-6)
    .some((m) => whole.test(userText(m)));
}

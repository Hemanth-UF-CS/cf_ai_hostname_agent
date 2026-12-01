import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { getToolName, isToolUIPart } from "ai";
import { type FormEvent, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import type { HostnameAgent } from "../agent/agent";
import type { WorkspaceState } from "../agent/state";
import { SCENARIOS } from "../core/scenarios";
import type { CertificateAuthority, Report } from "../core/types";
import { type Call, HostnamePanel } from "./HostnamePanel";
import { ReportCard } from "./ReportCard";

const TOOL_LABEL: Record<string, string> = {
  diagnose_hostname: "Checked live DNS",
  start_onboarding: "Opened an onboarding request",
  list_hostnames: "Listed hostnames",
  hostname_history: "Read history",
  request_removal: "Opened a removal request",
  explain_error: "Looked up the error",
  remember: "Saved to memory"
};

const PROMPTS = [
  "Why is shop.aurora.test not working?",
  "Onboard pay.caalock.test",
  "Diagnose www.github.com with target github.com",
  'What does "CAA records block issuance" mean?'
];

const isReport = (o: unknown): o is Report => typeof o === "object" && o !== null && "verdict" in o && "findings" in o;

export function App({ workspace }: { workspace: string }) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [connected, setConnected] = useState(false);
  const [draft, setDraft] = useState("");
  const [check, setCheck] = useState("");
  const [target, setTarget] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  const agent = useAgent<HostnameAgent, WorkspaceState>({
    agent: "hostname-agent",
    name: workspace,
    onStateUpdate: (s) => setState(s),
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false)
  });
  const { messages, sendMessage, status, error, stop, clearHistory } = useAgentChat({ agent });
  const busy = status === "submitted" || status === "streaming";

  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [messages, busy]);

  const call: Call = async (method, ...args) => {
    setProblem(null);
    try {
      await agent.call(method as never, args as never);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };

  const ask = (text: string) => {
    if (!text.trim() || busy) return;
    setDraft("");
    void sendMessage({ role: "user", parts: [{ type: "text", text: text.trim().slice(0, 4000) }] });
  };

  const runCheck = async (e: FormEvent) => {
    e.preventDefault();
    setProblem(null);
    setReport(null);
    setChecking(true);
    try {
      setReport((await agent.call("runDiagnosis" as never, [check, target || undefined] as never)) as Report);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="app">
      <header className="top">
        <h1>Hostname Agent</h1>
        <span className="muted">Onboard, debug and safely remove customer domains</span>
        <span className={`dot ${connected ? "on" : ""}`}>{connected ? (state?.mode ?? "connected") : "reconnecting"}</span>
      </header>

      <main className="chat" aria-label="Conversation">
        <div className="log" aria-live="polite">
          {messages.length === 0 && (
            <div className="empty">
              <p>
                Ask about any customer hostname. Answers come from live DNS, CAA and DNSSEC checks. Names ending in <code>.test</code> are
                simulated so you can break and fix them.
              </p>
              {PROMPTS.map((p) => (
                <button key={p} onClick={() => ask(p)}>
                  {p}
                </button>
              ))}
            </div>
          )}
          {messages.map((m) => (
            <article key={m.id} className={m.role}>
              {m.parts.map((part, i) => {
                if (part.type === "text") return <Markdown key={i}>{part.text}</Markdown>;
                if (!isToolUIPart(part)) return null;
                const name = getToolName(part);
                const output = part.state === "output-available" ? part.output : undefined;
                if (isReport(output)) return <ReportCard key={i} report={output} />;
                const failed =
                  part.state === "output-error"
                    ? part.errorText
                    : output && typeof output === "object" && "error" in output
                      ? String(output.error)
                      : null;
                return (
                  <p key={i} className={`tool ${failed ? "failed" : ""}`}>
                    {failed ?? (output === undefined ? "Working…" : (TOOL_LABEL[name] ?? name))}
                  </p>
                );
              })}
            </article>
          ))}
          {status === "submitted" && <p className="tool">Thinking…</p>}
          {error && <p className="error">{error.message}</p>}
          <div ref={end} />
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            ask(draft);
          }}
        >
          <input aria-label="Message" value={draft} maxLength={4000} onChange={(e) => setDraft(e.target.value)} placeholder="Ask about a hostname" />
          {busy ? (
            <button type="button" onClick={() => stop()}>
              Stop
            </button>
          ) : (
            <button className="primary" disabled={!draft.trim()}>
              Send
            </button>
          )}
          {messages.length > 0 && !busy && (
            <button type="button" onClick={() => clearHistory()}>
              Clear
            </button>
          )}
        </form>
      </main>

      <aside className="side" aria-label="Workspace">
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        <h2>Check a hostname</h2>
        <form className="check" onSubmit={runCheck}>
          <input aria-label="Hostname" required value={check} onChange={(e) => setCheck(e.target.value)} placeholder="app.example.com" />
          <input aria-label="Expected target" value={target} onChange={(e) => setTarget(e.target.value)} placeholder={state?.target ?? "target"} />
          <button disabled={checking}>{checking ? "Checking…" : "Check"}</button>
        </form>
        {report && <ReportCard report={report} />}
        {state && (
          <>
            <label className="ca">
              Certificate authority for new hostnames
              <select value={state.ca} onChange={(e) => call("setAuthority", e.target.value as CertificateAuthority)}>
                <option value="google">Google Trust Services</option>
                <option value="lets_encrypt">Let's Encrypt</option>
                <option value="ssl_com">SSL.com</option>
              </select>
            </label>
            <HostnamePanel state={state} call={call} />
            {state.mode === "sandbox" && (
              <>
                <h2>Examples</h2>
                <ul className="examples">
                  {SCENARIOS.map((s) => (
                    <li key={s.hostname}>
                      <button disabled={state.hostnames.some((h) => h.hostname === s.hostname)} onClick={() => call("startOnboarding", s.hostname)}>
                        <code>{s.hostname}</code>
                        <span>{s.summary}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

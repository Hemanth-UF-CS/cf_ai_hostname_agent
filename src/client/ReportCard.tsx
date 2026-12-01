import type { Finding, Report } from "../core/types";

type Shown = Pick<Report, "hostname" | "target" | "verdict" | "path"> & { findings: Finding[] };
const VERDICT = { ready: "Ready", attention: "Needs attention", blocked: "Blocked" } as const;

export function ReportCard({ report }: { report: Shown }) {
  return (
    <section className={`report ${report.verdict}`} aria-label={`Diagnosis for ${report.hostname}`}>
      <header>
        <code>{report.hostname}</code>
        <span className="verdict">{VERDICT[report.verdict]}</span>
      </header>
      {report.path.length > 1 && <p className="path">{report.path.join(" → ")}</p>}
      {report.findings.length === 0 && <p className="muted">No problems found for target {report.target}.</p>}
      <ul>
        {report.findings.map((f) => (
          <li key={f.code} className={f.severity}>
            <strong>{f.title}</strong> <span className="owner">{f.owner === "customer" ? "customer fixes" : "we fix"}</span>
            <p className="evidence">{f.evidence}</p>
            <p>{f.fix}</p>
            {f.records?.map((r) => (
              <pre key={r.name + r.value}>
                {r.name} {r.type} {r.value}
              </pre>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

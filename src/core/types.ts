export type RecordType = "A" | "AAAA" | "CNAME" | "TXT" | "CAA" | "SOA";

export interface DnsAnswer {
  name: string;
  type: RecordType;
  ttl: number;
  data: string;
}

export type DnsStatus = "NOERROR" | "NXDOMAIN" | "SERVFAIL" | "REFUSED" | "ERROR";

export interface DnsResponse {
  status: DnsStatus;
  answers: DnsAnswer[];
  comment?: string;
}

export interface DnsResolver {
  query(name: string, type: RecordType, opts?: { checkingDisabled?: boolean }): Promise<DnsResponse>;
}

export type DcvMethod = "http" | "txt" | "delegated";
export type CertificateAuthority = "google" | "lets_encrypt" | "ssl_com";
export type Severity = "blocker" | "warning" | "info";

export interface DnsRecord {
  name: string;
  type: "A" | "CNAME" | "TXT" | "CAA";
  value: string;
}

export interface Finding {
  code: string;
  severity: Severity;
  /** Who has to act. */
  owner: "customer" | "provider";
  title: string;
  /** What was actually observed in DNS. Never model-generated. */
  evidence: string;
  fix: string;
  records?: DnsRecord[];
}

export interface DiagnoseConfig {
  target: string;
  /** Zone that owns the custom hostnames; may not itself be used as one. */
  providerZone: string;
  method: DcvMethod;
  ca: CertificateAuthority;
  /** Present once the hostname has been created at the provider. */
  ownershipToken?: string;
  dcvTokens?: string[];
  delegationTarget?: string;
}

export interface Report {
  hostname: string;
  target: string;
  checkedAt: number;
  verdict: "ready" | "attention" | "blocked";
  /** Traffic for this name reaches the target, as far as DNS can show. */
  routed: boolean;
  /** The hostname's ownership would pass validation now. */
  ownershipProven: boolean;
  /** A certificate order would pass domain control + CAA now. */
  certificateIssuable: boolean;
  findings: Finding[];
  path: string[];
}

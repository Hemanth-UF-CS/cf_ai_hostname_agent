import type { CertificateAuthority } from "../core/types";
import type { ActivityRow, HostnameRow, Note } from "./store";

export interface WorkspaceState {
  mode: "sandbox" | "live";
  target: string;
  ca: CertificateAuthority;
  hostnames: HostnameRow[];
  activity: ActivityRow[];
  notes: Note[];
}

import { ZoneResolver, type ZoneRecord } from "../../src/core/scenarios";
import type { DiagnoseConfig } from "../../src/core/types";

export const TARGET = "edge.saas.test";
export const config = (over: Partial<DiagnoseConfig> = {}): DiagnoseConfig => ({
  target: TARGET,
  providerZone: "saas.test",
  method: "http",
  ca: "google",
  ...over
});
const soa: ZoneRecord = { name: "acme.test", type: "SOA", data: "ns. admin. 1 1 1 1 1" };
export const zone = (...records: [string, ZoneRecord["type"], string][]) =>
  new ZoneResolver(() => [
    soa,
    { name: TARGET, type: "A", data: "192.0.2.10" },
    ...records.map(([name, type, data]) => ({ name, type, data }))
  ]);

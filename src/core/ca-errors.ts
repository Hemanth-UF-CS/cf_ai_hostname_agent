export interface CaErrorExplanation {
  id: string;
  owner: "customer" | "provider" | "wait";
  meaning: string;
  action: string;
}

/** Messages seen in ssl.validation_errors and verification_errors. */
const CATALOG: { match: RegExp; value: CaErrorExplanation }[] = [
  {
    match: /dnssec:? bogus/i,
    value: {
      id: "dnssec_bogus",
      owner: "customer",
      meaning: "The zone's DNSSEC chain is broken, so the CA cannot trust its answers.",
      action: "Fix or remove the DS record at the registrar."
    }
  },
  {
    match: /SERVFAIL/i,
    value: {
      id: "servfail",
      owner: "customer",
      meaning: "The customer's nameservers failed to answer the CA.",
      action: "Check nameserver reachability and delegation."
    }
  },
  {
    match: /multiple perspective/i,
    value: {
      id: "caa_multi_perspective",
      owner: "customer",
      meaning: "CAA answers differ, or fail, from some of the CA's network locations.",
      action: "Remove geo-filtering or split-horizon DNS for CAA queries."
    }
  },
  {
    match: /CAA records? block/i,
    value: {
      id: "caa_blocked",
      owner: "customer",
      meaning: "A CAA record on the hostname, a parent, or the CNAME target excludes the chosen CA.",
      action: "Add an issue record for the CA, or order from one that is already allowed."
    }
  },
  {
    match: /rate.?limit/i,
    value: {
      id: "ca_rate_limited",
      owner: "provider",
      meaning: "The CA has issued too many certificates for this domain recently.",
      action: "Wait for the limit to expire or switch certificate authority. Recreating the hostname makes it worse."
    }
  },
  {
    match: /internal error with certificate authority/i,
    value: {
      id: "ca_internal",
      owner: "wait",
      meaning: "The CA had a transient failure.",
      action: "No DNS change needed. Validation is retried."
    }
  },
  {
    match: /does not CNAME to this zone/i,
    value: {
      id: "not_cnamed",
      owner: "customer",
      meaning: "The hostname does not resolve through the provider's target, and no valid ownership TXT was found.",
      action: "Create the CNAME or publish the ownership TXT record."
    }
  },
  {
    match: /none of the a or aaaa records/i,
    value: {
      id: "apex_not_owned",
      owner: "customer",
      meaning: "Apex addresses do not belong to the provider's account.",
      action: "Use the apex proxying addresses or publish the ownership TXT record."
    }
  },
  {
    match: /fallback origin/i,
    value: {
      id: "fallback_origin",
      owner: "provider",
      meaning: "The zone has no active fallback origin, so no custom hostname can go live.",
      action: "Set the fallback origin and wait until it is active."
    }
  },
  {
    match: /held zone|zone hold/i,
    value: {
      id: "zone_hold",
      owner: "customer",
      meaning: "The domain's owner has a zone hold in their own account.",
      action: "They must release the hold; then refresh the hostname."
    }
  },
  {
    match: /1469|64 characters or fewer/i,
    value: {
      id: "name_too_long",
      owner: "provider",
      meaning: "The name does not fit in a certificate common name.",
      action: "Set cloudflare_branding to true."
    }
  },
  {
    match: /\b1016\b/,
    value: {
      id: "error_1016",
      owner: "provider",
      meaning: "The edge cannot resolve an origin for this hostname.",
      action: "Check that validation finished and that a fallback origin is set."
    }
  }
];

export function explainCaError(message: string): CaErrorExplanation | null {
  return CATALOG.find((c) => c.match.test(message))?.value ?? null;
}

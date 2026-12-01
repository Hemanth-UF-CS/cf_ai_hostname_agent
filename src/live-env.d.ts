// Optional secrets that switch on live mode. See .dev.vars.example.
interface Env {
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
  CF_ZONE_NAME?: string;
  CF_SAAS_TARGET?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

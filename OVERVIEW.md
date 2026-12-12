# Devin usage

Devin usage adds the Devin account signed in to the Devin CLI to Paseo's Usage list. It shows the plan label, daily and weekly quota use with reset times, and consumption or overage balances when Devin returns them.

The plugin reads the Devin CLI `credentials.toml` and `config.json` on the daemon host. It uses the credential only to call Devin's account quota endpoint. The token is never stored in Paseo account inputs, usage reports, plugin settings, or logs. A custom API server URL is accepted only for first-party HTTPS Devin, Windsurf, or Codeium hosts; otherwise the default Devin endpoint is used.

Setup requires Paseo 0.19.2 or later and a signed-in Devin CLI on the same daemon host. There are no plugin settings. The plugin follows the Devin CLI's Linux, macOS, and Windows credential locations.

The quota request sends the Devin credential to Devin's service. The returned quota is kept in Paseo's normal usage cache. This plugin reports the signed-in account's own plan quota; it is not an organization-wide administrator consumption export. It uses the private Connect endpoint used by the Devin CLI rather than a documented public API, so a Devin service change can temporarily make the report unavailable until the plugin is updated.

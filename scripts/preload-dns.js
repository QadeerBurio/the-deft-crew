// scripts/preload-dns.js: preload for scripts run on a laptop with Railway's variables
// (railway run node -r ./scripts/preload-dns.js scripts/<script>.js): resolve through public DNS (config/dns.js),
// so the mongodb+srv lookup works where the local resolver refuses SRV queries. Prints nothing.
require("../config/dns").useServerDns();

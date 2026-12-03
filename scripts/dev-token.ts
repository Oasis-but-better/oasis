// Mints a loopback token for the dev daemon: `npx tsx ../scripts/dev-token.ts <data dir> [device]` (run from daemon/).
// Prints the token once. Only the dev data dir is ever passed in; scripts/dev-daemon.sh does that.

import { issueToken } from "../daemon/src/server/pairing.ts";
import { Store } from "../daemon/src/store/index.ts";

const [dataDir, device = "dev-simulator"] = process.argv.slice(2);
if (!dataDir || /[\\/]\.oasis[\\/]data\/?$/.test(dataDir)) {
  console.error("usage: dev-token.ts <dev data dir> [device]  (never the live ~/.oasis/data)");
  process.exit(2);
}
const store = new Store({ dataDir });
try {
  process.stdout.write(issueToken(store, device));
} finally {
  store.close();
}

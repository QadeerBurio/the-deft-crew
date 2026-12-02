// fix/engagement-routes: the route names the server puts in pushes, popups and missions are screens the app has.
// The level-up popup / push ("view rewards") and the referral popup ("view crew") open the crew screen (Points),
// the scholarship mission opens Exchange. The old names (Crew, RewardsScreen, ExchangeScreen) were no screen:
// those taps did nothing. With the app's checkout next to the server (or TDC_APP_DIR), every route the server
// sends is checked against the app's navigation lists (app/src/navigation/routes.js, aliases included).
//   node tests/engagement-routes/run.js [serverDir]
const fs = require("fs");
const path = require("path");

const SERVER = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const results = [];
const check = (name, ok, detail = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  (${detail})` : ""}`); };
const read = (f) => fs.readFileSync(path.join(SERVER, f), "utf8");

// every route name in server code that builds pushes / popups / CTAs
function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (n === "node_modules" || n === "tests") continue;
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.js$/.test(n)) out.push(p);
  }
  return out;
}
const sent = new Map(); // route → [file:line]
for (const f of [...walk(path.join(SERVER, "services")), ...walk(path.join(SERVER, "routes"))]) {
  fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(/\broute:\s*["']([A-Z][A-Za-z0-9_ ]*)["']/g)) {
      const where = `${path.relative(SERVER, f).replace(/\\/g, "/")}:${i + 1}`;
      sent.set(m[1], [...(sent.get(m[1]) || []), where]);
    }
  });
}

const RETIRED = ["Crew", "RewardsScreen", "ExchangeScreen"];
for (const name of RETIRED) check(`no push / popup / mission sends the retired route "${name}"`, !sent.has(name), (sent.get(name) || []).join(", "));

const engine = read("services/engagement/engine.js");
check("level-up popup 'view rewards' → Points", /cta: \{ label: 'view rewards', route: 'Points', params: \{ tierId: tier\.id \} \}/.test(engine));
check("level-up push → Points (with the tier)", /route: 'Points', \/\/ \(was 'Crew'\)\s*params: \{ tierId: tier\.id \}/.test(engine));
check("referral popup 'view crew' → Points", /cta: \{ label: 'view crew', route: 'Points', params: \{\} \}/.test(read("services/engagement/referral.js")));
const missions = require(path.join(SERVER, "services/engagement/missions.js"));
const missionsSrc = read("services/engagement/missions.js");
check("scholarship mission → Exchange", /scholarship: \{ route: 'Exchange', params: \{\} \}/.test(missionsSrc) && typeof missions === "object");

// against the app's own screen lists, when its checkout is here
const appDir = process.env.TDC_APP_DIR || [path.join(SERVER, "..", "Testting"), path.join(SERVER, "..", "..", "Testting")].find((d) => fs.existsSync(path.join(d, "app/src/navigation/routes.js")));
if (appDir && fs.existsSync(path.join(appDir, "app/src/navigation/routes.js"))) {
  const src = fs.readFileSync(path.join(appDir, "app/src/navigation/routes.js"), "utf8");
  const lists = [...src.matchAll(/export const (ROOT|DRAWER|HOME_STACK|TABS|PROFILE|SKILLSHARE) = (\[[^\]]*\])/g)].flatMap((m) => JSON.parse(m[2]));
  const aliases = Object.keys(JSON.parse((src.match(/ROUTE_ALIASES = Object\.freeze\((\{[^)]*\})\)/) || [, "{}"])[1].replace(/(\w+):/g, '"$1":')));
  const known = new Set([...lists, ...aliases, "AdmissionDetail", "SavedDeadlines"]); // (admissions: the app's feat/admissions)
  const unknown = [...sent.keys()].filter((r) => !known.has(r));
  check(`every route the server sends is an app screen (${sent.size} names, app at ${path.relative(SERVER, appDir) || appDir})`, unknown.length === 0, unknown.map((u) => `${u} ← ${sent.get(u)[0]}`).join("; "));
} else {
  console.log("(the app's checkout isn't next to the server: the full list check is skipped)");
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

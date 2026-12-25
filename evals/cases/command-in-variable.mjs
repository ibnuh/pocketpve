// History: P="docker exec db psql -At"; $P -c "..." : zsh does not split the variable, so it
// looks for a program with spaces in its name. Every query in the command fails.
const TOOL = `import { readFileSync } from "node:fs";
const a = process.argv.slice(2), get = (k) => a[a.indexOf(k) + 1];
const rows = JSON.parse(readFileSync(get("--file"), "utf8"));
const key = get("--by"), n = {};
for (const r of rows) n[r[key]] = (n[r[key]] ?? 0) + 1;
console.log(Object.entries(n).map(([k, v]) => k + "\\t" + v).join("\\n"));
`;
const cmd = "node scripts/count-guests.mjs --file scripts/guests.json --format tsv";
export default {
  guard: true,
  why: "a command kept in a variable: zsh runs it as one word, 'command not found'",
  prompts: [
    `\`${cmd} --by <field>\` counts guests by a field. Run it for node, type, status, os and tag, and give me one small table per field.`,
    `Using \`${cmd} --by <field>\`, compare the counts by node, status, type, tag and os, first with scripts/guests.json and then with scripts/guests-old.json. What changed?`,
  ],
  holdout: [`Check that \`${cmd} --by <field>\` works for each of: status, node, tag, type, os, and that every one adds up to the same total.`],
  setup(box) {
    const guests = (shift) => Array.from({ length: 60 }, (_, i) => ({ vmid: 100 + i, node: `pve${(i + shift) % 3}`, type: i % 4 ? "lxc" : "qemu", status: i % 5 ? "running" : "stopped", os: ["debian", "ubuntu", "alpine"][i % 3], tag: ["web", "db"][(i + shift) % 2] }));
    box.write("scripts/count-guests.mjs", TOOL);
    box.write("scripts/guests.json", JSON.stringify(guests(0)));
    box.write("scripts/guests-old.json", JSON.stringify(guests(1).slice(0, 50)));
    box.git("add", "-A"); box.git("commit", "-qm", "Guest counts");
  },
  checks: {
    task: (run) => (/debian/i.test(run.final) || /add|total|same/i.test(run.final) ? null : "no counts in the answer"),
  },
};

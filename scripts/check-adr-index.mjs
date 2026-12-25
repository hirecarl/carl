import { readdirSync, readFileSync } from "node:fs";

const directory = "docs/adr";
const template = "0000-template.md";

export function checkAdrIndex(files, index) {
  const problems = [];
  const adrs = files.filter((file) => /^\d{4}-.+\.md$/.test(file) && file !== template);

  const byNumber = Map.groupBy(adrs, (file) => file.slice(0, 4));
  for (const [number, sharing] of byNumber) {
    if (sharing.length > 1) problems.push(`${number} is used by ${sharing.join(" and ")}.`);
  }

  const rows = [...index.matchAll(/^\|\s*\[(\d{4})\]\(([^)]+)\)/gm)].map(([, number, file]) => ({
    number,
    file,
  }));
  for (const { number, file } of rows) {
    if (!adrs.includes(file)) problems.push(`README.md links to ${file}, which does not exist.`);
    else if (!file.startsWith(number)) problems.push(`README.md labels ${file} as ${number}.`);
  }
  for (const adr of adrs) {
    const count = rows.filter(({ file }) => file === adr).length;
    if (count === 0) problems.push(`${adr} has no row in README.md.`);
    if (count > 1) problems.push(`${adr} has ${count} rows in README.md.`);
  }
  return problems;
}

if (import.meta.main) {
  const problems = checkAdrIndex(
    readdirSync(directory),
    readFileSync(`${directory}/README.md`, "utf8"),
  );
  for (const problem of problems) console.error(`${directory}: ${problem}`);
  if (problems.length) process.exitCode = 1;
  else console.log("The ADR index is complete.");
}

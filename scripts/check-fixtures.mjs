#!/usr/bin/env node
// Fails if anything in the test data looks like real personal data: an
// email address, a UK or Irish phone number, a UK postcode or an Eircode.
// Fixtures recorded from a live account must be scrubbed before they are
// committed; this is the backstop. Runs before every `npm test`.
//
// Usage: node scripts/check-fixtures.mjs [dir ...]   (default: test)

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PATTERNS = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["UK mobile", /(?:\+44\s?7\d{3}|\b07\d{3})\s?\d{3}\s?\d{3}\b/],
  ["UK landline", /(?:\+44\s?[12]\d{2,3}|\b0[12]\d{2,3})\s?\d{3}\s?\d{3,4}\b/],
  ["Irish phone", /(?:\+353\s?|\b0)8[35-9]\s?\d{3}\s?\d{4}\b/],
  ["UK postcode", /\b(?:[A-Z]{1,2}\d[A-Z\d]?|GIR)\s?\d[ABD-HJLNP-UW-Z]{2}\b/],
  ["Eircode", /\b[AC-FHKNPRTV-Y]\d{2}\s?[AC-FHKNPRTV-Y\d]{4}\b/],
];

const roots = process.argv.slice(2).length ? process.argv.slice(2) : ["test"];
const files = [];
const walk = (p) => {
  if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
  else if (/\.(json|ts|js|mjs|txt|csv)$/.test(p)) files.push(p);
};
roots.forEach(walk);

const hits = [];
for (const f of files) {
  readFileSync(f, "utf8")
    .split(/\r?\n/)
    .forEach((line, i) => {
      for (const [kind, re] of PATTERNS) {
        const m = re.exec(line);
        if (m) hits.push(`${f}:${i + 1}: possible ${kind}: "${m[0]}"`);
      }
    });
}

if (hits.length) {
  console.error("Possible personal data in test data. Scrub it (use REDACTED-* placeholders) before committing:");
  for (const h of hits) console.error("  " + h);
  process.exit(1);
}
console.log(`check-fixtures: ${files.length} files clean`);

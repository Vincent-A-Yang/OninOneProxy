#!/usr/bin/env node
// Pre-commit secret scanner: reads `git diff --cached` from stdin, fails on
// high-confidence secret patterns in ADDED lines. Fail-loud, not fail-perfect:
// placeholders, docs examples, and known test fixtures are allowlisted.

import { readFileSync } from "node:fs";

const input = readFileSync(0, "utf8");

const PLACEHOLDER = /(x{3,}|placeholder|changeme|change-me|your[-_]?key|example|<[^>]+>|\$\{|\{\{|sk-xxx|very-secret-key)/i;

const RULES = [
  { name: "openai-style key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: "github token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: "slack token", re: /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/ },
  { name: "aws key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "long jwt", re: /\beyJ[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: "bearer literal", re: /(?:Authorization["']?\s*[:=]\s*["'`]?Bearer\s+[A-Za-z0-9_.~-]{30,})/ },
];

let file = "";
let findings = 0;

for (const line of input.split("\n")) {
  if (line.startsWith("+++ b/")) { file = line.slice(6); continue; }
  if (!line.startsWith("+") || line.startsWith("+++")) continue;
  const added = line.slice(1);
  if (PLACEHOLDER.test(added)) continue;
  for (const rule of RULES) {
    if (rule.re.test(added)) {
      findings++;
      console.error(`[secret-scan] possible ${rule.name} in ${file}: ${added.trim().slice(0, 100)}`);
    }
  }
}

if (findings > 0) {
  console.error(`\n[secret-scan] ${findings} potential secret(s) staged. Remove or replace with placeholders.`);
  console.error("[secret-scan] If this is a false positive, replace the value with a placeholder (xxx/example).");
  process.exit(1);
}
process.exit(0);

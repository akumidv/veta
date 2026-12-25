#!/usr/bin/env node
// The command line: one JSON object per stdin line, one response line per request.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { canonicalJson } from "./canonical.mjs";
import { VetaError, error, parseJson } from "./contract.mjs";
import { Engine } from "./engine.mjs";

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  const configIndex = argv.indexOf("--config");
  const configPath = configIndex >= 0 ? argv[configIndex + 1] : undefined;
  if ((command !== "ask" && command !== "outcome") || !configPath) {
    process.stderr.write("usage: veta {ask,outcome} --config <path>\n");
    return 2;
  }

  let engine;
  try {
    engine = new Engine(configPath);
  } catch (exc) {
    if (!(exc instanceof VetaError)) throw exc;
    console.log(canonicalJson(exc.message));
    return 2;
  }

  let refused = false;
  const input = fs.readFileSync(0, "utf8");
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const message = parseJson(line);
      if (command === "ask") console.log(canonicalJson(await engine.ask(message)));
      else engine.outcome(message);
    } catch (exc) {
      refused = true;
      if (exc instanceof VetaError) console.log(canonicalJson(exc.message));
      else console.log(canonicalJson(error(`invalid JSON: ${exc.message}`)));
    }
  }
  return refused ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(await main());
}
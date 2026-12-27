#!/usr/bin/env node
// The command line: one JSON object per stdin line, one response line per request.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "./canonical.mjs";
import { VetaError, error, parseJson } from "./contract.mjs";
import { Engine } from "./engine.mjs";

const USAGE = "usage: veta {ask,outcome} --config <path>\n       veta pending [<point>] --config <path>\n";

function printRefusal(exc) {
  if (!(exc instanceof VetaError)) throw exc;
  console.log(canonicalJson(exc.message));
  return 2;
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const configIndex = rest.indexOf("--config");
  const configPath = configIndex >= 0 ? rest[configIndex + 1] : undefined;
  const positional = rest.filter((_, i) => configIndex < 0 || (i !== configIndex && i !== configIndex + 1));
  const known = command === "ask" || command === "outcome" || (command === "pending" && positional.length <= 1);
  if (!known || !configPath) {
    process.stderr.write(USAGE);
    return 2;
  }

  let engine;
  try {
    engine = new Engine(configPath);
    if (command === "pending") {
      for (const item of engine.pending(positional[0])) console.log(canonicalJson(item));
      return 0;
    }
  } catch (exc) {
    return printRefusal(exc);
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

// npm installs the command as a symlink, so the path is resolved before it is compared.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(await main());
}
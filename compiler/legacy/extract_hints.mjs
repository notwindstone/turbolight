#!/usr/bin/env node
import { main } from "./extract_hints.ts";
import { pathToFileURL } from "node:url";

export { legacyHints } from "./extract_hints.ts";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

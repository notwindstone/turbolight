#!/usr/bin/env node
import { currentDriver } from "./bundle.mjs";

const { main } = await import(currentDriver());
main();

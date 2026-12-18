#!/usr/bin/env node

import { runCli } from '../lib/cli.js';

const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);

process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });

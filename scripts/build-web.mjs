import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {writeFile} from 'node:fs/promises';
import {captureWebSource} from '../deploy/web-source.mjs';

const source=await captureWebSource(process.cwd());

const lint = spawnSync(process.execPath, ["node_modules/eslint/bin/eslint.js", "--no-config-lookup", "--no-inline-config", "--config", "eslint.urls.config.mjs", "app"], {stdio: "inherit"});
if (lint.status !== 0) process.exit(lint.status ?? 1);

// Next loads its config more than once; every phase must share one version.
const build = spawnSync(process.execPath, ["node_modules/next/dist/bin/next", "build"], {
  stdio: "inherit",
  env: { ...process.env, OXROUTE_WEB_VERSION: randomUUID() },
});
if(build.status!==0)process.exit(build.status??1);
const current=await captureWebSource(process.cwd());
if(current.inputDigest!==source.inputDigest)throw Error('Frontend source changed during the build');
await writeFile('.next/oxroute-source.json',JSON.stringify(source,null,2)+'\n');

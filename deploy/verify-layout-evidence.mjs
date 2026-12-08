import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {fileDigest,gateIdentity,verifyLayoutEvidence} from './layout-evidence.mjs';
assert.ok(process.argv[2],'Expected the prepared frontend directory');
assert.equal((await gateIdentity()).contract.verifierSha256,await fileDigest(fileURLToPath(import.meta.url)),'Layout verifier differs from its maintained contract');
await verifyLayoutEvidence(process.argv[2]);

// Verify the published release anonymously and resume an installer from a partial P2P download.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { repository, version } = require('../package.json');
const { createGithubUpdates } = require('../electron/github-updates.cjs');
const { createUpdates } = require('../electron/updates.cjs');
const { chunkBytes, fileHash, installerName } = require('../electron/update-format.cjs');
const release = path.resolve(import.meta.dirname, '..', 'release');
const name = installerName(version);
const payload = path.join(release, version, 'payload', name);
const directory = await fs.mkdtemp(path.join(release, 'github-smoke-'));
const previous = process.argv[2] ?? '0.1.11';

try {
  let installPath;
  const updates = createUpdates(directory, previous, async file => { installPath = file; }, directory);
  let requestedRange;
  const github = createGithubUpdates(updates, repository.url, previous, () => {}, async (url, options) => {
    const response = await fetch(url, options);
    if (options.headers.Range && [200, 206].includes(response.status)) {
      requestedRange = { header: options.headers.Range, status: response.status };
    }
    return response;
  });
  const manifest = await github.checkGithub();
  assert.equal(manifest?.version, version);
  assert.equal(manifest.sha256, await fileHash(payload));
  const { id, offset } = await updates.begin(manifest);
  assert.equal(offset, 0);
  const local = await fs.open(payload);
  try {
    const first = Buffer.alloc(chunkBytes);
    assert.equal((await local.read(first)).bytesRead, chunkBytes);
    await updates.append(id, first);
  } finally { await local.close(); }
  await updates.cancel(id);

  assert.deepEqual(await github.downloadGithub(version), manifest);
  assert.deepEqual(requestedRange, { header: `bytes=${chunkBytes}-`, status: 206 });
  assert.deepEqual(await updates.ready(), manifest);
  const shared = await updates.stageReady();
  assert.deepEqual(shared.manifest, manifest);
  await updates.install(version);
  assert.equal(installPath, path.join(directory, name));
  console.log(`PASS: signed GitHub release ${version}, HTTP 206 from byte ${chunkBytes}, verified Setup, ready to install and share via P2P`);
} finally {
  if (path.dirname(directory) === release && path.basename(directory).startsWith('github-smoke-')) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

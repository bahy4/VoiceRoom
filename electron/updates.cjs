const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const publicKey = require('./update-public.cjs');
const { chunkBytes, fileHash, installerName, isNewer, verifyManifest } = require('./update-format.cjs');

class IntegrityError extends Error {}

async function readManifest(file) {
  if ((await fs.stat(file)).size > 2048) throw new Error('Manifest is too large');
  return verifyManifest(JSON.parse(await fs.readFile(file, 'utf8')), publicKey);
}

async function verifyFile(file, manifest) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size !== manifest.bytes || await fileHash(file) !== manifest.sha256) {
    throw new IntegrityError('Installer integrity check failed');
  }
}

function createUpdates(directory, currentVersion, openInstaller, installedCache) {
  let sharing;
  let shareGeneration = 0;
  let receiving;
  let receiveQueue = Promise.resolve();
  const readyMarker = path.join(directory, 'ready.json');
  const pendingMarker = path.join(directory, 'ready.pending.json');
  const manifestName = version => installerName(version).replace(/\.exe$/, '.update.json');

  function verifyNewer(value) {
    const manifest = verifyManifest(value, publicKey);
    if (!isNewer(manifest.version, currentVersion)) throw new Error('Release is not newer');
    return manifest;
  }

  function stopShare() {
    shareGeneration++;
    sharing = undefined;
  }

  async function share(file, manifest, generation) {
    await verifyFile(file, manifest);
    if (generation !== shareGeneration) throw new Error('Share cancelled');
    sharing = { file, manifest, id: randomUUID() };
    return { manifest, id: sharing.id };
  }

  async function cached() {
    try {
      const manifest = await readManifest(readyMarker);
      const file = path.join(directory, installerName(manifest.version));
      if ((await fs.stat(file)).size !== manifest.bytes) return null;
      return manifest;
    } catch { return null; }
  }

  async function ready() {
    const manifest = await cached();
    return manifest && isNewer(manifest.version, currentVersion) ? manifest : null;
  }

  // Serialize access to the partial file across failed attempts and renderer reloads.
  function receive(operation) {
    const result = receiveQueue.then(operation);
    receiveQueue = result.then(() => {}, () => {});
    return result;
  }

  return {
    verifyOffer: verifyNewer,
    cached,
    ready,
    stopShare,
    cancel(id) {
      return receive(async () => {
        if (!receiving || (id !== undefined && id !== receiving.id)) return;
        const { handle } = receiving;
        receiving = undefined;
        await handle.close();
      });
    },
    async stage(selected) {
      const generation = ++shareGeneration;
      if (typeof selected !== 'string' || !selected.endsWith('.update.json')) {
        throw new Error('Select the signed update manifest');
      }
      const manifest = await readManifest(selected);
      return share(path.join(path.dirname(selected), installerName(manifest.version)), manifest, generation);
    },
    async stageReady() {
      const generation = ++shareGeneration;
      const manifest = await cached();
      if (!manifest) throw new Error('No verified update to share');
      return share(path.join(directory, installerName(manifest.version)), manifest, generation);
    },
    async stageInstalled() {
      const generation = ++shareGeneration;
      const currentManifest = manifestName(currentVersion);
      const locations = [
        [directory, path.join(directory, currentManifest)],
        [directory, readyMarker],
        [installedCache, path.join(installedCache, currentManifest)]
      ];
      for (const [folder, marker] of locations) {
        const manifest = await readManifest(marker).catch(() => null);
        if (manifest?.version === currentVersion) {
          const usable = await share(path.join(folder, installerName(currentVersion)), manifest, generation).catch(() => null);
          if (usable) return usable;
        }
      }
      return null;
    },
    async read(id, offset) {
      const share = sharing;
      if (!share || share.id !== id || !Number.isSafeInteger(offset) ||
          offset < 0 || offset >= share.manifest.bytes || offset % chunkBytes) {
        throw new Error('Requested chunk is unavailable');
      }
      const length = Math.min(chunkBytes, share.manifest.bytes - offset);
      const handle = await fs.open(share.file, 'r');
      try {
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        if (sharing !== share || bytesRead !== length) throw new Error('Shared file changed');
        return Uint8Array.from(bytes);
      } finally { await handle.close(); }
    },
    begin(value) {
      return receive(async () => {
        if (receiving) throw new Error('An update is already downloading');
        const manifest = verifyNewer(value);
        const partial = path.join(directory, `${manifest.version}-${manifest.sha256}.part`);
        await fs.mkdir(directory, { recursive: true });
        const handle = await fs.open(partial, 'r+').catch(async error => {
          if (error.code !== 'ENOENT') throw error;
          // A shutdown may have moved the installer before publishing its ready marker.
          const pending = await readManifest(pendingMarker).catch(() => null);
          if (pending?.version === manifest.version && pending.sha256 === manifest.sha256 &&
              pending.bytes === manifest.bytes) {
            const file = path.join(directory, installerName(manifest.version));
            const recovered = await fs.rename(file, partial).then(() => true, error => {
              if (error.code !== 'ENOENT') throw error;
              return false;
            });
            if (recovered) return fs.open(partial, 'r+');
          }
          return fs.open(partial, 'wx+');
        });
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) throw new Error('Invalid partial update file');
          const offset = stat.size > manifest.bytes ? 0
            : stat.size === manifest.bytes ? stat.size : stat.size - stat.size % chunkBytes;
          // A write interrupted mid-block is replayed from the last full block.
          if (offset !== stat.size) await handle.truncate(offset);
          const id = randomUUID();
          receiving = { id, manifest, partial, handle, received: offset };
          return { id, offset };
        } catch (error) {
          await handle.close().catch(() => {});
          throw error;
        }
      });
    },
    append(id, bytes) {
      return receive(async () => {
        const entry = receiving;
        if (!entry || entry.id !== id || !(bytes instanceof Uint8Array) ||
            bytes.length !== Math.min(chunkBytes, entry.manifest.bytes - entry.received) || bytes.length === 0) {
          throw new Error('Unexpected update chunk');
        }
        const { bytesWritten } = await entry.handle.write(bytes, 0, bytes.length, entry.received);
        if (bytesWritten !== bytes.length) throw new Error('Cannot write update');
        entry.received += bytesWritten;
      });
    },
    finish(id) {
      return receive(async () => {
        const entry = receiving;
        if (!entry || entry.id !== id || entry.received !== entry.manifest.bytes) {
          throw new Error('Update download is incomplete');
        }
        receiving = undefined;
        await entry.handle.close();
        const { partial, manifest } = entry;
        try {
          await verifyFile(partial, manifest);
        } catch (error) {
          if (error instanceof IntegrityError) await fs.rm(partial, { force: true });
          throw error;
        }

        const file = path.join(directory, installerName(manifest.version));
        const metadata = JSON.stringify(manifest);
        await fs.writeFile(path.join(directory, manifestName(manifest.version)), metadata);
        await fs.writeFile(pendingMarker, metadata);
        await fs.rename(partial, file);
        try {
          await fs.rename(pendingMarker, readyMarker);
        } catch (error) {
          await fs.rename(file, partial).catch(() => {});
          throw error;
        }
        return manifest;
      });
    },
    async install(expectedVersion) {
      const manifest = await ready();
      if (!manifest || manifest.version !== expectedVersion) throw new Error('No matching verified update to install');
      const file = path.join(directory, installerName(manifest.version));
      await verifyFile(file, manifest);
      await openInstaller(file);
    }
  };
}

module.exports = { createUpdates };

const { chunkBytes, isNewer } = require('./update-format.cjs');

const hosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const headers = { 'User-Agent': 'VoiceRoom-updater', 'Accept-Encoding': 'identity' };

async function get(fetch, url, signal, extraHeaders = {}) {
  for (let redirects = 0; redirects < 5; redirects++) {
    if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.username || url.password || url.port) {
      throw new Error('Invalid GitHub download URL');
    }
    const response = await fetch(url, { signal, redirect: 'manual', headers: { ...headers, ...extraHeaders } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location) break;
    url = new URL(location, url);
  }
  throw new Error('Invalid GitHub redirect');
}

async function json(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('GitHub release is unavailable');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) throw new Error('GitHub metadata is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function transfer(response, offset, manifest, append) {
  if (!response.body || (response.status !== 200 && (response.status !== 206 ||
      response.headers.get('content-range') !== `bytes ${offset}-${manifest.bytes - 1}/${manifest.bytes}`))) {
    await response.body?.cancel();
    throw new Error('Unexpected GitHub file response');
  }
  let skip = response.status === 200 ? offset : 0;
  let received = offset;
  const block = Buffer.alloc(chunkBytes);
  let used = 0;
  for await (const packet of response.body) {
    const ignored = Math.min(skip, packet.length);
    skip -= ignored;
    if (received + used + packet.length - ignored > manifest.bytes) {
      throw new Error('GitHub asset exceeds signed size');
    }
    let position = ignored;
    while (position < packet.length) {
      const count = Math.min(packet.length - position, block.length - used);
      block.set(packet.subarray(position, position + count), used);
      used += count;
      position += count;
      if (used === block.length) {
        await append(block);
        received += used;
        used = 0;
      }
    }
  }
  if (received + used !== manifest.bytes) throw new Error('Incomplete GitHub asset');
  if (used) await append(block.subarray(0, used));
}

function createGithubUpdates(updates, repository, version, onProgress, fetch = globalThis.fetch) {
  const repo = /^git\+https:\/\/github\.com\/([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+)\.git$/.exec(repository)?.[1];
  if (!repo) throw new Error('Invalid release repository');
  let available;
  let active;
  return {
    async checkGithub() {
      const signal = AbortSignal.timeout(20000);
      const response = await get(fetch, new URL(`https://api.github.com/repos/${repo}/releases/latest`),
        signal, { Accept: 'application/vnd.github+json' });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      const release = await json(response, 512 * 1024);
      const tag = release?.tag_name;
      const candidate = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
      if (!isNewer(candidate, version)) return null;
      const base = `VoiceRoom-${candidate}`;
      const name = `${base}-Update.exe`;
      const sidecar = `${base}-Setup.update.json`;
      if (!Array.isArray(release.assets) || ![name, sidecar].every(asset =>
        release.assets.some(item => item?.name === asset && item.state === 'uploaded'))) return null;
      const url = `https://github.com/${repo}/releases/download/${tag}/`;
      const manifest = updates.verifyOffer(await json(await get(fetch, new URL(url + sidecar), signal), 2048));
      if (manifest.version !== candidate) throw new Error('GitHub tag and signed version differ');
      available = { manifest, url: new URL(url + name) };
      return manifest;
    },
    async downloadGithub(version) {
      if (active || available?.manifest.version !== version) throw new Error('GitHub update unavailable');
      const { manifest, url } = available;
      const controller = new AbortController();
      active = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
      let id;
      try {
        const ready = await updates.ready();
        if (ready && !isNewer(version, ready.version)) return ready;
        const start = await updates.begin(manifest);
        id = start.id;
        let received = start.offset;
        let lastProgress = -1;
        const report = () => {
          const progress = Math.min(99, Math.floor(100 * received / manifest.bytes));
          if (progress === lastProgress) return;
          lastProgress = progress;
          onProgress(progress);
        };
        report();
        if (received < manifest.bytes) {
          const response = await get(fetch, url, signal, received ? { Range: `bytes=${received}-` } : {});
          await transfer(response, received, manifest, async block => {
            signal.throwIfAborted();
            await updates.append(id, block);
            received += block.length;
            report();
          });
        }
        signal.throwIfAborted();
        const result = await updates.finish(id);
        id = undefined;
        return result;
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      } finally {
        if (id) await updates.cancel(id).catch(() => {});
        active = undefined;
      }
    },
    cancelGithub() { active?.abort(); }
  };
}

module.exports = { createGithubUpdates };

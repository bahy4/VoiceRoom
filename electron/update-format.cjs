const { createHash, verify } = require('node:crypto');
const { createReadStream } = require('node:fs');

const chunkBytes = 48 * 1024;
const maxBytes = 256 * 1024 * 1024;
const versionPattern = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;
const hashPattern = /^[a-f0-9]{64}$/;

function isNewer(candidate, current) {
  if (!versionPattern.test(candidate) || !versionPattern.test(current)) return false;
  const left = candidate.split('.').map(Number);
  const right = current.split('.').map(Number);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

function installerName(version) {
  if (!versionPattern.test(version)) throw new Error('Unsupported release version');
  return `VoiceRoom-${version}-Setup.exe`;
}

function signatureInput(fields) {
  return Buffer.from(JSON.stringify(['VoiceRoom-win-x64-NSIS-v1', fields.version, fields.bytes, fields.sha256]));
}

function verifyManifest(value, publicKey) {
  if (!value || typeof value !== 'object') throw new Error('Invalid release manifest');
  const { version, bytes, sha256, signature } = value;
  if (typeof version !== 'string' || !versionPattern.test(version) ||
      !Number.isSafeInteger(bytes) || bytes < 1024 || bytes > maxBytes ||
      typeof sha256 !== 'string' || !hashPattern.test(sha256) ||
      typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    throw new Error('Invalid release manifest');
  }
  const manifest = { version, bytes, sha256, signature };
  if (!verify(null, signatureInput(manifest), publicKey, Buffer.from(signature, 'base64'))) {
    throw new Error('Invalid release signature');
  }
  return manifest;
}

async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

module.exports = { chunkBytes, maxBytes, fileHash, installerName, isNewer, signatureInput, verifyManifest };

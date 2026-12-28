const { generateKeyPairSync, createPrivateKey, createPublicKey, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fileHash, installerName, maxBytes, signatureInput } = require('../electron/update-format.cjs');

const publisherDir = path.join(process.env.LOCALAPPDATA, 'VoiceRoom Publisher');
const privateFile = path.join(publisherDir, 'release-private.pem');
const publicFile = path.join(__dirname, '..', 'electron', 'update-public.cjs');

async function main() {
  if (process.argv[2] === '--init') {
    // Never replace an established signing identity.
    await fs.access(publicFile).then(() => { throw new Error('The project already has a publisher key'); },
      error => { if (error.code !== 'ENOENT') throw error; });
    await fs.mkdir(publisherDir, { recursive: true });
    const keys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    await fs.writeFile(privateFile, keys.privateKey, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(publicFile, `module.exports = ${JSON.stringify(keys.publicKey)};\n`, { flag: 'wx' });
    console.log('Publisher key initialized. Keep release-private.pem in the local publisher directory.');
    return;
  }

  if (!process.argv[2]) throw new Error('Pass the path to the release Setup.exe');
  const file = path.resolve(process.argv[2]);
  const { version } = require('../package.json');
  if (path.basename(file) !== installerName(version)) throw new Error('Setup name must match package.json version');
  const key = createPrivateKey(await fs.readFile(privateFile));
  if (createPublicKey(key).export({ type: 'spki', format: 'pem' }) !== require(publicFile)) {
    throw new Error('The local signing key does not match the project publisher');
  }
  const { size } = await fs.stat(file);
  if (size < 1024 || size > maxBytes) throw new Error('Unsupported installer size');
  const manifest = { version, bytes: size, sha256: await fileHash(file) };
  manifest.signature = sign(null, signatureInput(manifest), key).toString('base64');
  const output = file.replace(/\.exe$/i, '.update.json');
  await fs.writeFile(output, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Signed update manifest written: ${output}`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

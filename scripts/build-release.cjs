const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { mkdir, rename } = require('node:fs/promises');
const path = require('node:path');
const { installerName } = require('../electron/update-format.cjs');
const { version } = require('../package.json');

const root = path.resolve(__dirname, '..');
const builderPackage = require.resolve('electron-builder/package.json');
const builderRequire = createRequire(builderPackage);
const { getMakeNsisPath } = builderRequire('app-builder-lib/out/toolsets/windows');
const outputFlag = '--config.directories.output=';
const output = path.resolve(root, process.argv.find(arg => arg.startsWith(outputFlag))?.slice(outputFlag.length)
  || path.join('release', version));

function run(executable, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Build tool exited with ${code}`)));
  });
}

async function main() {
  await mkdir(output, { recursive: true });
  const payload = path.join(output, 'payload');
  await run(process.execPath, [
    path.join(path.dirname(builderPackage), 'cli.js'),
    '--win', 'nsis', '--x64', `${outputFlag}${payload}`
  ]);
  const inner = path.join(payload, installerName(version));
  const manifest = inner.replace(/\.exe$/, '.update.json');
  await run(process.execPath, [path.join(__dirname, 'sign-update.cjs'), inner]);
  const destination = path.join(output, installerName(version));
  const pending = path.join(output, `VoiceRoom-${version}-Setup.pending.exe`);
  const tool = await getMakeNsisPath();
  await run(tool.path, [
    '-V2', `-DRELEASE_VERSION=${version}`, `-DRELEASE_INSTALLER=${inner}`,
    `-DRELEASE_MANIFEST=${manifest}`, `-DRELEASE_WRAPPER=${pending}`,
    path.join(__dirname, 'seeded-setup.nsi')
  ], { ...process.env, ...tool.env });
  await rename(pending, destination);
  console.log(`VoiceRoom Setup: ${destination}`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

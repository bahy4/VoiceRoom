const { spawn } = require('node:child_process');
const path = require('node:path');

function launchInstaller(file) {
  return new Promise((resolve, reject) => {
    const installer = spawn(file, ['/S', '--updated', '--force-run'], {
      cwd: path.dirname(file), detached: true, windowsHide: true, stdio: 'ignore'
    });
    installer.once('error', reject);
    installer.once('spawn', () => { installer.unref(); resolve(); });
  });
}

module.exports = { launchInstaller };

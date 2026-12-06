const { execFileSync } = require('node:child_process');
const { readFileSync, realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { join } = require('node:path');

const host = '127.0.0.1:10443';
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

// The Scrypted client can log its login response.
for (const level of ['log', 'info', 'warn', 'error', 'debug'])
  console[level] = () => {};

async function main() {
  let client;
  let failure = 'Could not read the saved camera profile or additional profile paths.';
  try {
    const [name, backup, ...paths] = process.argv.slice(2);
    if (!name || !backup || !paths.length || !paths.every(path => /^\/[\w/-]+$/.test(path)))
      throw new Error();
    const { url } = readJson(backup);
    const mainProfile = new URL(url);
    const path = mainProfile.pathname;
    if (!['rtsp:', 'rtsps:'].includes(mainProfile.protocol) || !path ||
        mainProfile.search || mainProfile.hash || !url.endsWith(path))
      throw new Error();
    // Preserve the saved authority verbatim, including an empty RTSP password.
    const authority = url.slice(0, -path.length);
    const profiles = [url, ...paths.map(path => authority + path)];

    failure = 'Could not connect to Scrypted with the saved container login.';
    const { username, token } = readJson(join(homedir(), '.scrypted', 'login.json'))[host];
    const cli = realpathSync(execFileSync('which', ['scrypted'], { encoding: 'utf8' }).trim());
    const { connectScryptedClient } = createRequire(cli)('@scrypted/client');
    client = await connectScryptedClient({
      baseUrl: `https://${host}`, pluginId: '@scrypted/core', username,
      password: token, direct: false, local: false,
    });

    failure = 'Could not find the requested camera in the Tuya plugin.';
    const camera = client.systemManager.getDeviceByName(name);
    if (camera?.pluginId !== '@scrypted/tuya' || typeof camera.putSetting !== 'function')
      throw new Error();

    failure = 'Scrypted could not verify and register the requested local profiles.';
    await camera.putSetting('add_local_rtsp_profiles', profiles);
    const settings = await camera.getSettings();
    const quality = settings.find(setting => setting.key === 'localRtspQuality');
    const resolutions = quality?.choices?.filter(choice => /^\d+×\d+$/.test(choice)) || [];
    if (resolutions.length < 2)
      throw new Error();
    process.stdout.write(`Local stream choices: Auto, ${resolutions.join(', ')}.\n`);
  } catch {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  } finally {
    client?.disconnect();
  }
}

void main();

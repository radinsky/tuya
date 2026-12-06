const { execFile, execFileSync } = require('node:child_process');
const { readFileSync, realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const host = '127.0.0.1:10443';
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const run = promisify(execFile);

// The Scrypted client can log its login response.
for (const level of ['log', 'info', 'warn', 'error', 'debug'])
  console[level] = () => {};

async function readProfiles(camera) {
  // Rebroadcast settings and stream options are refreshed independently after an import.
  await camera.getVideoStreamOptions();
  const settings = await camera.getSettings();
  const rows = settings.filter(setting => /^local_profile_status_\d+$/.test(setting.key));
  const quality = settings.find(setting => setting.key === 'localRtspQuality');
  const resolutions = quality?.choices?.filter(choice => /^\d+×\d+$/.test(choice)) || [];
  return { rows, resolutions };
}

async function probe(url) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-rtsp_transport', 'tcp', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', url,
    ], { timeout: 12000, killSignal: 'SIGKILL' });
    const { width, height } = JSON.parse(stdout).streams[0];
    return width > 0 && height > 0 ? `${width}×${height}` : 'no video';
  } catch {
    return 'no video';
  }
}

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

    failure = 'Could not read the installed Tuya plugin’s local stream settings.';
    let status = await readProfiles(camera);
    if (status.resolutions.length >= 2) {
      process.stdout.write(`Local stream choices: Auto, ${status.resolutions.join(', ')}.\n`);
      return;
    }

    failure = 'Could not finish registration through Scrypted.';
    let rejected = false;
    try {
      await camera.putSetting('add_local_rtsp_profiles', profiles);
    } catch (error) {
      const message = String(error?.message || '');
      if (message.includes('Requested Tuya video setting is unavailable')) {
        failure = 'The running Tuya build does not support profile registration.';
        throw new Error();
      }
      rejected = true;
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      status = await readProfiles(camera);
      if (status.resolutions.length >= 2) {
        process.stdout.write(`Local stream choices: Auto, ${status.resolutions.join(', ')}.\n`);
        return;
      }
      if (attempt === 0 && status.rows.length >= profiles.length)
        await camera.putSetting('verify_local_rtsp').catch(() => {});
      await delay(500);
    }

    const measured = [];
    for (const url of profiles)
      measured.push(await probe(url));
    const outcome = rejected ? 'The plugin rejected the import.' : 'The quality selector did not become available.';
    failure = `${outcome} Saved profiles: ${status.rows.length}. Direct RTSP probes: ${measured.join(', ')}.`;
    throw new Error();
  } catch {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  } finally {
    client?.disconnect();
  }
}

void main();

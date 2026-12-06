const { execFile, execFileSync } = require('node:child_process');
const { readFileSync, realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const pluginId = '@scrypted/tuya';
const host = '127.0.0.1:10443';
const streamId = 'local-rtsp';
const streamName = 'Native Local RTSP';

async function probe(url) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-rtsp_transport', 'tcp', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height', '-of', 'json', url,
  ], { timeout: 20000, killSignal: 'SIGKILL' });
  const video = JSON.parse(stdout).streams?.[0];
  if (!video?.codec_name || !(video.width > 0 && video.height > 0))
    throw new Error('No video metadata');
  return video;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function main() {
  const [name, backupPath] = process.argv.slice(2);
  if (!name || !backupPath)
    throw new Error('Usage: restore-local-rtsp.cjs <camera name> <saved profile JSON>');

  let failure = 'Could not read the saved local profile JSON. No settings changed.';
  let client;
  try {
    const saved = readJson(backupPath);
    failure = 'The saved profile has no valid direct RTSP address. No settings changed.';
    const url = new URL(saved.url);
    if (!['rtsp:', 'rtsps:'].includes(url.protocol) || !url.hostname)
      throw new Error();

    failure = 'Could not load the existing Scrypted CLI login. No settings changed.';
    const { username, token } = readJson(join(homedir(), '.scrypted', 'login.json'))[host];
    if (!username || !token)
      throw new Error();

    failure = 'Could not connect to Scrypted using the existing container login. No settings changed.';
    const cli = realpathSync(execFileSync('which', ['scrypted'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    const { connectScryptedClient } = createRequire(cli)('@scrypted/client');
    client = await connectScryptedClient({
      baseUrl: `https://${host}`, pluginId: '@scrypted/core', username,
      password: token, local: false, direct: false,
    });
    const { systemManager } = client;
    failure = 'Could not find exactly one Tuya camera with the requested name. No settings changed.';
    const matches = Object.entries(systemManager.getSystemState()).filter(([, state]) =>
      state.pluginId?.value === pluginId && state.name?.value === name
      && state.interfaces?.value?.includes('VideoCamera'));
    if (matches.length !== 1)
      throw new Error();
    const device = systemManager.getDeviceById(matches[0][0]);
    failure = 'The installed Tuya build has no native RTSP setting. No settings changed.';
    const settings = await device.getSettings();
    const slots = settings.filter(s => /^local_rtsp(?:_\d+)?$/.test(s.key) && s.group === 'Tuya Video');
    const slot = slots.find(s => s.value === saved.url) || slots.find(s => !s.value);
    if (!slot)
      throw new Error();

    failure = 'The saved camera stream did not return video at the saved resolution. No settings changed.';
    const direct = await probe(saved.url);
    if ((saved.width && saved.width !== direct.width) || (saved.height && saved.height !== direct.height))
      throw new Error();

    let changedSlot = false;
    let changedLocal = false;
    let local;
    try {
      failure = 'Scrypted did not expose the saved profile as a local stream.';
      if (slot.value !== saved.url) {
        changedSlot = true;
        await device.putSetting(slot.key, saved.url);
      }
      let rebroadcast;
      for (let attempt = 0; attempt < 12; attempt++) {
        const updated = await device.getSettings();
        local = updated.find(s => s.title === 'Local Stream' && s.choices?.includes(streamName));
        rebroadcast = updated.find(s => s.key === 'prebuffer:rtspRebroadcastUrl'
          && s.subgroup === `Stream: ${streamName}`);
        if (local && rebroadcast)
          break;
        await delay(500);
      }
      if (!local?.key || !rebroadcast?.value)
        throw new Error();

      failure = 'The native camera stream opened directly, but Scrypted could not rebroadcast that resolution.';
      const loopback = new URL(rebroadcast.value);
      if (loopback.protocol !== 'rtsp:' || !['localhost', '127.0.0.1', '[::1]'].includes(loopback.hostname))
        throw new Error();
      const actual = await probe(rebroadcast.value);
      if (actual.width < direct.width || actual.height < direct.height)
        throw new Error();

      failure = 'Could not select the verified local stream in Scrypted.';
      if (local.value !== streamName) {
        changedLocal = true;
        await device.putSetting(local.key, streamName);
      }
      const options = await device.getVideoStreamOptions();
      if (!options?.some(s => s.id === streamId && s.destinations?.includes('local')))
        throw new Error();
      process.stdout.write(`Local live stream selected and verified through Scrypted: ${actual.width}×${actual.height} ${actual.codec_name}.\n`);
    } catch {
      try {
        if (changedLocal)
          await device.putSetting(local.key, local.value || 'Default');
        if (changedSlot)
          await device.putSetting(slot.key, slot.value || '');
        failure += ' Previous settings restored.';
      } catch {
        failure += ' Could not confirm the previous settings were restored.';
      }
      throw new Error();
    }
  } catch {
    throw new Error(failure);
  } finally {
    client?.disconnect();
  }
}

// The SDK can log login results and stream addresses. Emit only controlled messages.
for (const level of ['log', 'info', 'warn', 'error', 'debug'])
  console[level] = () => {};

main().catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

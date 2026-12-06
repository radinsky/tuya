const { execFile, execFileSync } = require('node:child_process');
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { readFileSync, realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { homedir, networkInterfaces } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const service = '_rtsp._tcp.local';
// Public Tuya discovery framing, as documented by TinyTuya. This is not a device key.
const broadcastKey = createHash('md5').update('yGAdlopoPVldABfn').digest();

function decodeAnnouncement(packet) {
  try {
    const prefix = packet.readUInt32BE(0);
    let payload;
    if (prefix === 0x6699) {
      const end = 18 + packet.readUInt32BE(14);
      if (end + 4 !== packet.length || packet.readUInt32BE(end) !== 0x9966 || end < 46)
        return;
      const decrypt = createDecipheriv('aes-128-gcm', broadcastKey, packet.subarray(18, 30));
      decrypt.setAAD(packet.subarray(4, 18));
      decrypt.setAuthTag(packet.subarray(end - 16, end));
      payload = Buffer.concat([decrypt.update(packet.subarray(30, end - 16)), decrypt.final()]);
      if (payload[0] !== 0x7b && payload[4] === 0x7b)
        payload = payload.subarray(4);
    } else {
      payload = packet;
      if (prefix === 0x55aa) {
        const end = 16 + packet.readUInt32BE(12);
        if (end !== packet.length || packet.readUInt32BE(end - 4) !== 0xaa55 || end < 28)
          return;
        payload = packet.subarray(20, end - 8);
      }
      if (payload[0] !== 0x7b) {
        const decrypt = createDecipheriv('aes-128-ecb', broadcastKey, null);
        payload = Buffer.concat([decrypt.update(payload), decrypt.final()]);
      }
    }
    return JSON.parse(payload.toString('utf8').replace(/\0+$/, ''));
  } catch {
    // Ignore unrelated UDP traffic and incomplete discovery packets.
  }
}

function tuyaQuery(address) {
  const payload = Buffer.from(JSON.stringify({ from: 'app', ip: address }));
  const header = Buffer.alloc(18);
  header.writeUInt32BE(0x6699);
  header.writeUInt32BE(0x25, 10);
  header.writeUInt32BE(payload.length + 28, 14);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-128-gcm', broadcastKey, iv);
  cipher.setAAD(header.subarray(4));
  return Buffer.concat([header, iv, cipher.update(payload), cipher.final(), cipher.getAuthTag(),
    Buffer.from([0, 0, 0x99, 0x66])]);
}

function dnsQuery(name, type) {
  const header = Buffer.alloc(12);
  randomBytes(2).copy(header);
  header.writeUInt16BE(1, 4);
  const labels = name.split('.').map(label => {
    const data = Buffer.from(label);
    if (!data.length || data.length > 63) throw new Error('Invalid DNS label');
    return Buffer.concat([Buffer.from([data.length]), data]);
  });
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, type, 0, 1])]);
}

function dnsName(packet, start, depth = 0) {
  if (depth >= 16) throw new Error('Invalid DNS name');
  let offset = start;
  const labels = [];
  while (offset < packet.length) {
    const length = packet.readUInt8(offset++);
    if (!length) return { name: labels.join('.'), next: offset };
    if ((length & 0xc0) === 0xc0) {
      const pointer = ((length & 0x3f) << 8) | packet.readUInt8(offset++);
      const tail = dnsName(packet, pointer, depth + 1).name;
      if (tail) labels.push(tail);
      return { name: labels.join('.'), next: offset };
    }
    if (length > 63 || offset + length > packet.length) throw new Error('Invalid DNS label');
    labels.push(packet.toString('utf8', offset, offset + length));
    offset += length;
  }
  throw new Error('Incomplete DNS name');
}

function dnsRecords(packet) {
  const records = [];
  try {
    if (!(packet.readUInt16BE(2) & 0x8000)) return records;
    let offset = 12;
    const questions = packet.readUInt16BE(4);
    const count = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
    for (let i = 0; i < questions; i++) offset = dnsName(packet, offset).next + 4;
    for (let i = 0; i < count; i++) {
      const { name, next } = dnsName(packet, offset);
      const type = packet.readUInt16BE(next);
      const start = next + 10;
      offset = start + packet.readUInt16BE(next + 8);
      if (offset > packet.length) throw new Error('Incomplete DNS record');
      if (type === 12 && name.toLowerCase() === service) {
        const instance = dnsName(packet, start).name;
        if (instance.toLowerCase().endsWith('.' + service))
          records.push({ instance });
      } else if (type === 33 && name.toLowerCase().endsWith('.' + service) && offset >= start + 7) {
        records.push({ instance: name, port: packet.readUInt16BE(start + 4), target: dnsName(packet, start + 6).name });
      } else if (type === 16 && name.toLowerCase().endsWith('.' + service)) {
        const paths = [];
        const fields = [];
        for (let pos = start; pos < offset;) {
          const length = packet.readUInt8(pos++);
          if (pos + length > offset) throw new Error('Incomplete DNS TXT record');
          const entry = packet.toString('utf8', pos, pos + length);
          pos += length;
          const field = /^([a-zA-Z][a-zA-Z0-9_-]{0,30})=/.exec(entry)?.[1];
          if (field) fields.push(field);
          const path = /^(?:path|rtsp_path)=(\/[a-zA-Z0-9._~/%-]*)$/i.exec(entry)?.[1];
          if (path && !path.startsWith('//')) paths.push(path);
        }
        records.push({ instance: name, paths, fields });
      }
    }
    return records;
  } catch {
    return [];
  }
}

function collectProfiles(services, address) {
  const matching = services.get(address) || new Map();
  const urls = new Set();
  for (const { port, paths } of matching.values()) {
    if (!port || !paths) continue;
    for (const path of paths)
      urls.add(`rtsp://${address}:${port}${path}`);
  }
  return { services: matching.size, urls: [...urls] };
}

function bind(port, address, receive) {
  return new Promise((resolve, reject) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.once('error', reject);
    socket.on('message', receive);
    socket.bind(port, address, () => {
      socket.removeListener('error', reject);
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

async function discover(deviceId, milliseconds = 22000, { serial, knownIds = [], mdnsInterface } = {}) {
  const addresses = new Map();
  const services = new Map();
  const sockets = [];
  const announcedIds = new Set();
  const pairedSeen = new Set();
  const cameraIds = new Set([deviceId, serial].filter(Boolean));
  const interfaces = Object.values(networkInterfaces()).flat()
    .filter(entry => entry && entry.family === 'IPv4' && !entry.internal
      && (!mdnsInterface || entry.address === mdnsInterface));
  if (!interfaces.length && mdnsInterface) throw new Error('Selected LAN interface not available');
  const segment = mdnsInterface ? interfaces[0] : undefined;
  const mask = segment?.netmask.split('.').map(Number);
  const network = segment?.address.split('.').map((part, index) => Number(part) & mask[index]);
  const diagnostics = {
    networks: interfaces.map(({ cidr, address }) => cidr || address),
    listeners: [],
    tuyaSent: 0,
    tuyaDatagrams: 0,
    tuyaReceived: 0,
    matchedCamera: 0,
    missingAddress: 0,
    differentAddress: 0,
    mdnsSent: 0,
    mdnsResponses: 0,
  };
  const pairedIds = new Set(knownIds);

  function tuyaMessage(packet, remote) {
    diagnostics.tuyaDatagrams++;
    const data = decodeAnnouncement(packet);
    const ids = [data?.gwId, data?.devId, data?.uuid].filter(id => typeof id === 'string' && id.length);
    if (!ids.length || data?.from === 'app') return;
    diagnostics.tuyaReceived++;
    announcedIds.add(ids[0]);
    for (const id of ids) {
      if (pairedIds.has(id)) pairedSeen.add(id);
    }
    if (!ids.some(id => cameraIds.has(id))) return;
    diagnostics.matchedCamera++;
    if (!data.ip) {
      diagnostics.missingAddress++;
    } else if (data.ip !== remote.address) {
      diagnostics.differentAddress++;
    } else {
      const metadata = Object.keys(data).some(key => /rtsp|profile|stream/i.test(key));
      addresses.set(remote.address, addresses.get(remote.address) || metadata);
    }
  }

  function mdnsMessage(socket, packet, remote) {
    if (network && !remote.address.split('.').every((part, index) => (Number(part) & mask[index]) === network[index]))
      return;
    if (packet.length >= 12 && (packet.readUInt16BE(2) & 0x8000))
      diagnostics.mdnsResponses++;
    const records = dnsRecords(packet);
    if (!records.length) return;
    const peers = services.get(remote.address) || new Map();
    services.set(remote.address, peers);
    for (const record of records) {
      const key = record.instance.toLowerCase();
      const previous = peers.get(key);
      peers.set(key, { ...previous, ...record });
      if (!previous && (mdnsInterface || addresses.has(remote.address))) {
        queryDetails(socket, remote.address, record);
      }
    }
  }

  function queryDetails(socket, address, record) {
    try {
      if (!record.port) socket.send(dnsQuery(record.instance, 33), 5353, address, () => {});
      if (!record.paths) socket.send(dnsQuery(record.instance, 16), 5353, address, () => {});
    } catch {
      // An instance containing escaped DNS labels may need to be resolved by its additional records.
    }
  }

  try {
    if (!mdnsInterface) {
      await Promise.all([6666, 6667, 7000].map(async port => {
        try {
          sockets.push(await bind(port, '0.0.0.0', tuyaMessage));
          diagnostics.listeners.push(`${port} open`);
        } catch {
          diagnostics.listeners.push(`${port} unavailable`);
        }
      }));
    }
    const queries = [];
    try {
      const multicast = await bind(5353, '0.0.0.0', (packet, remote) => mdnsMessage(multicast, packet, remote));
      sockets.push(multicast);
      for (const { address } of interfaces) {
        try { multicast.addMembership('224.0.0.251', address); } catch {}
      }
      diagnostics.listeners.push('5353 open');
    } catch {
      diagnostics.listeners.push('5353 unavailable');
    }
    await Promise.allSettled(interfaces.map(async ({ address, netmask }) => {
      const broadcast = address.split('.').map((value, index) =>
        Number(value) | (255 ^ Number(netmask.split('.')[index]))).join('.');
      const socket = await bind(0, address, (packet, remote) => {
        if (remote.port === 5353) mdnsMessage(socket, packet, remote);
        else if (!mdnsInterface) tuyaMessage(packet, remote);
      });
      sockets.push(socket);
      if (!mdnsInterface) socket.setBroadcast(true);
      let multicast = true;
      try {
        socket.setMulticastInterface(address);
      } catch {
        multicast = false;
      }
      const tuya = mdnsInterface ? undefined : tuyaQuery(address);
      const mdns = dnsQuery(service, 12);
      queries.push(() => {
        if (tuya) {
          socket.send(tuya, 7000, broadcast, error => {
            if (!error) diagnostics.tuyaSent++;
          });
        }
        if (multicast) {
          socket.send(mdns, 5353, '224.0.0.251', error => {
            if (!error) diagnostics.mdnsSent++;
          });
        }
        for (const peerAddress of (mdnsInterface ? services : addresses).keys()) {
          for (const record of services.get(peerAddress)?.values() || [])
            queryDetails(socket, peerAddress, record);
        }
      });
    }));
    if (!sockets.length) throw new Error('No discovery sockets available');
    const query = () => queries.forEach(send => send());
    query();
    const interval = setInterval(query, 4000);
    try {
      await delay(milliseconds);
    } finally {
      clearInterval(interval);
    }
    return { addresses, services, diagnostics, announced: announcedIds.size, pairedSeen: pairedSeen.size };
  } finally {
    sockets.forEach(socket => socket.close());
  }
}

async function measure(url) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp',
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', url],
    { timeout: 8000, killSignal: 'SIGKILL' });
    const { width, height } = JSON.parse(stdout).streams[0];
    if (width > 0 && height > 0) return `${width}×${height}`;
  } catch (error) {
    return /(?:^|\D)401(?:\D|$)|Unauthorized/i.test(error.stderr || '') ? 'authentication required' : 'no video received';
  }
  return 'no video received';
}

async function reportRtspAdvertisements(address, print) {
  const { services, diagnostics } = await discover(undefined, 9000, { mdnsInterface: address });
  print(`RTSP mDNS on ${address}: ${diagnostics.mdnsSent} queries, ${services.size} answering sources.`);
  for (const [source, instances] of services) {
    for (const { instance, target, port, paths = [], fields = [] } of instances.values()) {
      const label = instance.slice(0, -service.length - 1).replace(/[^a-zA-Z0-9 ._-]/g, '_');
      const hostname = target?.replace(/[^a-zA-Z0-9._-]/g, '_') || 'none';
      const keys = [...new Set(fields)].join(', ') || 'none';
      print(`Responder ${source} | Service ${label} | Target ${hostname} | Port ${port || 'none'} | Path count ${paths.length} | TXT keys ${keys}`);
    }
  }
}

async function main() {
  const print = message => process.stdout.write(message + '\n');
  if (process.argv[2] === '--mdns-only') {
    if (!process.argv[3]) {
      print('The mDNS-only check requires the container LAN interface address.');
      process.exitCode = 1;
      return;
    }
    try {
      await reportRtspAdvertisements(process.argv[3], print);
    } catch {
      print('Could not browse RTSP advertisements on the selected container interface.');
      process.exitCode = 1;
    }
    return;
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug'])
    console[level] = () => {};
  const name = process.argv[2];
  const host = '127.0.0.1:10443';
  let client;
  let failure = 'Could not use the saved Scrypted CLI login.';
  try {
    const { username, token } = JSON.parse(readFileSync(join(homedir(), '.scrypted', 'login.json'), 'utf8'))[host];
    const cli = realpathSync(execFileSync('which', ['scrypted'], { encoding: 'utf8' }).trim());
    const { connectScryptedClient } = createRequire(cli)('@scrypted/client');
    client = await connectScryptedClient({
      baseUrl: `https://${host}`, pluginId: '@scrypted/core', username,
      password: token, direct: false, local: false,
    });
    failure = 'Could not identify one Tuya camera by that name.';
    const devices = Object.values(client.systemManager.getSystemState())
      .filter(state => state.pluginId?.value === '@scrypted/tuya');
    const matches = devices.filter(state => state.name?.value === name && state.interfaces?.value?.includes('VideoCamera'));
    const id = matches[0]?.nativeId?.value;
    if (matches.length !== 1 || typeof id !== 'string' || !id) throw new Error();
    const serial = matches[0]?.info?.value?.serialNumber;
    const knownIds = devices.flatMap(device => [device.nativeId?.value, device.info?.value?.serialNumber]).filter(Boolean);
    client.disconnect();
    client = undefined;

    failure = 'Could not listen for local discovery on this container’s network.';
    const result = await discover(id, undefined, { serial, knownIds });
    const { addresses, services, diagnostics: stats } = result;
    print(`Container IPv4: ${stats.networks.join(', ') || 'no non-loopback interface'}.`);
    print(`UDP listeners: ${stats.listeners.sort().join(', ')}.`);
    print(`Tuya: ${stats.tuyaSent} requests sent, ${stats.tuyaDatagrams} datagrams received, ${stats.tuyaReceived} decoded device announcements.`);
    print(`LAN identities: ${result.announced} distinct announcements, ${result.pairedSeen} known Tuya identifiers seen.`);
    print(`Studio identity matches: ${stats.matchedCamera}. Missing advertised IP: ${stats.missingAddress}. Sender/IP disagreement: ${stats.differentAddress}.`);
    print(`mDNS: ${stats.mdnsSent} RTSP queries sent, ${stats.mdnsResponses} replies received, ${services.size} sources advertising RTSP.`);
    if (addresses.size !== 1) {
      print(`Tuya LAN identity: ${addresses.size ? 'multiple addresses claimed the device ID' : 'no matching announcement received'}.`);
      return;
    }
    const [[address, streamMetadata]] = addresses;
    const advertised = collectProfiles(services, address);
    print(`Camera IP matched by Tuya device ID: ${address}.`);
    print(`Tuya announcement included video-related fields: ${streamMetadata ? 'yes' : 'no'}.`);
    print(`RTSP mDNS advertisements: ${advertised.services}. Explicit profile paths: ${advertised.urls.length}.`);
    for (const [index, url] of advertised.urls.slice(0, 4).entries())
      print(`Advertised profile ${index + 1}: ${await measure(url)}.`);
  } catch {
    print(failure);
    process.exitCode = 1;
  } finally {
    client?.disconnect();
  }
}

module.exports = { collectProfiles, decodeAnnouncement, discover, dnsRecords, measure, reportRtspAdvertisements, tuyaQuery };
if (require.main === module) void main();

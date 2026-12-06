import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { TuyaDevice } from "./const";
import { LocalStream, verifyLocalStreams } from "./local-rtsp";

export interface ModelTestStream extends LocalStream {
  id: string;
  name: string;
}

export interface ModelStreamTest {
  status: string;
  streams: ModelTestStream[];
}

const profiles = [
  { id: "clean-local-main", name: "Main", path: "/profile0" },
  { id: "clean-local-sub", name: "Substream", path: "/profile1" },
];

function ipv4Number(address: string): number {
  return address.split(".").reduce((number, octet) => (number << 8) | Number(octet), 0);
}

function getLanAddress(device: TuyaDevice): string | undefined {
  const { lanIp, lan_ip, localIp, local_ip } = device as TuyaDevice & {
    lanIp?: string;
    lan_ip?: string;
    localIp?: string;
    local_ip?: string;
  };
  const interfaces = Object.values(networkInterfaces()).flatMap(entries => entries || [])
    .filter(iface => iface.family === "IPv4" && !iface.internal);
  return [lanIp, lan_ip, localIp, local_ip, device.ip].find(address => {
    if (typeof address !== "string" || !isIPv4(address)) return false;
    const [first, second] = address.split(".").map(Number);
    const privateAddress = first === 10 || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168);
    if (!privateAddress || interfaces.some(iface => iface.address === address)) return false;
    return interfaces.some(iface => {
      const mask = ipv4Number(iface.netmask);
      const network = ipv4Number(iface.address) & mask;
      const candidate = ipv4Number(address);
      return (candidate & mask) === network && candidate !== network && candidate !== (network | ~mask);
    });
  });
}

export async function testModelStreams(device: TuyaDevice, ffmpeg: string): Promise<ModelStreamTest> {
  // The test button already scopes this probe to the camera selected by the user.
  const modelLabels = [device.model, device.product_name].flatMap(label => {
    if (typeof label !== "string" || !label.trim()) return [];
    return [label.trim()];
  });
  const model = [...new Set(modelLabels)].join(" / ");
  const identity = model ? `Smart Life reports ${model}.` : "Smart Life supplied no model label.";

  const address = getLanAddress(device);
  if (!address)
    return { status: `${identity} The live Tuya account response supplied no camera IP on a local subnet.`, streams: [] };

  const candidates = profiles.map(profile => ({ ...profile, url: `rtsp://${address}:8554${profile.path}` }));
  const failures = new Map<string, string>();
  const verified = await verifyLocalStreams(ffmpeg, candidates.map(profile => profile.url),
    (url, reason) => failures.set(url, reason));
  const streams = candidates.flatMap(({ id, name, url }) => {
    const stream = verified.find(stream => stream.url === url);
    return stream ? [{ ...stream, id, name }] : [];
  });
  const status = candidates.map(({ name, url }) => {
    const result = verified.some(stream => stream.url === url) ? "playable" : failures.get(url);
    return `${name} — ${result || "no decoded video"}`;
  }).join(". ");
  return { status: `${identity} ${status}`, streams };
}

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export interface HlsProfile {
  program: number;
  width: number;
  height: number;
}

export function profileLabel(profile: Pick<HlsProfile, "width" | "height">): string {
  return `${profile.width}×${profile.height}`;
}

export async function readHlsProfiles(url: string): Promise<HlsProfile[]> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body)
    throw new Error(`Tuya HLS playlist returned HTTP ${response.status}`);

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > 256 * 1024)
        throw new Error("Tuya HLS playlist exceeded the size limit");
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!text.startsWith("#EXTM3U"))
    throw new Error("Tuya returned an invalid HLS playlist");

  // FFmpeg numbers HLS programs in master playlist order. Keep that index even
  // when a variant omits its resolution, so later programs still map correctly.
  return text.split(/\r?\n/)
    .filter(line => line.startsWith("#EXT-X-STREAM-INF:"))
    .flatMap((line, program) => {
      const match = /(?:^|,)\s*RESOLUTION=(\d+)x(\d+)(?:,|$)/i.exec(line.slice("#EXT-X-STREAM-INF:".length));
      return match
        ? [{ program, width: Number(match[1]), height: Number(match[2]) }]
        : [];
    });
}

// The AAC in MPEG-TS HLS can lack the global headers the RTSP muxer needs.
// Feed Scrypted a Matroska stream with AAC headers and the original video.
export async function normalizeHls(ffmpeg: string, input: string, profile?: HlsProfile): Promise<{
  url: string;
  resolution?: string;
}> {
  const path = "/" + randomUUID();
  const args = [
    "-hide_banner", "-nostdin", "-nostats",
    "-protocol_whitelist", "http,https,tcp,tls,crypto",
    "-i", input,
    ...(profile ? ["-map", `0:p:${profile.program}:v:0`, "-map", `0:p:${profile.program}:a:0?`] : []),
    "-c:v", "copy", "-c:a", "aac",
    "-sn", "-dn", "-f", "matroska", "-cluster_time_limit", "250", "-flush_packets", "1", "pipe:1",
  ];

  const child = spawn(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
  const media = new PassThrough({ highWaterMark: 64 * 1024 });
  child.stdout.pipe(media);
  let formatDetails = "";
  let reportResolution: (resolution: string) => void;
  const outputResolution = new Promise<string>(resolve => { reportResolution = resolve; });
  let resolution: string | undefined;
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    // Keep only the output dimensions. FFmpeg's diagnostics may include signed URLs.
    if (resolution) return;
    formatDetails = (formatDetails + chunk).slice(-16384);
    const output = formatDetails.lastIndexOf("Output #0, matroska");
    const match = output < 0 ? undefined
      : /Video:[^\r\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(formatDetails.slice(output));
    if (match) {
      resolution = profileLabel({ width: Number(match[1]), height: Number(match[2]) });
      reportResolution(resolution);
    }
  });

  let claimed = false;
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== path || claimed) {
      response.writeHead(404).end();
      return;
    }
    claimed = true;
    clearTimeout(idle);
    server.close();
    response.writeHead(200, { "Content-Type": "video/x-matroska", "Cache-Control": "no-store" });
    response.on("close", dispose);
    media.pipe(response);
  });
  const dispose = () => {
    clearTimeout(idle);
    server.close();
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    media.destroy();
  };
  const idle = setTimeout(dispose, 40000).unref();

  child.on("error", () => media.destroy(new Error("Could not start FFmpeg for Tuya Cloud HLS")));
  child.on("close", code => {
    if (code && !claimed)
      media.destroy(new Error(`FFmpeg could not open Tuya Cloud HLS (exit ${code})`));
  });
  media.on("error", dispose);
  server.on("error", dispose);

  try {
    await once(media, "readable", { signal: AbortSignal.timeout(20000) });
    if (!media.readableLength)
      throw new Error("Tuya Cloud HLS produced no video");
    server.listen(0, "127.0.0.1").unref();
    await once(server, "listening", { signal: AbortSignal.timeout(2000) });
    resolution ??= await Promise.race([outputResolution, delay<undefined>(250)]);
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, resolution };
  } catch (error) {
    dispose();
    if (error instanceof Error && error.name === "AbortError")
      throw new Error("Timed out waiting for Tuya Cloud HLS video");
    throw error;
  }
}

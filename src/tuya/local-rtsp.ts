import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface LocalStream {
  url: string;
  width: number;
  height: number;
}

export function localQuality(stream: LocalStream): string {
  return `${stream.width}×${stream.height}`;
}

export function validateLocalRtspUrl(value: string): string {
  const url = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Enter a direct camera RTSP or RTSPS URL");
  }
  if (!["rtsp:", "rtsps:"].includes(parsed.protocol) || !parsed.hostname ||
      ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
    throw new Error("Enter a direct camera RTSP or RTSPS URL");
  // Use the original URL to preserve a deliberately empty RTSP password.
  return url;
}

export async function verifyLocalStreams(
  ffmpeg: string,
  urls: string[],
  onFailure?: (url: string, reason: string) => void,
): Promise<LocalStream[]> {
  const verified: LocalStream[] = [];
  // Some cameras serve only one client during startup. Finish each probe before
  // opening the next URL and keep an unreachable profile out of the selector.
  for (const url of urls) {
    try {
      const { stdout, stderr } = await run(ffmpeg, [
        "-hide_banner", "-nostdin", "-nostats", "-progress", "pipe:1",
        "-rtsp_transport", "tcp", "-i", url,
        "-an", "-sn", "-dn", "-frames:v", "1", "-f", "null", "-",
      ], { timeout: 8000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
      const output = stderr.lastIndexOf("Output #0, null");
      const dimensions = output < 0 ? null
        : /Video:[^\r\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(stderr.slice(output));
      if (dimensions && /^frame=[1-9][0-9]*\s*$/m.test(stdout)) {
        verified.push({ url, width: Number(dimensions[1]), height: Number(dimensions[2]) });
      } else {
        onFailure?.(url, "no decoded video");
      }
    } catch (error) {
      // FFmpeg errors may contain credentials from the configured URL.
      const { stderr, killed, code } = error as { stderr?: string; killed?: boolean; code?: string };
      const reason = /\b401 Unauthorized\b/i.test(stderr || "") ? "authentication required"
        : killed ? "timed out"
        : code === "ENOENT" ? "FFmpeg unavailable" : "no decoded video";
      onFailure?.(url, reason);
    }
  }
  return verified.sort((a, b) => b.width * b.height - a.width * a.height);
}

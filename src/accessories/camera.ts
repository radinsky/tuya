import sdk, {
  ScryptedDeviceBase,
  VideoCamera,
  MotionSensor,
  BinarySensor,
  MediaObject,
  MediaStreamOptions,
  MediaStreamUrl,
  ScryptedMimeTypes,
  ResponseMediaStreamOptions,
  OnOff,
  DeviceProvider,
  Online,
  Logger,
  Intercom,
  ScryptedNativeId,
  Device,
  ScryptedDeviceType,
  ScryptedInterface,
  Buttons,
  PressButtons,
  PanTiltZoom,
  PanTiltZoomCommand,
  PanTiltZoomMovement,
  Setting,
  Settings,
  SettingValue,
} from "@scrypted/sdk";
import { TuyaAccessory } from "./accessory";
import { TuyaDeviceStatus } from "../tuya/const";
import { HlsProfile, normalizeHls, profileLabel, readHlsProfiles } from "../tuya/hls";

const CLOUD_HLS: ResponseMediaStreamOptions = {
  id: "cloud-hls",
  name: "Cloud HLS",
  container: "matroska",
  source: "cloud",
  tool: "ffmpeg",
};
const CLOUD_AUTO: ResponseMediaStreamOptions = { ...CLOUD_HLS, id: "cloud-auto", name: "Cloud Auto" };
const NATIVE_RTSP: ResponseMediaStreamOptions = {
  id: "local-rtsp",
  name: "Native Local RTSP",
  container: "rtsp",
  source: "local",
  tool: "ffmpeg",
};
// Preserve the URL configured by the earlier local test build.
const LOCAL_RTSP_KEY = "studio_tuya_controls_v1_local_rtsp";
const HLS_QUALITY_KEY = "hlsQuality";
const CLOUD_RTSP: ResponseMediaStreamOptions = {
  id: "cloud-rtsp",
  name: "Cloud RTSP",
  container: "rtsp",
  video: { codec: "h264" },
  audio: { codec: "pcm_ulaw" },
  source: "cloud",
  tool: "ffmpeg",
};

// TODO: Allow setting motion info based on dp name?
const SCHEMA_CODE = {
  MOTION_ON: ['motion_switch', 'pir_sensitivity', 'motion_sensitivity'],
  MOTION_DETECT: ['movement_detect_pic'],
  // Indicates that this is possibly a doorbell
  DOORBELL: ['doorbell_ring_exist'],
  // Notifies when a doorbell ring occurs.
  DOORBELL_RING: ['doorbell_pic'],
  // Notifies when a doorbell ring or motion occurs.
  ALARM_MESSAGE: ['alarm_message'],
  LIGHT_ON: ['floodlight_switch'],
  LIGHT_BRIGHT: ['floodlight_lightness'],
  INDICATOR: ["basic_indicator"],
  PRIVACY: "basic_private",
  PTZ_CONTROL: "ptz_control",
  PTZ_STOP: "ptz_stop"
};

// Tuya's standard ptz_control values, indexed by tilt and pan signs.
const PTZ_DIRECTIONS = [
  ["5", "4", "3"],
  ["6", undefined, "2"],
  ["7", "0", "1"],
];

export class TuyaCamera extends TuyaAccessory implements DeviceProvider, VideoCamera, BinarySensor, MotionSensor, OnOff, Buttons, PressButtons, PanTiltZoom, Settings {
  private lightAccessory: ScryptedDeviceBase | undefined;
  private privacyAccessory: ScryptedDeviceBase | undefined;
  private privacyRegistration: Promise<void> | undefined;
  private ptzQueue: Promise<void> = Promise.resolve();
  private hlsProfiles: HlsProfile[] | undefined;
  private lastCloudStream: string | undefined;

  private get localRtspUrl() {
    return this.storage.getItem(LOCAL_RTSP_KEY);
  }

  private get hlsQualities() {
    return [...new Set(this.hlsProfiles?.map(profileLabel))];
  }

  private writableSchema(code: string) {
    return this.tuyaDevice.schema.find(s => s.code === code && (s.mode === "rw" || s.mode === "w"));
  }

  private get privacySupported() {
    const schema = this.writableSchema(SCHEMA_CODE.PRIVACY);
    return schema?.type === "Boolean";
  }

  private get lightButtonsSupported() {
    return this.writableSchema(SCHEMA_CODE.LIGHT_ON[0])?.type === "Boolean";
  }

  private get ptzDirections(): string[] {
    const direction = this.writableSchema(SCHEMA_CODE.PTZ_CONTROL);
    const stop = this.writableSchema(SCHEMA_CODE.PTZ_STOP);
    if (direction?.type !== "Enum" || stop?.type !== "Boolean") return [];
    return Array.isArray(direction.specs?.range) ? direction.specs.range : [];
  }

  private get panSupported() {
    const directions = this.ptzDirections;
    return directions.includes("2") && directions.includes("6");
  }

  private get tiltSupported() {
    const directions = this.ptzDirections;
    return directions.includes("0") && directions.includes("4");
  }

  private async sendCameraCommand(code: string, value: TuyaDeviceStatus["value"]) {
    if (!this.writableSchema(code)) throw new Error(`Unsupported camera command: ${code}`);
    if (!await this.plugin.api?.sendCommands(this.tuyaDevice.id, [{ code, value }]))
      throw new Error(`Tuya rejected camera command: ${code}`);
  }

  async pressButton(button: string): Promise<void> {
    switch (button) {
      case "Enable Privacy":
      case "Disable Privacy":
        if (!this.privacySupported) break;
        return this.sendCameraCommand(SCHEMA_CODE.PRIVACY, button === "Enable Privacy");
      case "Camera Light On":
      case "Camera Light Off":
        if (!this.lightButtonsSupported) break;
        return this.sendCameraCommand(SCHEMA_CODE.LIGHT_ON[0], button === "Camera Light On");
    }
    throw new Error(`Unsupported camera button: ${button}`);
  }

  async ptzCommand(command: PanTiltZoomCommand): Promise<void> {
    if (command.movement && command.movement !== PanTiltZoomMovement.Relative &&
        command.movement !== PanTiltZoomMovement.Continuous)
      throw new Error("Unsupported PTZ movement type");
    const { pan = 0, tilt = 0, zoom = 0, preset, timeout = 250 } = command;
    if (zoom !== 0 || preset !== undefined || !Number.isFinite(pan) || !Number.isFinite(tilt))
      throw new Error("Unsupported PTZ command");
    if (!this.panSupported && !this.tiltSupported) throw new Error("PTZ is unavailable");
    const direction = PTZ_DIRECTIONS[Math.sign(tilt) + 1][Math.sign(pan) + 1];
    if (direction && !this.ptzDirections.includes(direction))
      throw new Error("Unsupported PTZ direction");
    // Serialize bounded movement pulses so an earlier stop cannot cancel a later move.
    const duration = Number.isFinite(timeout) ? Math.max(0, Math.min(1000, timeout)) : 250;
    const task = this.ptzQueue.then(async () => {
      if (!direction) return this.sendCameraCommand(SCHEMA_CODE.PTZ_STOP, true);
      try {
        await this.sendCameraCommand(SCHEMA_CODE.PTZ_CONTROL, direction);
        await new Promise<void>(resolve => setTimeout(resolve, duration));
      } finally {
        await this.sendCameraCommand(SCHEMA_CODE.PTZ_STOP, true);
      }
    });
    this.ptzQueue = task.catch(() => {});
    await task;
  }

  get deviceSpecs(): Device {
    const indicatorSchema = !!this.getSchema(...SCHEMA_CODE.INDICATOR);
    const motionSchema = !!this.getSchema(...SCHEMA_CODE.MOTION_ON);
    const doorbellSchema = !!this.getSchema(...SCHEMA_CODE.DOORBELL) && !!this.getSchema(...SCHEMA_CODE.ALARM_MESSAGE, ...SCHEMA_CODE.DOORBELL_RING);

    return {
      ...super.deviceSpecs,
      type: doorbellSchema ? ScryptedDeviceType.Doorbell : ScryptedDeviceType.Camera,
      interfaces: [
        ...super.deviceSpecs.interfaces,
        ScryptedInterface.VideoCamera,
        ScryptedInterface.DeviceProvider,
        ScryptedInterface.Settings,
        indicatorSchema ? ScryptedInterface.OnOff : null,
        motionSchema ? ScryptedInterface.MotionSensor : null,
        doorbellSchema ? ScryptedInterface.BinarySensor : null,
        this.panSupported || this.tiltSupported ? ScryptedInterface.PanTiltZoom : null,
        this.privacySupported || this.lightButtonsSupported ? ScryptedInterface.Buttons : null,
        this.privacySupported || this.lightButtonsSupported ? ScryptedInterface.PressButtons : null,
      ]
      .filter((p): p is ScryptedInterface => !!p)
    }
  }

  async getDevice(nativeId: ScryptedNativeId) {
    if (nativeId === this.nativeId + "-light") {
      return this.lightAccessory;
    } else if (nativeId === this.nativeId + "-privacy") {
      return this.privacyAccessory;
    } else {
      throw new Error("Camera accessory not found")
    }
  }

  async releaseDevice(id: string, nativeId: ScryptedNativeId): Promise<void> { }

  // OnOff Status Indicator
  async turnOff(): Promise<void> {
    const indicatorSchema = this.getSchema(...SCHEMA_CODE.INDICATOR);
    if (!indicatorSchema || indicatorSchema.mode == "r") return;
    await this.sendCommands({ code: indicatorSchema.code, value: false })
  }

  async turnOn(): Promise<void> {
    const indicatorSchema = this.getSchema(...SCHEMA_CODE.INDICATOR);
    if (!indicatorSchema || indicatorSchema.mode == "r") return;
    await this.sendCommands({ code: indicatorSchema.code, value: true })
  }

  async getSettings(): Promise<Setting[]> {
    const group = "Tuya Video";
    const settings: Setting[] = [{
      key: "local_rtsp",
      group,
      title: "Native Local RTSP URL",
      description: "Optional direct camera URL. Adds a Native Local RTSP stream.",
      type: "password",
      value: this.localRtspUrl || "",
    }];
    const api = this.plugin.api;
    if (api && "getHLS" in api) {
      const qualities = this.hlsQualities;
      settings.push({
        group,
        title: "Cloud HLS profiles",
        readonly: true,
        value: qualities.length ? qualities.join(", ")
          : this.hlsProfiles ? "Playlist lists no separate quality variants" : "Available after opening Cloud Auto or Cloud HLS",
      });
      if (qualities.length > 1) {
        const preferred = this.storage.getItem(HLS_QUALITY_KEY);
        settings.push({
          key: HLS_QUALITY_KEY,
          group,
          title: "Cloud HLS quality",
          choices: ["Auto", ...qualities],
          value: preferred && qualities.includes(preferred) ? preferred : "Auto",
        });
      }
      if (this.lastCloudStream) {
        settings.push({
          group,
          title: "Last cloud stream opened",
          readonly: true,
          value: this.lastCloudStream,
        });
      }
    }
    return settings;
  }

  async putSetting(key: string, value: SettingValue): Promise<void> {
    if (key === "local_rtsp") {
      if (value != null && typeof value !== "string")
        throw new Error("Enter a direct camera RTSP URL");
      const url = value?.trim();
      if (url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error("Enter a direct camera RTSP or RTSPS URL");
        }
        if (!["rtsp:", "rtsps:"].includes(parsed.protocol) || !parsed.hostname ||
            ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
          throw new Error("Enter a direct camera RTSP or RTSPS URL");
        this.storage.setItem(LOCAL_RTSP_KEY, url);
      } else {
        this.storage.removeItem(LOCAL_RTSP_KEY);
      }
    } else if (key === HLS_QUALITY_KEY && typeof value === "string" &&
        (value === "Auto" || this.hlsQualities.includes(value))) {
      this.storage.setItem(HLS_QUALITY_KEY, value);
    } else {
      throw new Error("Requested Tuya video setting is unavailable");
    }
    await this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    await this.onDeviceEvent(ScryptedInterface.VideoCamera, undefined);
  }

  private createStream(url: string, options: ResponseMediaStreamOptions): Promise<MediaObject> {
    return this.createMediaObject({
      url,
      container: options.container,
      mediaStreamOptions: structuredClone(options),
    } satisfies MediaStreamUrl, ScryptedMimeTypes.MediaStreamUrl);
  }

  private async openHls(streamOptions: ResponseMediaStreamOptions): Promise<MediaObject> {
    const api = this.plugin.api;
    if (!api || !("getHLS" in api))
      throw new Error("Tuya Cloud HLS requires Smart Life login");
    const { url } = await api.getHLS(this.tuyaDevice.id);
    let manifest: URL;
    try {
      manifest = new URL(url);
    } catch {
      throw new Error("Tuya Cloud HLS did not supply a valid playlist URL");
    }
    if (!["http:", "https:"].includes(manifest.protocol))
      throw new Error("Tuya Cloud HLS did not supply an HTTP playlist");

    this.hlsProfiles = await readHlsProfiles(manifest.href).catch(() => undefined);
    const preferred = this.storage.getItem(HLS_QUALITY_KEY);
    const selected = this.hlsProfiles?.find(profile => profileLabel(profile) === preferred);
    // When no profile is explicitly selected, FFmpeg selects the highest-resolution video.
    const ffmpeg = await sdk.mediaManager.getFFmpegPath();
    const normalized = await normalizeHls(ffmpeg, manifest.href, selected);
    const resolution = normalized.resolution ?? (selected && profileLabel(selected));
    this.lastCloudStream = resolution ? `Cloud HLS · ${resolution}` : "Cloud HLS";
    this.console.info(this.lastCloudStream + " opened");
    const dimensions = resolution?.split("×").map(Number);
    const video = dimensions ? { width: dimensions[0], height: dimensions[1] } : undefined;
    return this.createStream(normalized.url, { ...streamOptions, video });
  }

  async getVideoStream(options?: MediaStreamOptions): Promise<MediaObject> {
    const streamOptions = (await this.getVideoStreamOptions())
      .find((stream, index) => options?.id ? stream.id === options.id : index === 0);
    if (!streamOptions)
      throw new Error("Requested Tuya stream is unavailable");
    const localUrl = this.localRtspUrl;
    if (streamOptions.id === NATIVE_RTSP.id && localUrl)
      return this.createStream(localUrl, streamOptions);
    if (!this.tuyaDevice.online)
      throw new Error(`Failed to stream ${this.name}: Camera is offline.`);

    if (streamOptions.id === CLOUD_HLS.id)
      return this.openHls(streamOptions);

    const automatic = streamOptions.id === CLOUD_AUTO.id;
    if (automatic) {
      try {
        return await this.openHls(streamOptions);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Tuya Cloud HLS failed";
        this.console.warn(`Cloud Auto is using RTSP: ${message}`);
      }
    }
    const api = this.plugin.api;
    const stream = await api?.getRTSP(this.tuyaDevice.id);
    if (!stream?.url)
      throw new Error(`Failed to capture stream for ${this.name}: URL unavailable.`);
    this.lastCloudStream = automatic ? "Cloud RTSP (HLS fallback)" : "Cloud RTSP";
    return this.createStream(stream.url, { ...CLOUD_RTSP, id: streamOptions.id, name: streamOptions.name });
  }

  async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
    const api = this.plugin.api;
    const options = api && "getHLS" in api ? [CLOUD_AUTO, CLOUD_RTSP, CLOUD_HLS] : [CLOUD_RTSP];
    if (this.localRtspUrl)
      options.unshift(NATIVE_RTSP);
    return structuredClone(options);
  }

  async updateAllValues(): Promise<void> {
    if (this.panSupported || this.tiltSupported) {
      this.ptzCapabilities = { pan: this.panSupported, tilt: this.tiltSupported, zoom: false };
    }
    if (this.privacySupported || this.lightButtonsSupported) {
      this.buttons = [
        ...(this.privacySupported ? ["Enable Privacy", "Disable Privacy"] : []),
        ...(this.lightButtonsSupported ? ["Camera Light On", "Camera Light Off"] : []),
      ];
    }

    await super.updateAllValues();
  }

  private async updatePrivacyStatus(): Promise<void> {
    // A readable and writable privacy DP can also expose a stateful switch.
    // Keep the camera's existing OnOff interface dedicated to its indicator.
    const privacySchema = this.getSchema(SCHEMA_CODE.PRIVACY);
    if (privacySchema?.mode !== "rw" || privacySchema.type !== "Boolean") return;
    if (!this.privacyRegistration) {
      const accessory = Object.assign(new ScryptedDeviceBase(this.tuyaDevice.id + "-privacy"), {
        turnOn: () => this.sendCameraCommand(SCHEMA_CODE.PRIVACY, true),
        turnOff: () => this.sendCameraCommand(SCHEMA_CODE.PRIVACY, false),
      } satisfies OnOff);
      this.privacyAccessory = accessory;
      this.privacyRegistration = sdk.deviceManager.onDeviceDiscovered({
        providerNativeId: this.tuyaDevice.id,
        name: this.tuyaDevice.name + " Privacy Mode",
        nativeId: accessory.nativeId,
        info: this.deviceSpecs.info,
        type: ScryptedDeviceType.Switch,
        interfaces: [ScryptedInterface.OnOff],
      }).then(() => {}).catch(error => {
        this.privacyRegistration = undefined;
        this.privacyAccessory = undefined;
        this.console.error("Failed to register Tuya camera privacy switch", error);
      });
    }
    await this.privacyRegistration;
    const value = this.getStatus(SCHEMA_CODE.PRIVACY)?.value;
    if (typeof value === "boolean" && this.privacyAccessory)
      this.privacyAccessory.on = value;
  }

  async updateStatus(status: TuyaDeviceStatus[]): Promise<void> {
    await super.updateStatus(status);

    const indicatorSchema = this.getSchema(...SCHEMA_CODE.INDICATOR);
    if (indicatorSchema) {
      const indicatorStatus = status.find(s=> s.code === indicatorSchema.code);
      indicatorStatus && (this.on = indicatorStatus.value === true)
    }

    const motionSchema = this.getSchema(...SCHEMA_CODE.MOTION_DETECT);
    if (this.getSchema(...SCHEMA_CODE.MOTION_ON) && motionSchema) {
      const motionStatus = status.find(s=> s.code === motionSchema.code);
      motionStatus && motionStatus.value.toString().length > 1 && this.debounce(
        motionSchema,
        10 * 1000,
        () => this.motionDetected = true, 
        () => this.motionDetected = false,
      )
    }

    const doorbellNotifSchema = this.getSchema(...SCHEMA_CODE.ALARM_MESSAGE, ...SCHEMA_CODE.DOORBELL_RING);
    if (this.getSchema(...SCHEMA_CODE.DOORBELL) && doorbellNotifSchema) {
      const doorbellStatus = status.find(s => [...SCHEMA_CODE.ALARM_MESSAGE, ...SCHEMA_CODE.DOORBELL_RING].includes(s.code));
      doorbellStatus && doorbellStatus.value.toString().length > 1 && this.debounce(
        doorbellNotifSchema,
        10 * 1000,
        () => this.binaryState = true, 
        () => this.binaryState = false
      );
    }

    const lightSchema = this.getSchema(...SCHEMA_CODE.LIGHT_ON);
    if (lightSchema) {
      const plugin = this.plugin;
      const deviceId = this.tuyaDevice.id;

      if (!this.lightAccessory) {
        this.lightAccessory = Object.assign(
          new ScryptedDeviceBase(this.tuyaDevice.id + "-light"),
          {
            turnOff: async function () {
              await plugin.api?.sendCommands(deviceId, [{ code: lightSchema.code, value: false }])
            },
            turnOn: async function () {
              await plugin.api?.sendCommands(deviceId, [{ code: lightSchema.code, value: true }])
            },
          } satisfies OnOff & Online
        );

        await sdk.deviceManager.onDeviceDiscovered(
          {
            providerNativeId: this.tuyaDevice.id,
            name: this.tuyaDevice.name + " Light",
            nativeId: this.lightAccessory.nativeId,
            info: this.deviceSpecs.info,
            type: ScryptedDeviceType.Light,
            interfaces: [
              ScryptedInterface.OnOff,
              ScryptedInterface.Online
            ]
          }
        )
      }

      const lightStatus = status.find(s=> s.code === lightSchema.code);
      lightStatus && (this.lightAccessory.on = !!lightStatus.value);
    }

    await this.updatePrivacyStatus();
  }
}

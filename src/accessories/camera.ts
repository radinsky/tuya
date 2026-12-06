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
import { LocalStream, localQuality, validateLocalRtspUrl, verifyLocalStreams } from "../tuya/local-rtsp";
import { ModelStreamTest, testModelStreams } from "../tuya/model-stream-test";
import { TuyaSharingAPI } from "../tuya/sharing";

const CLOUD_RTSP: ResponseMediaStreamOptions = {
  id: "cloud-rtsp",
  name: "Cloud RTSP",
  container: "rtsp",
  video: { codec: "h264" },
  audio: { codec: "pcm_ulaw" },
  source: "cloud",
  tool: "ffmpeg",
};
const LOCAL_RTSP_ID = "local-rtsp";
const LOCAL_URLS_KEY = "localRtspUrls";
const LEGACY_LOCAL_URL_KEY = "studio_tuya_controls_v1_local_rtsp";
const LOCAL_QUALITY_KEY = "localRtspQuality";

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
  private cleanStreamTest?: ModelStreamTest;
  private localCheck?: {
    key: string;
    result: Promise<LocalStream[]>;
    verified?: LocalStream[];
    retryAt?: number;
  };

  private get localUrlSlots(): string[] {
    const saved = this.storage.getItem(LOCAL_URLS_KEY);
    if (saved)
      return JSON.parse(saved);
    const legacy = this.storage.getItem(LEGACY_LOCAL_URL_KEY);
    return legacy ? [legacy] : [];
  }

  private get localUrls(): string[] {
    return [...new Set(this.localUrlSlots.filter(Boolean))];
  }

  private getVerifiedLocalStreams(urls: string[] = this.localUrls): Promise<LocalStream[]> {
    if (!urls.length) return Promise.resolve([]);
    const key = JSON.stringify(urls);
    if (this.localCheck?.key === key && (this.localCheck.retryAt ?? Infinity) > Date.now())
      return this.localCheck.result;

    const result = sdk.mediaManager.getFFmpegPath()
      .then(ffmpeg => verifyLocalStreams(ffmpeg, urls))
      .catch(() => []);
    const check: NonNullable<TuyaCamera["localCheck"]> = { key, result };
    this.localCheck = check;
    void result.then(verified => {
      check.verified = verified;
      if (verified.length < urls.length) check.retryAt = Date.now() + 30000;
    });
    return result;
  }

  private async bestLocalStream(): Promise<LocalStream | undefined> {
    const streams = await this.getVerifiedLocalStreams();
    const configured = new Set(this.localUrls);
    const available = streams.filter(stream => configured.has(stream.url));
    const preferred = this.storage.getItem(LOCAL_QUALITY_KEY);
    return available.find(stream => localQuality(stream) === preferred) ?? available[0];
  }

  private localStreamOptions(stream: LocalStream, id = LOCAL_RTSP_ID, name = "Native Local RTSP"): ResponseMediaStreamOptions {
    return {
      id,
      name,
      container: "rtsp",
      source: "local",
      tool: "ffmpeg",
      video: { width: stream.width, height: stream.height },
    };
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
    if (this.cleanStreamTest) {
      return [
        { group, key: "clean_stream_test_status", title: "Clean stream test", readonly: true, value: this.cleanStreamTest.status },
        { group, key: "stop_clean_stream_test", title: "End clean stream test", type: "button" },
      ];
    }
    const startTest: Setting = { group, key: "start_clean_stream_test", title: "Start clean stream test", type: "button" };
    const urls = this.localUrls;
    if (!urls.length) {
      return [startTest, { group, title: "Local streams", readonly: true, value: "No local profiles saved" }];
    }

    const verified = this.localCheck?.key === JSON.stringify(urls) ? this.localCheck.verified : undefined;
    const qualities = [...new Set(verified?.map(localQuality))];
    const settings: Setting[] = urls.map((url, index) => {
      const { protocol, host } = new URL(url);
      const stream = verified?.find(profile => profile.url === url);
      const status = stream ? localQuality(stream) : verified ? "No video verified" : "Verification pending";
      return {
        group,
        key: `local_profile_status_${index}`,
        title: `Local profile ${index + 1}`,
        description: "Camera address and last verification result.",
        readonly: true,
        value: `${protocol}//${host} · ${status}`,
      };
    });
    if (qualities.length > 1) {
      const preferred = this.storage.getItem(LOCAL_QUALITY_KEY);
      settings.unshift({
        group,
        key: LOCAL_QUALITY_KEY,
        title: "Local stream quality",
        description: "Auto selects the highest verified resolution. This setting applies to Native Local RTSP.",
        choices: ["Auto", ...qualities],
        value: preferred && qualities.includes(preferred) ? preferred : "Auto",
      });
    }
    settings.push({
      group,
      key: "verify_local_rtsp",
      title: "Verify local streams",
      type: "button",
    });
    return [startTest, ...settings];
  }

  async putSetting(key: string, value: SettingValue): Promise<void> {
    const slot = /^local_rtsp_(\d+)$/.exec(key);
    if (key === "start_clean_stream_test") {
      const test: ModelStreamTest = { status: "Checking the live Tuya account and local streams.", streams: [] };
      this.cleanStreamTest = test;
      try {
        await this.onDeviceEvent(ScryptedInterface.VideoCamera, undefined);
        const api = this.plugin.api;
        if (api instanceof TuyaSharingAPI) {
          const device = await api.fetchDeviceForLocalTest(this.tuyaDevice.id);
          if (device) {
            const ffmpeg = await sdk.mediaManager.getFFmpegPath();
            Object.assign(test, await testModelStreams(device, ffmpeg));
          } else {
            test.status = "The live Tuya account response did not include this camera.";
          }
        } else {
          test.status = "Connect the plugin using Smart Life to run this test.";
        }
      } catch {
        test.status = "The clean test could not read Tuya or run the stream probe.";
      }
    } else if (key === "stop_clean_stream_test") {
      this.cleanStreamTest = undefined;
    } else if (key === "add_local_rtsp_profiles") {
      if (!Array.isArray(value) || !value.length || !value.every(url => typeof url === "string"))
        throw new Error("Invalid local RTSP profiles");
      const profiles = (value as string[]).map(validateLocalRtspUrl);
      const urls = [...new Set([...this.localUrls, ...profiles])];
      const verified = await this.getVerifiedLocalStreams(urls);
      if (!profiles.every(url => verified.some(stream => stream.url === url)))
        throw new Error("Could not verify all imported local profiles");
      this.storage.setItem(LOCAL_URLS_KEY, JSON.stringify([...new Set([...this.localUrls, ...profiles])]));
    } else if (slot) {
      const slots = this.localUrlSlots;
      const index = Number(slot[1]);
      if (index > slots.length || (value != null && typeof value !== "string"))
        throw new Error("Invalid local RTSP setting");
      slots[index] = value?.trim() ? validateLocalRtspUrl(value) : "";
      while (slots.length && !slots.at(-1)) slots.pop();
      this.storage.setItem(LOCAL_URLS_KEY, JSON.stringify(slots));
    } else if (key === LOCAL_QUALITY_KEY && typeof value === "string" &&
        (value === "Auto" || (await this.getVerifiedLocalStreams()).some(stream => localQuality(stream) === value))) {
      this.storage.setItem(LOCAL_QUALITY_KEY, value);
    } else if (key === "verify_local_rtsp") {
      this.localCheck = undefined;
      await this.getVerifiedLocalStreams();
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
      mediaStreamOptions: options,
    } satisfies MediaStreamUrl, ScryptedMimeTypes.MediaStreamUrl);
  }

  async getVideoStream(options?: MediaStreamOptions): Promise<MediaObject> {
    if (this.cleanStreamTest) {
      const { streams } = this.cleanStreamTest;
      const testStream = options?.id ? streams.find(stream => stream.id === options.id) : streams[0];
      if (testStream)
        return this.createStream(testStream.url, this.localStreamOptions(testStream, testStream.id, testStream.name));
      if (options?.id && options.id !== CLOUD_RTSP.id)
        throw new Error("Choose a stream available in the clean test.");
    } else if (!options?.id || options.id === LOCAL_RTSP_ID) {
      const local = await this.bestLocalStream();
      if (local)
        return this.createStream(local.url, this.localStreamOptions(local));
      if (options?.id)
        throw new Error("No verified native local RTSP stream is available");
    }

    // Always create new rtsp since it can only be used once and we only have 30 seconds before we can
    // use it.
    if (!this.tuyaDevice.online) {
      this.log.e(`${this.name} is currently offline. Will not be able to stream until device is back online.`);
      throw new Error(`Failed to stream ${this.name}: Camera is offline.`);
    }

    const rtsps = await this.plugin.api?.getRTSP(this.tuyaDevice.id);

    if (!rtsps) {
      this.log.e("There was an error retreiving camera's live feed camera feed.");
      throw new Error(`Failed to capture stream for ${this.name}: RTSPS link not found.`);
    }

    return this.createStream(rtsps.url, structuredClone(CLOUD_RTSP));
  }

  async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
    const cloud = structuredClone(CLOUD_RTSP);
    if (this.cleanStreamTest)
      return [...this.cleanStreamTest.streams.map(stream => this.localStreamOptions(stream, stream.id, stream.name)), cloud];
    const local = await this.bestLocalStream();
    return local ? [this.localStreamOptions(local), cloud] : [cloud];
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

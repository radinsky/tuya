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
} from "@scrypted/sdk";
import { TuyaAccessory } from "./accessory";
import { RTSPToken, TuyaDeviceStatus } from "../tuya/const";
import { TuyaSharingAPI } from "../tuya/sharing";

const CLOUD_HLS: ResponseMediaStreamOptions = {
  id: "cloud-hls",
  name: "Cloud HLS",
  container: "hls",
  source: "cloud",
  tool: "ffmpeg",
};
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

export class TuyaCamera extends TuyaAccessory implements DeviceProvider, VideoCamera, BinarySensor, MotionSensor, OnOff, Buttons, PressButtons, PanTiltZoom {
  private lightAccessory: ScryptedDeviceBase | undefined;
  private privacyAccessory: ScryptedDeviceBase | undefined;
  private privacyRegistration: Promise<void> | undefined;
  private ptzQueue: Promise<void> = Promise.resolve();
  private hlsAvailable?: Promise<boolean>;
  private initialHls?: RTSPToken;

  private async supportsHls(): Promise<boolean> {
    const api = this.plugin.api;
    if (!(api instanceof TuyaSharingAPI) || !this.tuyaDevice.online)
      return false;

    this.hlsAvailable ??= api.getHLS(this.tuyaDevice.id).then(stream => {
      this.initialHls = stream;
      return true;
    }, () => false);
    return this.hlsAvailable;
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

  // Video Camera
  async getVideoStream(options?: MediaStreamOptions): Promise<MediaObject> {
    // Always create new rtsp since it can only be used once and we only have 30 seconds before we can
    // use it.
    if (!this.tuyaDevice.online) {
      this.log.e(`${this.name} is currently offline. Will not be able to stream until device is back online.`);
      throw new Error(`Failed to stream ${this.name}: Camera is offline.`);
    }

    const api = this.plugin.api;
    const streamOptions = options?.id === CLOUD_RTSP.id
      ? CLOUD_RTSP
      : (await this.getVideoStreamOptions())[0];
    if (options?.id && options.id !== streamOptions.id)
      throw new Error("Requested Tuya stream is unavailable");

    let stream: RTSPToken | undefined;
    if (streamOptions.id === CLOUD_HLS.id && api instanceof TuyaSharingAPI) {
      const initial = this.initialHls;
      this.initialHls = undefined;
      stream = initial && initial.expires > Date.now() + 5000
        ? initial
        : await api.getHLS(this.tuyaDevice.id);
    } else {
      stream = await api?.getRTSP(this.tuyaDevice.id);
    }
    if (!stream?.url)
      throw new Error(`Failed to capture stream for ${this.name}: URL unavailable.`);

    return this.createMediaObject(
      {
        url: stream.url,
        container: streamOptions.container,
        mediaStreamOptions: streamOptions,
      } satisfies MediaStreamUrl,
      ScryptedMimeTypes.MediaStreamUrl
    );
  }

  async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
    const options = await this.supportsHls() ? [CLOUD_HLS, CLOUD_RTSP] : [CLOUD_RTSP];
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

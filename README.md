# Tuya for Scrypted

This is a Tuya controller that integrates Tuya devices, specifically cameras, into Scrypted.

The plugin will discover all the cameras within Tuya (or Smart Life) app to Scrypted, including motion events for devices that support this feature.

## Features
- Supports Tuya Camera Streaming.
- Supports Tuya Doorbell Cameras with ring notifications.
- ~~(Once Tuya Upgrades Security) 2-Way communication (for devices that support WebRTC).~~ (will not add support as of this time.)

## Local RTSP streams

Open a Tuya camera's **Settings → Tuya Video** and enter a **Local Main RTSP URL**, a **Local Substream RTSP URL**, or both. If the camera requires authentication, use its RTSP credentials in the URL, for example `rtsp://username:password@camera.example:8554/stream`. The settings show the full URL, including any credentials in it.

Choose **Local Main**, **Local Substream**, or **Cloud RTSP** under **Streams → Manage → Local Stream**. Clear a URL to remove that local stream from the choices.

## Authenticating

<details>
<summary>Authenticating with Tuya or Smart Life (recommended)</summary>
</details>

<details>
<summary>Authenticating with Tuya Developer Account (deprecated)</summary>

### Access Id, Access Key, and User Id
In order to retrieve `Access Id` and `Access Key`, you must follow the guide below:
- [Using Smart Home PaaS (TuyaSmart, SmartLife, ect...)](https://developer.tuya.com/en/docs/iot/Platform_Configuration_smarthome?id=Kamcgamwoevrx&_source=6435717a3be1bc67fdd1f6699a1a59ac)

- [If you're using custom development](https://developer.tuya.com/en/docs/iot/Configuration_Guide_custom?id=Kamcfx6g5uyot&_source=bdc927ff355af92156074d47e00d6191)

Once you have retreived both the `Access Id` and `Access Key` from the project, you can get the `User Id` by going to Tuya Cloud IoT -> Select the Project -> Devices -> Link Tuya App Account -> and then get the UID.

### Tuya Pulsar
You need to enable Messages Service in your project in order to receive real time notifications to Scrypted. (motion events, online/offline, light switch ect...) The way this is achieved is by following this [guide](https://developer.tuya.com/en/docs/iot/subscribe-mq?id=Kavqcrvckbh9h). 

- NOTE: You do not need to set an alert notification of your phone.
</details>

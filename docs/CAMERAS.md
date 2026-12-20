# Camera Compatibility

Camera protocols are handled by [go2rtc](https://github.com/AlexxIT/go2rtc), not by this project. The NVR only ever talks to `rtsp://127.0.0.1:8554/<name>` and go2rtc's loopback API, so **any camera go2rtc can ingest can be used as a stream** (RTSP, ONVIF, HTTP-FLV/MJPEG, and vendor-specific sources).

The project began on Xiaomi / Mi Home cameras, which is why those are the best-exercised today. Everything else is expected to work for video, but needs community testing — **contributions are very welcome.**

## What works with which camera

| Feature | Any go2rtc source (RTSP, ONVIF, …) | Notes |
| :--- | :--- | :--- |
| Live 2×2 grid, solo view, Android TV, Mobile PWA | Expected to work | Needs H.264 or H.265 video. Grid decodes each camera to 960×540 so resolution/codec mix is fine. |
| Continuous recording + off-peak compressed backup | Expected to work | Records from go2rtc's RTSP restream. |
| YOLO overlay | Expected to work | Runs on decoded frames. |
| **PTZ** | **Xiaomi and ONVIF cameras** | Xiaomi goes through go2rtc (`POST /api/xiaomi/ptz`). Standard ONVIF cameras (Reolink, Tapo, Hikvision, Dahua, etc.) are panned/tilted directly by the proxy with ONVIF SOAP `ContinuousMove`/`Stop` (`POST /api/onvif/ptz`). The Mobile PWA uses the vendor-neutral `POST /api/ptz`, which dispatches per camera. Camera host and credentials are read server-side from the go2rtc producer URL and are never sent to the browser. |
| **Siren / two-way audio** | Cameras with a go2rtc-supported audio backchannel | The siren streams PCMA/8000 audio to the camera via go2rtc. Many RTSP/ONVIF cameras with a speaker support this; not all do. |

## Tested cameras

Open a PR adding a row (see below). "Tested" means you ran it for at least a day. You can also file a report using the **Camera Compatibility / Support** issue template.

| Camera | Source type | Video | PTZ | Siren | Tested by |
| :--- | :--- | :---: | :---: | :---: | :--- |
| Xiaomi `chuangmi.camera.069a01` | `xiaomi://` | yes | yes | yes | maintainer |

## Brand notes (untested, community reference)

These URL formats come from vendor and go2rtc documentation, **not from testing with this project** — treat them as starting points. Always prefer the high-quality main stream for recording; if a camera offers a lower-resolution substream you do not need to add it, the grid already scales each camera down.

| Brand | Typical source URL | Notes |
| :--- | :--- | :--- |
| Reolink | `rtsp://user:pass@CAM_IP:554/h264Preview_01_main` | Also `h265Preview_01_main` on HEVC models, or `Preview_01_main` on newer firmware. Many E1 / Argus models support two-way audio; battery models often block RTSP unless on specific firmware. |
| TP-Link Tapo | `rtsp://user:pass@CAM_IP:554/stream1` | Use the camera account created in the Tapo app, not the TP-Link cloud login. `stream2` is the low-resolution substream. Many C-series models support two-way audio. |
| Hikvision | `rtsp://user:pass@CAM_IP:554/Streaming/Channels/101` | `101` = channel 1 main stream, `102` = substream. If digest auth fails, enable ONVIF/RTSP digest auth in the camera's network settings. |
| Dahua / Amcrest | `rtsp://user:pass@CAM_IP:554/cam/realmonitor?channel=1&subtype=0` | `subtype=0` = main, `subtype=1` = substream. ONVIF is available on most models. |
| Wyze | requires Docker-Wyze-Bridge or custom firmware | Stock Wyze firmware has no RTSP. Docker-Wyze-Bridge or Thingino/wz_mini hacks expose RTSP, which go2rtc can then ingest. |
| ONVIF (generic) | `onvif://user:pass@CAM_IP:80` | go2rtc discovers the stream URI itself; works for many Hikvision/Dahua/Reolink/other cameras without knowing the exact RTSP path. |

If you confirm any of these, please replace "untested" with a row in the table above via PR.

## Adding a camera

1. Add it to `go2rtc/go2rtc.yaml` (see `config/go2rtc.yaml.example`):

   ```yaml
   streams:
     "Garage":
       - "rtsp://user:pass@192.168.1.60:554/stream1"
     "Porch":
       - "onvif://user:pass@192.168.1.61:80"
   ```

2. The 2×2 grid uses the first four streams in `go2rtc.yaml` (the `grid` stream itself is excluded), in file order. Optionally set `CAMERAS` in `.env` to restrict which streams the backup daemon records.
3. Start the stack and confirm the stream plays in the Mobile PWA.
4. Open a PR adding your camera to the table above, with the stream URL format (credentials redacted).

## ONVIF PTZ notes

- ONVIF must be enabled on the camera, and the account in `go2rtc.yaml` needs PTZ permission. The proxy (`server/onvif-ptz.mjs`, zero npm dependencies) discovers the media/PTZ services with `GetCapabilities`/`GetProfiles`, then sends `ContinuousMove` for about 0.7 s followed by `Stop`.
- For `onvif://user:pass@host:port` sources, the port in the URL is used for ONVIF. For `rtsp://...` sources (the usual Reolink/Tapo/Hikvision/Dahua setup), the same host is assumed to serve ONVIF on port 80; set `ONVIF_PORT` in `.env` if your camera uses a different ONVIF port.
- A media profile with a `PTZConfiguration` is selected automatically. If the `onvif://` URL has `?subtype=<profile-token>`, that profile is preferred when it is PTZ-capable.
- `/api/streams` reports a per-camera `ptz` hint (`xiaomi`, `onvif`, or `false`) based on the source type, and the Mobile PWA hides the PTZ pad when it is `false`. The hint cannot know whether a fixed (non-motorized) RTSP camera responds to ONVIF PTZ; such a camera will simply report a PTZ error.
- Physical-hardware testing of ONVIF PTZ (Reolink, Tapo, Hikvision, Dahua) is still wanted: please open a PR adding your camera to the table above, with the redacted stream URL format.

## Contributing deeper camera support

Good first PRs:

- **ONVIF PTZ hardware reports:** test the routes above on real Reolink/Tapo/Hikvision/Dahua units and report quirks (ports, profiles, auth) per brand.
- **Capability detection:** report per-camera `siren` support from `/api/streams` so the UI hides controls a camera cannot use.
- **Compatibility reports:** URL formats, codec quirks, and known-good settings for other brands.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the ground rules.

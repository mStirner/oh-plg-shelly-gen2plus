# Introduction
Integrates Shelly Gen2+ devices into OpenHaus: Gen2 (Plus/Pro), Gen3 & Gen4.<br />
All of them have the same local RPC API (WebSocket), Gen1 devices are handled by `oh-plg-shelly-gen1`.

- Devices are discovered via mDNS & configured with `Shelly.GetDeviceInfo`:
  - announcements (`shelly*.local`, Gen2+ hostnames like `shelly1pmg3-34987a1b2c3d`), sent on boot/wifi reconnect
  - service queries `_shelly._tcp.local` & `_http._tcp.local` (PTR) on start & every 10 minutes: finds devices that are already running
    (e.g. the Plug M Gen3 answers as `_http._tcp`, instance `shellyplugmg3-b81f3f49d4f8`, other http devices are ignored).
    Needs a backend where `mdnsItem.query()` sends the query (`components/mdns/message-handler.js`), otherwise the query is only sent when the mdns connection of the backend is established
- One WebSocket connection per device (`ws://<device>/rpc`, over the device interface/connector)
- States are pushed by the device (`NotifyStatus`), **no polling**
- One endpoint per output (switch, cover, light) and one sensor endpoint (temperature, humidity, battery, inputs, power meter)
- Battery devices (H&T) sleep: they are connected when they wake up and announce themselves via mDNS

Gen1 devices (`shelly1pm-ABC123`, `shellyswitch25-...`) are handled by `oh-plg-shelly-gen1` (>= v2.0.1 ignores Gen2+ hostnames).
Gen2+ devices that the Gen1 plugin added before are taken over automatically.

# Installation
1) Create a new plugin over the OpenHaus backend HTTP API
2) Mount the plugin source code folder into the backend
3) No dependencies, `ws` comes from the backend

# Development
Add plugin item via HTTP API:<br />
[PUT] `http://{{HOST}}:{{PORT}}/api/plugins/`
```json
{
   "name":"Shelly Gen2+ Integration",
   "version": "1.0.0",
   "intents":[
      "devices",
      "endpoints",
      "mdns"
   ],
   "uuid": "9ec3713e-b82e-4651-ae05-00ec9962a208"
}
```
Mount the source code into the backend plugins folder
```sh
sudo mount --bind ~/projects/OpenHaus/plugins/oh-plg-shelly-gen2plus/ ~/projects/OpenHaus/backend/plugins/9ec3713e-b82e-4651-ae05-00ec9962a208/
```

## Structure
| Path | |
| --- | --- |
| `index.js` | One connection per configured device |
| `autodiscover.js` | mDNS discovery, first configuration (`Shelly.GetDeviceInfo`), new ip, takeover from the Gen1 plugin |
| `lib/rpc.js` | JSON-RPC client over WebSocket (`iface.bridge()`), requests & notifications, reconnect with backoff |
| `lib/connection.js` | Device connection: endpoints on connect, `NotifyStatus`/`NotifyEvent` -> states, `AVAILABLE` |
| `lib/specs.js` | Endpoints of a device from `Shelly.GetStatus` & `Shelly.GetConfig` |
| `lib/kinds.js` | States, commands & status mapping per endpoint kind (switch, cover, light, sensor) |
| `lib/endpoints.js` | Creates missing endpoints, identifies existing ones (labels `component`, `index`) |
| `lib/commands.js` | Command handlers (RPC calls) |

## Tests
Fake Shelly Gen2+ devices (WebSocket RPC, Gen3 models) & the item classes of the backend, no database/connector needed:
```sh
OH_BACKEND=~/projects/OpenHaus/backend npm test
```

# Endpoints
Aliases are the same as in the Gen1 plugin.

| Kind | Component | States | Commands |
| --- | --- | --- | --- |
| switch | `switch:<n>` | `ON`, with power meter: `POWER` (W), `ENERGY` (kWh), `VOLTAGE`, `CURRENT`, `DEVICE_TEMPERATURE`, `AVAILABLE` | `ON`, `OFF`, `TOGGLE` |
| cover | `cover:<n>` | `STATE` (open, closed, opening, closing, stopped, calibrating), `POSITION` (%), `POWER`, `AVAILABLE` | `OPEN`, `CLOSE`, `STOP`, `POSITION` (`position` 0-100, calibrated covers) |
| light | `light:<n>` | `ON`, `BRIGHTNESS` (%), `POWER`, `AVAILABLE` | `ON`, `OFF`, `TOGGLE`, `BRIGHTNESS` (`brightness` 0-100, 0 = off) |
| sensor | `temperature`, `humidity`, `illuminance`, `devicepower`, `pm1`, `input` | `TEMPERATURE`, `HUMIDITY`, `LUX`, `BATTERY`, `EXTERNAL_POWER`, `POWER`/`ENERGY`/`VOLTAGE`/`CURRENT`, `INPUT`, `EVENT` (button inputs: `input:2 single_push`), `AVAILABLE` (not on battery devices) | - |

Second and further instances get a suffix: `TEMPERATURE_1`, `INPUT_3`.<br />
Inputs are only part of the sensor endpoint on devices without outputs (e.g. i4, H&T), on relays/dimmers/covers they control the output.<br />
Endpoint names: name of the output in the Shelly app, otherwise the device name (numbered with more than one output).

# Supported devices
Implemented from the [Gen2+ API documentation](https://shelly-api-docs.shelly.cloud/gen2/), tested with fake devices.
"Tested" = tested with a real device.

| Device | Endpoints | Tested |
| --- | --- | --- |
| Shelly Plus/Pro (Gen2), e.g. Plus 1PM, Plus 2PM, Plus Plug S, Pro 4PM, Plus i4, Plus H&T | as the Gen3 counterparts | ❌ |
| Shelly 1 Gen3, 1 Mini Gen3 | switch | ❌ |
| Shelly 1PM Gen3, 1PM Mini Gen3 | switch + power | ❌ |
| Shelly 2PM Gen3 | 2 switches + power / cover | ❌ |
| Shelly Plug S Gen3, Plug M Gen3 | switch + power | ❌ |
| Shelly Dimmer Gen3 | light | ❌ |
| Shelly i4 Gen3 | sensor (inputs, button events) | ❌ |
| Shelly PM Mini Gen3 | sensor (power meter) | ❌ |
| Shelly H&T Gen3 | sensor (temperature, humidity, battery) | ❌ |

# Limitations
- Authentication ("restrict login" in the Shelly app) is not supported yet: warning in the log, no endpoints
- Battery devices are only updated while awake (mDNS announcement after wake up), see TODOs
- BLU devices (Bluetooth, via a Gen3 gateway) are not supported

# TODOs
- Authentication (digest, password from the vault)
- Battery devices: "outbound websocket" of the device to a listening interface (`iface.listen()`), every wake up reports without mDNS
- BLU devices via `BTHome` components of a gateway
- RGB/RGBW (`rgb`, `rgbw` components)

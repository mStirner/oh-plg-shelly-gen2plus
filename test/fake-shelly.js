// Fake Shelly Gen2+ devices (Gen3 models): WebSocket RPC server on ws://127.0.0.1:<port>/rpc
// Implements the RPC methods the plugin uses & sends NotifyStatus after changes.

const http = require("http");
const { WebSocketServer } = require("ws");

const clone = (obj) => JSON.parse(JSON.stringify(obj));

let counter = 0;


const MODELS = {

    S1PMG3: () => ({
        info: { model: "S3SW-001P16EU", app: "S1PMG3", name: null },
        status: {
            sys: { uptime: 100 },
            "switch:0": { id: 0, source: "init", output: false, apower: 0, voltage: 230.1, current: 0, aenergy: { total: 1234.5 }, temperature: { tC: 41.2 } },
            "input:0": { id: 0, state: false }
        },
        config: {
            "switch:0": { id: 0, name: "Küche Licht" },
            "input:0": { id: 0, type: "switch" }
        }
    }),

    // 2PM in cover mode
    S2PMG3: () => ({
        info: { model: "S3SW-002P16EU", app: "S2PMG3", name: "Rollo Bad" },
        status: {
            sys: { uptime: 100 },
            "cover:0": { id: 0, state: "stopped", current_pos: 50, pos_control: true, apower: 0 },
            "input:0": { id: 0, state: false },
            "input:1": { id: 1, state: false }
        },
        config: {
            "cover:0": { id: 0, name: null }
        }
    }),

    // 2PM in switch mode: two endpoints
    S2PMG3_SWITCH: () => ({
        info: { model: "S3SW-002P16EU", app: "S2PMG3", name: "Flur" },
        status: {
            sys: { uptime: 100 },
            "switch:0": { id: 0, output: false, apower: 0, aenergy: { total: 0 } },
            "switch:1": { id: 1, output: true, apower: 12.5, aenergy: { total: 2000 } }
        },
        config: {
            "switch:0": { id: 0, name: null },
            "switch:1": { id: 1, name: null }
        }
    }),

    DIMMERG3: () => ({
        info: { model: "S3DM-0010WW", app: "DimmerG3", name: "Wohnzimmer Dimmer" },
        status: {
            sys: { uptime: 100 },
            "light:0": { id: 0, output: true, brightness: 40, apower: 5.2 }
        },
        config: {
            "light:0": { id: 0, name: null }
        }
    }),

    HTG3: () => ({
        info: { model: "S3SN-0U12A", app: "HTG3", name: "H&T Bad" },
        status: {
            sys: { uptime: 10, wakeup_period: 7200 },
            "temperature:0": { id: 0, tC: 21.34, tF: 70.4 },
            "humidity:0": { id: 0, rh: 48.25 },
            "devicepower:0": { id: 0, battery: { V: 5.1, percent: 87 }, external: { present: false } }
        },
        config: {}
    }),

    I4G3: () => ({
        info: { model: "S3SN-0024X", app: "I4G3", name: "Taster" },
        status: {
            sys: { uptime: 100 },
            "input:0": { id: 0, state: false },
            "input:1": { id: 1, state: true },
            "input:2": { id: 2, state: null },
            "input:3": { id: 3, state: null }
        },
        config: {
            "input:0": { id: 0, type: "switch" },
            "input:1": { id: 1, type: "switch" },
            "input:2": { id: 2, type: "button" },
            "input:3": { id: 3, type: "button" }
        }
    })

};


/**
 * Start a fake device
 * @param {String} type Key of MODELS
 * @param {Object} [options] { auth: true }
 */
function start(type, { auth = false } = {}) {
    return new Promise((resolve) => {

        let model = MODELS[type]();
        let mac = (0xA0B1C2000000 + (++counter)).toString(16).toUpperCase();
        let app = model.info.app.toLowerCase();

        let dev = {
            type,
            id: `shelly${app}-${mac.toLowerCase()}`,
            info: {
                id: `shelly${app}-${mac.toLowerCase()}`,
                mac,
                gen: 3,
                fw_id: "20241011-114455/1.4.4-g6d2a586",
                ver: "1.4.4",
                auth_en: auth,
                auth_domain: auth ? `shelly${app}-${mac.toLowerCase()}` : null,
                ...model.info
            },
            status: model.status,
            config: model.config,
            calls: [],
            clients: new Set(),
            port: null,
            closed: false
        };

        let server = http.createServer((req, res) => {
            res.writeHead(404);
            res.end();
        });

        let wss = new WebSocketServer({ server, path: "/rpc" });

        const notify = (method, params) => {
            dev.clients.forEach((ws) => {
                if (ws.src && ws.readyState === 1) {
                    ws.send(JSON.stringify({ src: dev.id, dst: ws.src, method, params }));
                }
            });
        };

        // partial status change -> NotifyStatus
        const change = (key, values) => {
            Object.assign(dev.status[key], values);
            notify("NotifyStatus", { ts: Date.now() / 1000, [key]: { id: Number(key.split(":")[1]), ...values } });
        };

        const METHODS = {
            "Shelly.GetDeviceInfo": () => clone(dev.info),
            "Shelly.GetStatus": () => clone(dev.status),
            "Shelly.GetConfig": () => clone(dev.config),
            "Switch.Set": ({ id, on }) => {
                let was = dev.status[`switch:${id}`].output;
                change(`switch:${id}`, { output: !!on, apower: on ? 60 : 0 });
                return { was_on: was };
            },
            "Switch.Toggle": ({ id }) => {
                let was = dev.status[`switch:${id}`].output;
                change(`switch:${id}`, { output: !was });
                return { was_on: was };
            },
            "Cover.Open": ({ id }) => change(`cover:${id}`, { state: "opening" }) || null,
            "Cover.Close": ({ id }) => change(`cover:${id}`, { state: "closing" }) || null,
            "Cover.Stop": ({ id }) => change(`cover:${id}`, { state: "stopped" }) || null,
            "Cover.GoToPosition": ({ id, pos }) => {
                change(`cover:${id}`, { state: "stopped", current_pos: pos });
                return null;
            },
            "Light.Set": ({ id, on, brightness }) => {
                change(`light:${id}`, {
                    ...(on !== undefined ? { output: !!on } : {}),
                    ...(brightness !== undefined ? { brightness } : {})
                });
                return null;
            },
            "Light.Toggle": ({ id }) => {
                change(`light:${id}`, { output: !dev.status[`light:${id}`].output });
                return null;
            }
        };

        wss.on("connection", (ws) => {

            dev.clients.add(ws);

            ws.on("close", () => {
                dev.clients.delete(ws);
            });

            ws.on("message", (data) => {

                let msg = JSON.parse(String(data));

                if (msg.src) {
                    ws.src = msg.src;
                }

                dev.calls.push({ method: msg.method, params: msg.params });

                const reply = (obj) => {
                    ws.send(JSON.stringify({ id: msg.id, src: dev.id, dst: msg.src, ...obj }));
                };

                if (dev.auth && msg.method !== "Shelly.GetDeviceInfo") {
                    return reply({ error: { code: 401, message: JSON.stringify({ auth_type: "digest", nonce: 1, realm: dev.id, algorithm: "SHA-256" }) } });
                }

                let fn = METHODS[msg.method];

                if (!fn) {
                    return reply({ error: { code: 404, message: `No handler for ${msg.method}` } });
                }

                try {
                    reply({ result: fn(msg.params || {}) });
                } catch (err) {
                    reply({ error: { code: -103, message: err.message } });
                }

            });

        });

        dev.auth = auth;
        dev.notify = notify;
        dev.change = change;

        dev.event = (component, event) => {
            notify("NotifyEvent", { ts: Date.now() / 1000, events: [{ component, id: Number(component.split(":")[1]), event, ts: Date.now() / 1000 }] });
        };

        // connection lost (e.g. wifi), the server keeps running
        dev.drop = () => {
            dev.clients.forEach((ws) => ws.terminate());
        };

        dev.close = () => new Promise((done) => {
            dev.closed = true;
            dev.drop();
            wss.close();
            server.close(() => done());
        });

        // restart on the same port
        dev.restart = () => new Promise((done) => {
            server.listen(dev.port, "127.0.0.1", () => done());
        });

        dev.stopListening = () => new Promise((done) => {
            dev.drop();
            server.close(() => done());
        });

        server.listen(0, "127.0.0.1", () => {
            dev.port = server.address().port;
            resolve(dev);
        });

    });
}


module.exports = {
    MODELS,
    start
};

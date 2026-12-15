// Tests with fake Shelly Gen2+ devices (Gen3 models) (test/fake-shelly.js, WebSocket RPC) and the real
// item classes of the backend (Device/Interface, Endpoint, State, Command, Labels).
// Components are mocked, no database/connector needed.
//
// OH_BACKEND=/path/to/OpenHaus/backend npm test

const { test, after } = require("node:test");
const assert = require("assert");
const path = require("path");
const net = require("net");
const Module = require("module");
const { EventEmitter } = require("events");

const BACKEND = process.env.OH_BACKEND || path.resolve(__dirname, "../../../backend");

process.env.COMMAND_RESPONSE_TIMEOUT ||= "5000";

// "ws" comes from the backend (the plugin runs inside backend/plugins/<uuid>)
process.env.NODE_PATH = [path.join(BACKEND, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const req = (file) => require(path.join(BACKEND, file));

const Item = req("system/component/class.item.js");
const Device = req("components/devices/class.device.js");
const Interface = req("components/devices/class.interface.js");
const Endpoint = req("components/endpoints/class.endpoint.js");
const Command = req("components/endpoints/class.command.js");

const fake = require("./fake-shelly.js");
const plugin = require("../index.js");
const { specs } = require("../lib/specs.js");
const { KINDS } = require("../lib/kinds.js");
const { rpcHostname } = require("../autodiscover.js");


// ---------------------------------------------------------------------------
// logger
// ---------------------------------------------------------------------------
const LOG = [];
const VERBOSE = process.env.VERBOSE === "1";

const logger = ["trace", "verbose", "debug", "info", "warn", "error"].reduce((obj, level) => {
    obj[level] = (...args) => {
        let msg = args.map((a) => a instanceof Error ? a.message : (typeof a === "object" ? JSON.stringify(a) : a)).join(" ");
        LOG.push([level, msg]);
        if (VERBOSE || level === "error") {
            console.log(`  [${level}] ${msg}`);
        }
    };
    return obj;
}, {});


// ---------------------------------------------------------------------------
// interface bridge -> fake device, like the connector does
// ---------------------------------------------------------------------------
const PORTS = new Map();   // host -> port of the fake device

Interface.prototype.bridge = function () {
    return net.connect(PORTS.get(this.settings.host) || 1, "127.0.0.1");
};


// ---------------------------------------------------------------------------
// mocked components, `found`/`find` as in system/component/class.component.js
// ---------------------------------------------------------------------------
function component(name, Cls) {

    const events = new EventEmitter();
    const items = [];

    if (Cls) {
        Object.defineProperty(Cls, "scope", {
            value: { logger, events, update: async () => { } },
            configurable: true
        });
    }

    const schema = Cls ? Item.schema().concat(Cls.schema()) : null;

    const matches = (filter, target) => {
        let found = false;
        let loop = (filter, target) => {
            for (let key in filter) {
                if (key === "labels" && Array.isArray(filter[key]) && Array.isArray(target[key])) {
                    found = filter[key].every((label) => target[key]?.toString().includes(label));
                    return;
                }
                if (typeof filter[key] === "object") {
                    loop(filter[key], target?.[key]);
                    return;
                }
                if (!target || !Object.hasOwnProperty.call(target, key)) {
                    found = false;
                    return;
                }
                found = filter[key] === target[key];
                if (!found) {
                    return;
                }
            }
        };
        loop(filter, target);
        return found;
    };

    return {
        name,
        items,
        events,
        async add(data) {

            let item = data;

            if (schema) {
                let { error, value } = schema.validate(data);
                if (error) {
                    throw new Error(`[${name}] ${error.message}`);
                }
                item = new Cls(value);
            }

            items.push(item);
            events.emit("add", item);

            return item;

        },
        async update(_id, data) {
            let item = items.find((i) => i._id === _id);
            if (data.labels) {
                item.labels = data.labels;
            }
            if (data.name) {
                item.name = data.name;
            }
            if (data.meta) {
                item.meta = data.meta;
            }
            events.emit("update", item);
            return item;
        },
        async remove(_id) {
            let index = items.findIndex((i) => i._id === _id);
            let [item] = items.splice(index, 1);
            events.emit("remove", item);
            return item;
        },
        async find(query) {
            return items.find((item) => {
                let loop = (target, filter) => Object.keys(filter).every((key) => {
                    if (key === "labels" && Array.isArray(filter[key])) {
                        return filter[key].every((label) => item.labels.includes(label));
                    }
                    if (target?.[key] instanceof Object) {
                        return loop(target[key], filter[key]);
                    }
                    return target?.[key] === filter[key];
                });
                return loop(item, query);
            }) || null;
        },
        found(filter, cb, nothing) {
            let matched = false;
            items.forEach((item) => {
                if (matches(filter, item)) {
                    matched = true;
                    cb(item);
                }
            });
            if (!matched && nothing instanceof Function) {
                process.nextTick(() => nothing(filter));
            }
            let listener = (item) => matches(filter, item) && cb(item);
            events.on("add", listener);
            return () => events.off("add", listener);
        }
    };

}

const C_DEVICES = component("devices", Device);
const C_ENDPOINTS = component("endpoints", Endpoint);
const C_MDNS = component("mdns");

Object.defineProperty(Command, "scope", {
    value: { logger, events: C_ENDPOINTS.events },
    configurable: true
});

// mdns record: `.match(cb)` like components/mdns
const mdnsMatchers = [];
const origMdnsAdd = C_MDNS.add;
C_MDNS.add = async (filter) => {
    let record = {
        ...filter,
        match(cb) {
            mdnsMatchers.push({ type: filter.type, name: filter.name, cb });
        },
        query() {
            mdnsQueries.push(filter.name);
        }
    };
    return origMdnsAdd(record);
};

const mdnsQueries = [];

// A record announcement: shelly*.local
const announce = (host, name) => Promise.all(mdnsMatchers.filter(({ type }) => type === "A").map(({ cb }) => cb({ data: host, name })));

// answer to a service query (like the Plug M Gen3): PTR + A in the additionals
const answer = (host, hostname, service = "_http._tcp.local", instanceName = hostname.toLowerCase()) => Promise.all(mdnsMatchers.filter(({ type, name }) => type === "PTR" && name === service).map(({ cb }) => {
    let instance = `${instanceName}.${service}`;
    return cb({ name: service, type: "PTR", data: instance }, {
        answers: [{ name: service, type: "PTR", data: instance }],
        additionals: [
            { name: instance, type: "TXT", data: [Buffer.from("gen=3")] },
            { name: instance, type: "SRV", data: { port: 80, target: `${hostname}.local` } },
            { name: `${hostname}.local`, type: "A", data: host }
        ]
    });
}));


// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 4000, msg = "condition") {
    let start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            if (await fn()) {
                return;
            }
        } catch (err) {
            // retry
        }
        await sleep(20);
    }
    throw new Error(`Timeout waiting for ${msg}`);
}

let hostCounter = 0;
const devices = [];

/**
 * Fake device + configured device item (labels like after autodiscover.js)
 */
async function device(type, { auth, add = true, sleeping = false } = {}) {

    let dev = await fake.start(type, { auth });
    let host = `10.0.3.${++hostCounter}`;

    PORTS.set(host, dev.port);
    devices.push(dev);

    dev.host = host;

    if (add) {
        dev.item = await C_DEVICES.add({
            name: dev.info.name || dev.id,
            interfaces: [{ type: "ETHERNET", settings: { host, port: 80 } }],
            labels: ["shelly=true", "rpc=true", "gen=3", `shelly-id=${dev.id}`, `model=${dev.info.model}`, `app=${dev.info.app}`, `sleeping=${sleeping}`]
        });
    }

    return dev;

}

const endpointsOf = (dev) => C_ENDPOINTS.items.filter((e) => e.device === dev.item._id);
const state = (endpoint, alias) => endpoint.states.find((s) => s.alias === alias)?.value;
const command = (endpoint, alias) => endpoint.commands.find((c) => c.alias === alias);

const trigger = (cmd, params = []) => new Promise((resolve) => {
    cmd.trigger(params, (err, success) => resolve({ err, success }));
});


// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------
plugin({ name: "test" }, logger, (intents, cb) => {
    cb({}, [C_DEVICES, C_ENDPOINTS, C_MDNS]);
});

after(async () => {
    C_DEVICES.items.slice().forEach((item) => C_DEVICES.remove(item._id));
    await Promise.all(devices.map((dev) => dev.closed ? null : dev.close()));
});


// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test("hostnames: Gen2+ (rpc) yes, Gen1 no", () => {
    ["shelly1pmg3-34987a1b2c3d", "shellyplugsg3-aabbccddeeff.local", "shelly2pmg3-a0b1c2000001", "shellyhtg3-e4b0632ca1b2",
        "shellyi4g3-aabbcc", "shellyplugmg3-b81f3f49d4f8", "ShellyPlugMG3-B81F3F49D4F8.local", "shellyplus1pm-a8032ab12345", "shellypro4pm-aabbccddeeff", "shelly1g4-aabbcc"].forEach((name) => {
        assert.ok(rpcHostname(name), name);
    });
    ["shelly1pm-98CDAC2FDBD8", "shellyswitch25-ABC123", "shellyplug-s-2F52AD", "shellyht-123456", "shellydimmer2-AABBCC", "otherdevice-aabbcc"].forEach((name) => {
        assert.ok(!rpcHostname(name), name);
    });
});


test("specs from status/config", () => {

    let m = fake.MODELS;
    let pick = (list) => list.map(({ kind, index }) => `${kind}:${index}`);

    let s1 = m.S1PMG3();
    assert.deepStrictEqual(pick(specs(s1.status, s1.config)), ["switch:0"], "input of a relay is no sensor");
    assert.strictEqual(specs(s1.status, s1.config)[0].meter, true);
    assert.strictEqual(specs(s1.status, s1.config)[0].name, "Küche Licht");

    let sw = m.S2PMG3_SWITCH();
    assert.deepStrictEqual(pick(specs(sw.status, sw.config)), ["switch:0", "switch:1"]);

    let cover = m.S2PMG3();
    assert.strictEqual(specs(cover.status, cover.config)[0].positioning, true);

    let ht = m.HTG3();
    let [sensor] = specs(ht.status, ht.config);
    assert.deepStrictEqual([sensor.kind, sensor.sleeping, sensor.components], ["sensor", true, ["temperature:0", "humidity:0", "devicepower:0"]]);

    let i4 = m.I4G3();
    let [inputs] = specs(i4.status, i4.config);
    assert.deepStrictEqual([inputs.kind, inputs.events, inputs.sleeping, inputs.components.length], ["sensor", true, false, 4]);
    assert.deepStrictEqual(KINDS.sensor.create(inputs).states.map(({ alias }) => alias), ["INPUT", "INPUT_1", "INPUT_2", "INPUT_3", "EVENT", "AVAILABLE"]);

});


test("relay (S1PMG3): endpoint, states, commands, live updates", async () => {

    let dev = await device("S1PMG3");

    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");

    let [endpoint] = endpointsOf(dev);

    assert.strictEqual(endpointsOf(dev).length, 1);
    assert.strictEqual(endpoint.name, "Küche Licht", "name from Switch config");
    assert.deepStrictEqual(Array.from(endpoint.labels, String).filter((l) => /^(component|index|gen|model)=/.test(l)), ["gen=3", "model=S3SW-001P16EU", "component=switch", "index=0"]);
    assert.strictEqual(state(endpoint, "ON"), false);
    assert.strictEqual(state(endpoint, "ENERGY"), 1.235);
    assert.strictEqual(state(endpoint, "VOLTAGE"), 230.1);
    assert.strictEqual(state(endpoint, "DEVICE_TEMPERATURE"), 41.2);

    let res = await trigger(command(endpoint, "ON"));
    assert.deepStrictEqual([res.err, res.success], [null, true]);
    await waitFor(() => state(endpoint, "ON") === true && state(endpoint, "POWER") === 60, 2000, "NotifyStatus");
    assert.deepStrictEqual(dev.calls.at(-1), { method: "Switch.Set", params: { id: 0, on: true } });

    await trigger(command(endpoint, "TOGGLE"));
    await waitFor(() => state(endpoint, "ON") === false, 2000, "toggle");

    // switched at the device (button/app): NotifyStatus without a command
    dev.change("switch:0", { output: true });
    await waitFor(() => state(endpoint, "ON") === true, 2000, "external change");

});


test("2PM switch mode: two endpoints with numbered names", async () => {
    let dev = await device("S2PMG3_SWITCH");
    await waitFor(() => endpointsOf(dev).length === 2 && state(endpointsOf(dev)[1], "AVAILABLE"), 4000, "endpoints");
    assert.deepStrictEqual(endpointsOf(dev).map((e) => e.name), ["Flur Switch 1", "Flur Switch 2"]);
    assert.deepStrictEqual(endpointsOf(dev).map((e) => state(e, "ON")), [false, true]);
    assert.strictEqual(state(endpointsOf(dev)[1], "ENERGY"), 2);
    await trigger(command(endpointsOf(dev)[1], "OFF"));
    assert.deepStrictEqual(dev.calls.at(-1), { method: "Switch.Set", params: { id: 1, on: false } });
});


test("cover (2PM): open/close/stop/position", async () => {

    let dev = await device("S2PMG3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");

    let [endpoint] = endpointsOf(dev);
    assert.strictEqual(endpoint.name, "Rollo Bad");
    assert.deepStrictEqual(endpoint.commands.map((c) => c.alias), ["OPEN", "CLOSE", "STOP", "POSITION"]);
    assert.deepStrictEqual([state(endpoint, "STATE"), state(endpoint, "POSITION")], ["stopped", 50]);

    await trigger(command(endpoint, "OPEN"));
    await waitFor(() => state(endpoint, "STATE") === "opening", 2000, "opening");

    await trigger(command(endpoint, "POSITION"), [{ key: "position", value: 30 }]);
    await waitFor(() => state(endpoint, "POSITION") === 30, 2000, "position");
    assert.deepStrictEqual(dev.calls.at(-1), { method: "Cover.GoToPosition", params: { id: 0, pos: 30 } });

});


test("dimmer: brightness, 0 = off", async () => {

    let dev = await device("DIMMERG3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");

    let [endpoint] = endpointsOf(dev);
    assert.deepStrictEqual([endpoint.name, state(endpoint, "ON"), state(endpoint, "BRIGHTNESS")], ["Wohnzimmer Dimmer", true, 40]);

    await trigger(command(endpoint, "BRIGHTNESS"), [{ key: "brightness", value: 75 }]);
    await waitFor(() => state(endpoint, "BRIGHTNESS") === 75, 2000, "brightness");
    assert.deepStrictEqual(dev.calls.at(-1), { method: "Light.Set", params: { id: 0, on: true, brightness: 75 } });

    await trigger(command(endpoint, "BRIGHTNESS"), [{ key: "brightness", value: 0 }]);
    await waitFor(() => state(endpoint, "ON") === false, 2000, "off");
    assert.strictEqual(state(endpoint, "BRIGHTNESS"), 75, "brightness kept");

});


test("i4: inputs as states, button events", async () => {

    let dev = await device("I4G3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");

    let [endpoint] = endpointsOf(dev);
    assert.deepStrictEqual([endpoint.name, state(endpoint, "INPUT"), state(endpoint, "INPUT_1")], ["Taster", false, true]);
    assert.deepStrictEqual(endpoint.commands, []);

    let events = [];
    let listener = (s) => s.alias === "EVENT" && s.value && events.push(s.value);
    C_ENDPOINTS.events.on("state", listener);

    dev.event("input:2", "single_push");
    dev.event("input:2", "single_push");
    dev.event("input:3", "long_push");
    await waitFor(() => events.length === 3, 2000, "events");
    C_ENDPOINTS.events.off("state", listener);

    assert.deepStrictEqual(events, ["input:2 single_push", "input:2 single_push", "input:3 long_push"], "same event twice is sent twice");

    dev.change("input:0", { state: true });
    await waitFor(() => state(endpoint, "INPUT") === true, 2000, "input state");

});


test("connection lost: AVAILABLE false, reconnect, states again", async () => {

    let dev = await device("S1PMG3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");
    let [endpoint] = endpointsOf(dev);

    await dev.stopListening();
    await waitFor(() => state(endpoint, "AVAILABLE") === false, 2000, "unavailable");

    let res = await trigger(command(endpoint, "ON"));
    assert.strictEqual(res.success, false, "command while offline fails");

    dev.status["switch:0"].output = true;
    await dev.restart();

    await waitFor(() => state(endpoint, "AVAILABLE") === true && state(endpoint, "ON") === true, 6000, "reconnected");

});


test("new device via mdns: rpc hostname -> configured -> endpoints, gen1 ignored", async () => {

    let dev = await device("DIMMERG3", { add: false });
    let before = C_DEVICES.items.length;

    await announce("10.0.9.99", "shelly1pm-98CDAC2FDBD8.local");     // gen1
    await announce(dev.host, `${dev.id}.local`);
    await announce(dev.host, `${dev.id}.local`);                    // twice: no duplicate

    await waitFor(() => C_DEVICES.items.length === before + 1, 2000, "device added");

    let item = dev.item = C_DEVICES.items.at(-1);

    await waitFor(() => item.labels.includes("gen=3"), 4000, "configured");
    assert.strictEqual(item.name, "Wohnzimmer Dimmer");
    assert.deepStrictEqual(Array.from(item.labels, String), ["shelly=true", "rpc=true", "gen=3", `shelly-id=${dev.id}`, "model=S3DM-0010WW", "app=DimmerG3", "sleeping=false"]);

    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "endpoint");
    assert.strictEqual(endpointsOf(dev).length, 1);

});


test("running device: service query (PTR) at start, found via the answer", async () => {

    assert.deepStrictEqual(mdnsQueries, ["_shelly._tcp.local", "_http._tcp.local"], "queried once at start");

    let dev = await device("S1PMG3", { add: false });
    let hostname = dev.id.replace("shelly", "Shelly").toUpperCase().replace("SHELLY", "Shelly");   // mixed case like real devices

    await answer(dev.host, hostname);

    await waitFor(() => C_DEVICES.items.some((item) => item.labels.includes(`shelly-id=${dev.id}`) && item.labels.includes("gen=3")), 4000, "configured");
    dev.item = C_DEVICES.items.find((item) => item.labels.includes(`shelly-id=${dev.id}`));

    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "endpoint");

    // answer without A record & other http devices: ignored
    let before = C_DEVICES.items.length;
    await Promise.all(mdnsMatchers.filter(({ type }) => type === "PTR").map(({ cb, name }) => cb({ type: "PTR", data: `shellyplugmg3-aabbccddeeff.${name}` }, { answers: [], additionals: [] })));
    await answer("10.0.9.50", "HP-LaserJet-1234");
    await sleep(100);
    assert.strictEqual(C_DEVICES.items.length, before);

    // _shelly._tcp answer of an already known device: no duplicate
    await answer(dev.host, hostname, "_shelly._tcp.local");
    await sleep(100);
    assert.strictEqual(C_DEVICES.items.length, before);

});


test("new ip via mdns: interface updated, reconnected", async () => {

    let dev = await device("S1PMG3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");

    let host = "10.0.4.200";
    PORTS.set(host, dev.port);
    PORTS.delete(dev.host);

    await announce(host, `${dev.id}.local`);

    assert.strictEqual(dev.item.interfaces[0].settings.host, host);
    await waitFor(() => dev.clients.size === 1 && state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "reconnected");
    assert.strictEqual(endpointsOf(dev).length, 1, "no new endpoints");

});


test("adopts Gen2+ devices added by the gen1 plugin", async () => {

    let dev = await device("S2PMG3_SWITCH", { add: false });

    dev.item = await C_DEVICES.add({
        name: `${dev.id}.local`,
        interfaces: [{ type: "ETHERNET", settings: { host: dev.host, port: 80 } }],
        labels: ["shelly=true", "gen=undefined", "needs-config=true"]
    });

    await waitFor(() => dev.item.labels.includes("rpc=true") && dev.item.labels.includes("gen=3"), 4000, "adopted");
    await waitFor(() => endpointsOf(dev).length === 2, 4000, "endpoints");

});


test("battery device (H&T): connected only when awake, no AVAILABLE", async () => {

    let dev = await device("HTG3", { sleeping: true });

    await sleep(300);
    assert.strictEqual(dev.calls.length, 0, "no connection while asleep");

    await announce(dev.host, `${dev.id}.local`);
    await waitFor(() => endpointsOf(dev).length === 1 && state(endpointsOf(dev)[0], "TEMPERATURE") === 21.3, 4000, "values");

    let [endpoint] = endpointsOf(dev);
    assert.deepStrictEqual([state(endpoint, "HUMIDITY"), state(endpoint, "BATTERY"), state(endpoint, "EXTERNAL_POWER")], [48.3, 87, false]);
    assert.ok(!endpoint.states.some((s) => s.alias === "AVAILABLE"));

    // goes back to sleep
    dev.drop();
    await sleep(200);

    // wakes up again within the throttle time: ignored
    let calls = dev.calls.length;
    await announce(dev.host, `${dev.id}.local`);
    await sleep(300);
    assert.strictEqual(dev.calls.length, calls, "throttled");

});


test("authentication enabled: warning, no endpoints", async () => {
    let dev = await device("S1PMG3", { auth: true });
    await waitFor(() => LOG.some(([level, msg]) => level === "warn" && msg.includes("authentication enabled") && msg.includes(dev.item.name)), 4000, "warning");
    assert.strictEqual(endpointsOf(dev).length, 0);
});


test("invalid command params & removed device", async () => {

    let dev = await device("S2PMG3");
    await waitFor(() => state(endpointsOf(dev)[0], "AVAILABLE") === true, 4000, "connected");
    let [endpoint] = endpointsOf(dev);

    let res = await trigger(command(endpoint, "POSITION"), [{ key: "position", value: "abc" }]);
    assert.strictEqual(res.success, false);

    await C_DEVICES.remove(dev.item._id);
    await waitFor(() => dev.clients.size === 0, 2000, "disconnected");

});


test("no errors logged", () => {
    assert.deepStrictEqual(LOG.filter(([level]) => level === "error"), []);
});

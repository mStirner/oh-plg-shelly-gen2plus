// Building blocks: every OpenHaus endpoint of a Shelly Gen2+ device is one of these kinds.
// API: https://shelly-api-docs.shelly.cloud/gen2/
//
// Each kind has:
// - create(spec)                 -> { name, icon, states, commands } for a new endpoint
// - request(alias, params, spec) -> { method, params } for a command, or null
// - values(status, spec)         -> { ALIAS: value } from a (partial) status,
//                                   undefined = not in this status, no update
//
// spec = { kind, index, ... } (see lib/specs.js), status = Shelly.GetStatus / NotifyStatus params
//
// Aliases are the same as in the Gen1 plugin (ON, POWER, ENERGY, POSITION, ...)


// -------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------

/**
 * Read a value from a object by path, e.g. "aenergy.total"
 */
function pick(obj, path) {
    return String(path).split(".").reduce((value, key) => {
        return value === undefined || value === null ? undefined : value[key];
    }, obj);
}

function round(value, digits = 3) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return undefined;
    }
    let factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

// Wh (aenergy.total) -> kWh
function whToKwh(value) {
    return typeof value === "number" ? round(value / 1000) : undefined;
}

function bool(value) {
    return typeof value === "boolean" ? value : undefined;
}

// suffix for aliases/names of components with more than one instance, e.g. "temperature:1"
const suffix = (index) => (index > 0 ? `_${index}` : "");


// -------------------------------------------------------------------------
// states & commands
// -------------------------------------------------------------------------

const STATES = {
    on: () => ({ name: "On", alias: "ON", type: "boolean", value: false }),
    power: () => ({ name: "Power (W)", alias: "POWER", type: "number", min: -100000, max: 100000 }),
    energy: () => ({ name: "Energy (kWh)", alias: "ENERGY", type: "number", min: 0, max: 100000000 }),
    voltage: () => ({ name: "Voltage (V)", alias: "VOLTAGE", type: "number", min: 0, max: 1000 }),
    current: () => ({ name: "Current (A)", alias: "CURRENT", type: "number", min: 0, max: 1000 }),
    temperature: () => ({ name: "Device temperature (°C)", alias: "DEVICE_TEMPERATURE", type: "number", min: -100, max: 200 }),
    brightness: () => ({ name: "Brightness (%)", alias: "BRIGHTNESS", type: "number", min: 0, max: 100 }),
    available: () => ({ name: "Available", alias: "AVAILABLE", type: "boolean", value: false })
};

const COMMANDS = {
    on: () => ({ name: "On", alias: "ON", icon: "fa-solid fa-toggle-on" }),
    off: () => ({ name: "Off", alias: "OFF", icon: "fa-solid fa-toggle-off" }),
    toggle: () => ({ name: "Toggle", alias: "TOGGLE", icon: "fa-solid fa-repeat" })
};

// meter values of switch/cover/pm1 status objects
function meter(status) {
    return {
        POWER: round(pick(status, "apower")),
        ENERGY: whToKwh(pick(status, "aenergy.total")),
        VOLTAGE: round(pick(status, "voltage")),
        CURRENT: round(pick(status, "current"))
    };
}

const METER_STATES = () => [STATES.power(), STATES.energy(), STATES.voltage(), STATES.current()];


// -------------------------------------------------------------------------
// sensor fields: one sensor endpoint per device with all of them
// { component, alias, name, type, min, max, value(status of the component) }
// -------------------------------------------------------------------------

const FIELDS = {

    temperature: (index) => [{
        alias: `TEMPERATURE${suffix(index)}`,
        name: `Temperature${index > 0 ? ` ${index + 1}` : ""} (°C)`,
        type: "number", min: -100, max: 200,
        value: (s) => round(pick(s, "tC"), 1)
    }],

    humidity: (index) => [{
        alias: `HUMIDITY${suffix(index)}`,
        name: `Humidity${index > 0 ? ` ${index + 1}` : ""} (%)`,
        type: "number", min: 0, max: 100,
        value: (s) => round(pick(s, "rh"), 1)
    }],

    illuminance: (index) => [{
        alias: `LUX${suffix(index)}`,
        name: `Illuminance${index > 0 ? ` ${index + 1}` : ""} (lux)`,
        type: "number", min: 0, max: 200000,
        value: (s) => round(pick(s, "lux"), 1)
    }],

    devicepower: (index) => [{
        alias: `BATTERY${suffix(index)}`,
        name: "Battery (%)",
        type: "number", min: 0, max: 100,
        value: (s) => pick(s, "battery.percent")
    }, {
        alias: `EXTERNAL_POWER${suffix(index)}`,
        name: "External power",
        type: "boolean",
        value: (s) => bool(pick(s, "external.present"))
    }],

    // input in "switch" mode (state true/false), "button" mode: events only (EVENT)
    input: (index) => [{
        alias: `INPUT${suffix(index)}`,
        name: `Input ${index + 1}`,
        type: "boolean",
        value: (s) => bool(pick(s, "state"))
    }],

    // power meter (e.g. PM Mini Gen3)
    pm1: (index) => [{
        alias: `POWER${suffix(index)}`, name: "Power (W)", type: "number", min: -100000, max: 100000,
        value: (s) => round(pick(s, "apower"))
    }, {
        alias: `ENERGY${suffix(index)}`, name: "Energy (kWh)", type: "number", min: 0, max: 100000000,
        value: (s) => whToKwh(pick(s, "aenergy.total"))
    }, {
        alias: `VOLTAGE${suffix(index)}`, name: "Voltage (V)", type: "number", min: 0, max: 1000,
        value: (s) => round(pick(s, "voltage"))
    }, {
        alias: `CURRENT${suffix(index)}`, name: "Current (A)", type: "number", min: 0, max: 1000,
        value: (s) => round(pick(s, "current"))
    }]

};


// -------------------------------------------------------------------------
// kinds
// -------------------------------------------------------------------------

const KINDS = {


    // Switch.* (relays, plugs)
    switch: {
        create({ meter: hasMeter = false }) {
            return {
                name: "Switch",
                icon: "fa-solid fa-plug",
                states: [
                    STATES.on(),
                    ...(hasMeter ? [...METER_STATES(), STATES.temperature()] : []),
                    STATES.available()
                ],
                commands: [COMMANDS.on(), COMMANDS.off(), COMMANDS.toggle()]
            };
        },
        request(alias, params, { index }) {
            switch (alias) {
                case "ON":
                    return { method: "Switch.Set", params: { id: index, on: true } };
                case "OFF":
                    return { method: "Switch.Set", params: { id: index, on: false } };
                case "TOGGLE":
                    return { method: "Switch.Toggle", params: { id: index } };
                default:
                    return null;
            }
        },
        values(status, { index }) {

            let s = status[`switch:${index}`];

            if (!s) {
                return {};
            }

            return {
                ON: bool(s.output),
                ...meter(s),
                DEVICE_TEMPERATURE: round(pick(s, "temperature.tC"), 1)
            };

        }
    },


    // Cover.* (2PM in cover mode)
    cover: {
        create({ positioning = false }) {
            return {
                name: "Cover",
                icon: "fa-solid fa-scroll",
                states: [
                    // "open", "closed", "opening", "closing", "stopped", "calibrating"
                    { name: "State", alias: "STATE", type: "string" },
                    { name: "Position (%)", alias: "POSITION", type: "number", min: 0, max: 100 },
                    STATES.power(),
                    STATES.available()
                ],
                commands: [
                    { name: "Open", alias: "OPEN", icon: "fa-solid fa-arrow-up" },
                    { name: "Close", alias: "CLOSE", icon: "fa-solid fa-arrow-down" },
                    { name: "Stop", alias: "STOP", icon: "fa-solid fa-stop" },
                    ...(positioning ? [{
                        name: "Position",
                        alias: "POSITION",
                        params: [{ key: "position", type: "number", min: 0, max: 100 }]
                    }] : [])
                ]
            };
        },
        request(alias, params, { index }) {

            let method = { OPEN: "Cover.Open", CLOSE: "Cover.Close", STOP: "Cover.Stop" }[alias];

            if (method) {
                return { method, params: { id: index } };
            }

            if (alias === "POSITION" && Number.isFinite(Number(params.position))) {
                return { method: "Cover.GoToPosition", params: { id: index, pos: Math.round(Number(params.position)) } };
            }

            return null;

        },
        values(status, { index }) {

            let s = status[`cover:${index}`];

            if (!s) {
                return {};
            }

            let pos = pick(s, "current_pos");

            return {
                STATE: typeof s.state === "string" ? s.state : undefined,
                // null = not calibrated
                POSITION: typeof pos === "number" ? pos : undefined,
                POWER: round(pick(s, "apower"))
            };

        }
    },


    // Light.* (Dimmer Gen3)
    light: {
        create() {
            return {
                name: "Light",
                icon: "fa-solid fa-lightbulb",
                states: [
                    STATES.on(),
                    STATES.brightness(),
                    STATES.power(),
                    STATES.available()
                ],
                commands: [
                    COMMANDS.on(),
                    COMMANDS.off(),
                    COMMANDS.toggle(),
                    {
                        name: "Brightness",
                        alias: "BRIGHTNESS",
                        params: [{ key: "brightness", type: "number", min: 0, max: 100, classes: ["brightness-fader"] }]
                    }
                ]
            };
        },
        request(alias, params, { index }) {
            switch (alias) {
                case "ON":
                    return { method: "Light.Set", params: { id: index, on: true } };
                case "OFF":
                    return { method: "Light.Set", params: { id: index, on: false } };
                case "TOGGLE":
                    return { method: "Light.Toggle", params: { id: index } };
                case "BRIGHTNESS": {

                    let brightness = Number(params.brightness);

                    if (!Number.isFinite(brightness)) {
                        return null;
                    }

                    // 0 = off, the device keeps the last brightness
                    return brightness > 0
                        ? { method: "Light.Set", params: { id: index, on: true, brightness: Math.round(brightness) } }
                        : { method: "Light.Set", params: { id: index, on: false } };

                }
                default:
                    return null;
            }
        },
        values(status, { index }) {

            let s = status[`light:${index}`];

            if (!s) {
                return {};
            }

            return {
                ON: bool(s.output),
                BRIGHTNESS: typeof s.brightness === "number" ? Math.round(s.brightness) : undefined,
                POWER: round(pick(s, "apower"))
            };

        }
    },


    // all sensor components of a device (temperature, humidity, battery, inputs, pm1)
    sensor: {
        create({ components = [], events = false, sleeping = false }) {
            return {
                name: "Sensors",
                icon: "fa-solid fa-gauge",
                states: [
                    ...fields(components).map(({ alias, name, type, min, max }) => {
                        return type === "number" ? { alias, name, type, min, max } : { alias, name, type };
                    }),
                    // inputs in "button" mode: "input:0 single_push", ...
                    ...(events ? [{ name: "Last event", alias: "EVENT", type: "string" }] : []),
                    // battery devices sleep, there is no "available"
                    ...(sleeping ? [] : [STATES.available()])
                ],
                commands: []
            };
        },
        request() {
            return null;
        },
        values(status, { components = [] }) {

            let values = {};

            fields(components).forEach(({ component, alias, value }) => {
                if (status[component]) {
                    values[alias] = value(status[component]);
                }
            });

            return values;

        }
    }

};


/**
 * Sensor fields of components, e.g. ["temperature:0", "humidity:0", "devicepower:0"]
 */
function fields(components) {
    return components.flatMap((component) => {

        let [type, index = "0"] = component.split(":");

        return (FIELDS[type]?.(Number(index)) || []).map((field) => {
            return { component, ...field };
        });

    });
}


module.exports = {
    KINDS,
    FIELDS,
    STATES,
    pick,
    round,
    fields
};

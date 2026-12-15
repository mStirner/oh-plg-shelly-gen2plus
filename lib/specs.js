// Endpoint specs of a device from Shelly.GetStatus & Shelly.GetConfig
//
// - one endpoint per switch/cover/light instance ("switch:0", "switch:1", ...)
// - one "sensor" endpoint with all sensor components (temperature, humidity, battery, pm1, inputs)
//
// Inputs are only part of the sensor endpoint on devices without outputs (e.g. i4, H&T):
// on relays/dimmers/covers they are wired to the output anyway.

const { FIELDS } = require("./kinds.js");

const OUTPUTS = ["switch", "cover", "light"];


function components(status, type) {
    return Object.keys(status || {}).filter((key) => {
        return key.split(":")[0] === type;
    }).sort((a, b) => {
        return Number(a.split(":")[1]) - Number(b.split(":")[1]);
    });
}


/**
 * Battery device: wakes up, reports & sleeps (H&T, BLU, ...)
 */
function sleeping(status) {
    return typeof status?.sys?.wakeup_period === "number" && status.sys.wakeup_period > 0
        || !!status?.["devicepower:0"] && status["devicepower:0"]?.external?.present !== true;
}


/**
 * @param {Object} status Shelly.GetStatus
 * @param {Object} [config] Shelly.GetConfig
 * @returns {Object[]} specs: { kind, index, name, ... }
 */
function specs(status, config = {}) {

    let list = [];

    OUTPUTS.forEach((kind) => {
        components(status, kind).forEach((key) => {

            let index = Number(key.split(":")[1]);
            let s = status[key] || {};

            list.push({
                kind,
                index,
                name: config?.[key]?.name || null,
                meter: typeof s.apower === "number",
                positioning: s.pos_control === true
            });

        });
    });

    let outputs = list.length > 0;

    let sensors = Object.keys(FIELDS).filter((type) => {
        return type !== "input" || !outputs;
    }).flatMap((type) => {
        return components(status, type);
    });

    if (sensors.length > 0) {
        list.push({
            kind: "sensor",
            index: 0,
            name: null,
            components: sensors,
            // inputs in button mode send events (NotifyEvent) instead of a state
            events: !outputs && components(status, "input").some((key) => config?.[key]?.type === "button"),
            sleeping: sleeping(status)
        });
    }

    return list;

}


module.exports = {
    specs,
    sleeping,
    components
};

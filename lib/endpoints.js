// Create the endpoints of a device from its specs (lib/specs.js) and identify existing ones
//
// Endpoint labels: shelly=true, rpc=true, gen=<n>, model=<model>, component=<kind>, index=<n>
// The sensor endpoint stores its components as label too: components=temperature:0,humidity:0

const { KINDS } = require("./kinds.js");


function identify(endpoint) {

    let labels = endpoint.labels;
    let index = Number(labels.value("index") ?? 0);
    let components = labels.value("components");

    return {
        kind: labels.value("component") || null,
        index: Number.isInteger(index) ? index : 0,
        components: components ? String(components).split(",").filter(Boolean) : [],
        sleeping: labels.value("sleeping") === "true"
    };

}


module.exports = (logger, [
    C_ENDPOINTS
]) => {

    const pending = new Set();


    /**
     * All endpoints of a device created by this plugin
     */
    function of(device) {
        return C_ENDPOINTS.items.filter((endpoint) => {
            return endpoint.device === device._id && endpoint.labels.includes("rpc=true");
        });
    }


    function find(device, spec) {
        return of(device).find((endpoint) => {
            let { kind, index } = identify(endpoint);
            return kind === spec.kind && index === spec.index;
        });
    }


    function name(device, spec, specs) {

        if (spec.name) {
            return spec.name;
        }

        let { name } = KINDS[spec.kind].create(spec);
        let same = specs.filter(({ kind }) => kind === spec.kind).length;
        let outputs = specs.filter(({ kind }) => kind !== "sensor").length;

        // single output: the device name, e.g. "Küche Licht"
        if (spec.kind !== "sensor" && outputs === 1) {
            return device.name;
        }

        // sensor only device (H&T, i4): the device name
        if (spec.kind === "sensor" && outputs === 0) {
            return device.name;
        }

        return same > 1 ? `${device.name} ${name} ${spec.index + 1}` : `${device.name} ${name}`;

    }


    /**
     * Add missing endpoints of a device
     *
     * @param {Object} device Device item
     * @param {Object[]} specs lib/specs.js
     * @param {Object} info Shelly.GetDeviceInfo
     *
     * @returns {Promise<Object[]>} added endpoints
     */
    async function reconcile(device, specs, info = {}) {

        if (pending.has(device._id)) {
            return [];
        }

        pending.add(device._id);

        try {

            let iface = device.interfaces[0];
            let added = [];

            for (let spec of specs) {

                if (!KINDS[spec.kind] || find(device, spec)) {
                    continue;
                }

                let { icon, states, commands } = KINDS[spec.kind].create(spec);

                let endpoint = await C_ENDPOINTS.add({
                    name: name(device, spec, specs),
                    device: device._id,
                    icon,
                    states,
                    commands: commands.map((cmd) => {
                        return {
                            ...cmd,
                            interface: iface._id
                        };
                    }),
                    labels: [
                        "shelly=true",
                        "rpc=true",
                        `gen=${info.gen ?? device.labels.value("gen")}`,
                        `model=${info.model ?? device.labels.value("model")}`,
                        `component=${spec.kind}`,
                        `index=${spec.index}`,
                        ...(spec.kind === "sensor" ? [
                            `components=${spec.components.join(",")}`,
                            `sleeping=${!!spec.sleeping}`
                        ] : [])
                    ]
                });

                added.push(endpoint);

            }

            if (added.length > 0) {
                logger.info(`${added.length} endpoint(s) for "${device.name}" (${info.model ?? "?"}) created`);
            }

            return added;

        } finally {

            pending.delete(device._id);

        }

    }


    return {
        of,
        find,
        identify,
        reconcile
    };

};

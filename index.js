const { EventEmitter } = require("events");


module.exports = (info, logger, init) => {
    return init([
        "devices",
        "endpoints",
        "mdns"
    ], (scope, [
        C_DEVICES,
        C_ENDPOINTS,
        C_MDNS
    ]) => {

        const events = new EventEmitter();

        // device _id -> Connection
        const connections = new Map();

        const endpoints = require("./lib/endpoints.js")(logger, [
            C_ENDPOINTS
        ]);

        const { Connection } = require("./lib/connection.js")(logger, endpoints);


        // every configured device: one websocket connection (battery devices: when awake)
        const setup = (device) => {

            if (connections.has(device._id) || device.labels.includes("needs-config=true")) {
                return;
            }

            if (device.enabled === false) {
                logger.debug(`Device "${device.name}" is disabled`);
                return;
            }

            let connection = new Connection(device);

            connections.set(device._id, connection);
            connection.start();

        };

        const teardown = (device) => {
            connections.get(device?._id)?.stop();
            connections.delete(device?._id);
        };


        require("./lib/commands.js")(logger, [
            C_ENDPOINTS
        ], endpoints, connections);

        require("./autodiscover.js")(logger, [
            C_DEVICES,
            C_MDNS
        ], events);

        C_DEVICES.found({
            labels: [
                "shelly=true",
                "rpc=true"
            ]
        }, setup);

        // first configuration done by autodiscover.js (labels changed, found() fires only on add)
        events.on("configured", (device) => {
            setup(device);
            connections.get(device._id)?.wake();
        });

        // battery device woke up
        events.on("seen", (device) => {
            connections.get(device._id)?.wake();
        });

        // new ip: connect to the new one
        events.on("moved", (device) => {
            teardown(device);
            setup(device);
        });

        C_DEVICES.events.on("remove", teardown);

    });
};

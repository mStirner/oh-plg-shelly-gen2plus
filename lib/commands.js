// Command handlers for all endpoints of this plugin
// The new states come with NotifyStatus from the device, no refresh needed.

const { KINDS } = require("./kinds.js");


module.exports = (logger, [
    C_ENDPOINTS
], endpoints, connections) => {

    C_ENDPOINTS.found({
        labels: [
            "shelly=true",
            "rpc=true"
        ]
    }, (endpoint) => {
        try {

            let spec = endpoints.identify(endpoint);
            let kind = KINDS[spec.kind];

            if (!kind) {
                logger.warn(`Endpoint "${endpoint.name}": component "${spec.kind}" not supported, commands not handled`);
                return;
            }

            endpoint.commands.forEach((command) => {
                // new handler signature (backend #504): ({ params }, done)
                command.setHandler(({ params }, done) => {

                    let req = kind.request(command.alias, params?.lean?.() || {}, spec);

                    if (!req) {
                        let err = new Error(`Command "${command.alias}" not supported or missing params`);
                        err.code = "EINVALID";
                        return done(err, false);
                    }

                    let connection = connections.get(endpoint.device);

                    if (!connection) {
                        let err = new Error(`Device of "${endpoint.name}" not set up`);
                        err.code = "ENODEVICE";
                        return done(err, false);
                    }

                    logger.debug(`"${endpoint.name}" ${command.alias}: ${req.method} ${JSON.stringify(req.params)}`);

                    connection.call(req.method, req.params).then(() => {

                        done(null, true);

                    }).catch((err) => {

                        logger.warn(`Command "${command.alias}" on "${endpoint.name}" failed: ${err.message}`);
                        done(err, false);

                    });

                });
            });

        } catch (err) {

            logger.error(err, `Could not setup command handling for "${endpoint.name}"`);

        }
    });

};

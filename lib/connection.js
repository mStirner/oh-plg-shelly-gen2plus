// One connection per configured device: WebSocket RPC, endpoints & states
//
// - always on devices: connected all the time, states from NotifyStatus (no polling),
//   AVAILABLE = connection state, reconnect with backoff
// - battery devices ("sleeping"): connected when they wake up (mdns announcement),
//   the device closes the connection when it goes back to sleep

const { Rpc } = require("./rpc.js");
const { KINDS } = require("./kinds.js");
const { specs } = require("./specs.js");

// battery devices: ignore further mdns announcements for some time after a wake up
const WAKE_THROTTLE = 10 * 1000;


module.exports = (logger, endpoints) => {

    class Connection {

        constructor(device) {

            this.device = device;
            this.sleeping = device.labels.value("sleeping") === "true";
            this.woken = 0;
            this.authWarned = false;
            this.ready = false;

            this.rpc = new Rpc(device.interfaces[0], {
                logger,
                name: device.name,
                reconnect: !this.sleeping
            });

            this.rpc.on("open", (info) => {
                this.open(info).catch((err) => {
                    logger.warn(`Could not set up "${this.device.name}": ${err.message}`);
                });
            });

            this.rpc.on("notify", (method, params) => {
                this.notify(method, params);
            });

            this.rpc.on("close", () => {

                this.ready = false;

                if (!this.sleeping) {
                    logger.debug(`Connection to "${this.device.name}" lost, reconnecting`);
                    this.available(false);
                }

            });

        }

        start() {
            if (!this.sleeping) {
                this.rpc.start();
            }
        }

        stop() {
            this.rpc.stop();
        }

        /**
         * Battery device announced itself (mdns): connect while it is awake
         */
        wake() {

            if (!this.sleeping || this.rpc.connected || Date.now() - this.woken < WAKE_THROTTLE) {
                return;
            }

            this.woken = Date.now();

            logger.debug(`Battery device "${this.device.name}" woke up`);

            this.rpc.start();

        }

        async open(info) {

            if (info?.auth_en) {

                if (!this.authWarned) {
                    logger.warn(`Device "${this.device.name}" has authentication enabled, this is not supported yet`);
                    this.authWarned = true;
                }

                return;

            }

            let config = await this.rpc.call("Shelly.GetConfig");
            let status = await this.rpc.call("Shelly.GetStatus");

            await endpoints.reconcile(this.device, specs(status, config), info);

            this.ready = true;
            this.apply(status);
            this.available(true);

            logger.debug(`"${this.device.name}" connected (${info?.model}, fw ${info?.ver})`);

        }

        notify(method, params) {

            if (method === "NotifyStatus" || method === "NotifyFullStatus") {
                return this.apply(params);
            }

            if (method === "NotifyEvent") {
                (params?.events || []).forEach(({ component, event }) => {

                    if (!String(component).startsWith("input:") || !event) {
                        return;
                    }

                    endpoints.of(this.device).forEach((endpoint) => {
                        if (endpoints.identify(endpoint).kind === "sensor") {
                            this.event(endpoint, `${component} ${event}`);
                        }
                    });

                });
            }

        }

        /**
         * Button event -> EVENT state, one state change per event (in order)
         *
         * The state notifies with process.nextTick() & its current value: every set needs its own tick.
         * The same event twice (e.g. two single pushes) would be no change: reset to null first.
         */
        event(endpoint, value) {

            const tick = () => new Promise((done) => setImmediate(done));

            this.queue = (this.queue || Promise.resolve()).then(async () => {

                let state = endpoint.states.find((state) => state.alias === "EVENT");

                if (!state) {
                    return;
                }

                if (state.value === value) {
                    this.set(endpoint, "EVENT", null);
                    await tick();
                }

                this.set(endpoint, "EVENT", value);
                await tick();

            }).catch((err) => {
                logger.debug(`"${endpoint.name}": event ${value} not set: ${err.message}`);
            });

        }

        /**
         * (Partial) status -> state values
         */
        apply(status) {

            if (!status || typeof status !== "object") {
                return;
            }

            endpoints.of(this.device).forEach((endpoint) => {

                let spec = endpoints.identify(endpoint);
                let kind = KINDS[spec.kind];

                if (!kind) {
                    return;
                }

                let values = kind.values(status, spec);

                Object.keys(values).forEach((alias) => {
                    this.set(endpoint, alias, values[alias]);
                });

            });

        }

        set(endpoint, alias, value) {

            if (value === undefined) {
                return;
            }

            let state = endpoint.states.find((state) => state.alias === alias);

            if (!state || state.value === value) {
                return;
            }

            try {
                state.value = value;
            } catch (err) {
                logger.debug(`"${endpoint.name}": invalid value for ${alias}: ${value} (${err.message})`);
            }

        }

        available(value) {
            endpoints.of(this.device).forEach((endpoint) => {
                this.set(endpoint, "AVAILABLE", value);
            });
        }

        call(method, params) {
            return this.rpc.call(method, params);
        }

    }

    return {
        Connection
    };

};

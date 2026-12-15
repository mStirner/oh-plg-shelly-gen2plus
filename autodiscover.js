// mDNS discovery & first configuration of new devices
//
// Shelly Gen2+ devices announce themselves as <app>-<mac>.local, e.g.
//   shelly1pmg3-34987a1b2c3d.local   (Gen3)
//   shellyplus1pm-a8032ab12345.local (Gen2 Plus/Pro, same RPC API)
// Gen1 devices (shelly1pm-ABC123.local, shellyswitch25-...) are left to the Gen1 plugin.

const { Rpc } = require("./lib/rpc.js");
const { sleeping } = require("./lib/specs.js");

// device id = hostname without ".local"
const RPC_HOSTNAME = /^shelly([a-z0-9]*g[2-9]|plus[a-z0-9]*|pro[a-z0-9]*|pmmini[a-z0-9]*|1mini[a-z0-9]*|wall[a-z0-9]*)-[0-9a-f]{6,}$/i;

const CONFIGURE_TIMEOUT = 15 * 1000;

// Gen2+ devices answer queries for their services (PTR), the "shelly*.local" A records
// are only announced (boot, wifi reconnect): ask regularly to find running devices.
// "_http._tcp": every Gen2+ device (e.g. Plug M Gen3: instance "shellyplugmg3-b81f3f49d4f8"),
// answers of other http devices (printers, ...) are filtered by the hostname
const SERVICES = ["_shelly._tcp.local", "_http._tcp.local"];
const QUERY_INTERVAL = 10 * 60 * 1000;


function rpcHostname(name) {
    return RPC_HOSTNAME.test(String(name || "").replace(/\.local\.?$/i, ""));
}


/**
 * Connect once, fetch Shelly.GetDeviceInfo & Shelly.GetStatus
 */
function probe(iface, logger, name) {
    return new Promise((resolve, reject) => {

        let rpc = new Rpc(iface, { logger, name, reconnect: false });

        let timer = setTimeout(() => {
            rpc.stop();
            reject(new Error(`no answer within ${CONFIGURE_TIMEOUT / 1000}s`));
        }, CONFIGURE_TIMEOUT);

        rpc.once("open", async (info) => {

            let status = null;

            try {
                status = info?.auth_en ? null : await rpc.call("Shelly.GetStatus");
            } catch (err) {
                logger.debug(`${name}: Shelly.GetStatus failed: ${err.message}`);
            }

            clearTimeout(timer);
            rpc.stop();
            resolve({ info, status });

        });

        rpc.once("close", () => {
            // closed before "open" (e.g. Gen1 device without /rpc): reject
            clearTimeout(timer);
            reject(new Error("connection closed"));
        });

        rpc.start();

    });
}


module.exports = (logger, [
    C_DEVICES,
    C_MDNS
], events) => {

    const pending = new Set();


    // new device (added below or by the gen1 plugin): Shelly.GetDeviceInfo -> name & labels
    const configure = async (device) => {

        if (pending.has(device._id)) {
            return;
        }

        pending.add(device._id);

        let iface = device.interfaces[0];

        try {

            let { info, status } = await probe(iface, logger, device.name);

            if (!info?.gen || info.gen < 2) {
                return logger.debug(`Device "${device.name}" is not a Gen2+ (RPC) device`);
            }

            if (info.auth_en) {
                logger.warn(`Device "${device.name}" has authentication enabled, this is not supported yet`);
            }

            // H&T, BLU, ...: battery, connected only when awake
            let battery = sleeping(status);

            await C_DEVICES.update(device._id, {
                name: info.name || device.name,
                meta: {
                    manufacturer: "Shelly",
                    model: info.model || null,
                    revision: null,
                    serial: info.mac || null
                },
                interfaces: [
                    iface
                ],
                labels: [
                    "shelly=true",
                    "rpc=true",
                    `gen=${info.gen}`,
                    `shelly-id=${info.id}`,
                    `model=${info.model}`,
                    `app=${info.app}`,
                    `sleeping=${battery}`
                ]
            });

            logger.info(`Shelly "${info.name || info.id}" (${info.app}, Gen${info.gen}) added`);

            events.emit("configured", device);

        } catch (err) {

            logger.warn(`Could not configure "${device.name}" (${iface?.settings?.host}): ${err.message}. It is configured on the next mdns announcement`);

        } finally {

            pending.delete(device._id);

        }

    };


    C_DEVICES.found({
        labels: [
            "shelly=true",
            "rpc=true",
            "needs-config=true"
        ]
    }, configure);


    // added by the gen1 plugin (it adds every shelly*.local): take over Gen2+ devices
    C_DEVICES.found({
        labels: [
            "shelly=true",
            "gen=undefined",
            "needs-config=true"
        ]
    }, (device) => {
        if (rpcHostname(device.name)) {
            configure(device);
        }
    });


    // device announced: hostname ("shelly1pmg3-34987a1b2c3d") & ip
    const announced = async (name, host) => {

        let id = String(name || "").replace(/\.local\.?$/i, "").toLowerCase();

        if (!rpcHostname(id) || !host) {
            return;
        }

        try {

            let exists = C_DEVICES.items.find((device) => {
                return device.labels.includes(`shelly-id=${id}`)
                    || device.labels.includes("shelly=true") && device.interfaces[0]?.settings?.host === host;
            });

            if (exists) {

                let iface = exists.interfaces[0];

                // new ip (dhcp): update the interface
                if (iface && iface.settings.host !== host && exists.labels.includes(`shelly-id=${id}`)) {

                    logger.info(`Shelly "${exists.name}" has a new ip: ${iface.settings.host} -> ${host}`);

                    iface.settings.host = host;

                    await C_DEVICES.update(exists._id, {
                        interfaces: [iface]
                    });

                    events.emit("moved", exists);

                }

                // needs-config: retry (e.g. was asleep/offline on the first try)
                if (exists.labels.includes("needs-config=true") && exists.labels.includes("rpc=true")) {
                    configure(exists);
                }

                // battery devices announce themselves when they wake up
                events.emit("seen", exists);

                return;

            }

            if (pending.has(id)) {
                return;
            }

            pending.add(id);

            try {
                await C_DEVICES.add({
                    name: id,
                    icon: "fa-solid fa-microchip",
                    interfaces: [{
                        type: "ETHERNET",
                        settings: {
                            host,
                            port: 80
                        }
                    }],
                    labels: [
                        "shelly=true",
                        "rpc=true",
                        `shelly-id=${id}`,
                        "needs-config=true"
                    ]
                });
            } finally {
                pending.delete(id);
            }

        } catch (err) {

            logger.error(err, `Could not handle mdns record ${name} (${host})`);

        }

    };


    const add = async (filter) => {
        try {

            await C_MDNS.add(filter);

        } catch (err) {

            logger.error(err, `Could not add mdns record "${filter.name}" (${filter.type})`);

        }
    };


    // announcements: A record "shelly1pmg3-34987a1b2c3d.local" -> ip
    C_MDNS.found({
        name: "shelly*.local",
        type: "A"
    }, (record) => {
        record.match(({ data, name }) => {
            return announced(name, data);
        });
    }, add);


    // answers to the service queries: PTR "_http._tcp.local" -> "shellyplugmg3-b81f3f49d4f8._http._tcp.local",
    // the ip is in the additional records (A, "ShellyPlugMG3-B81F3F49D4F8.local") of the same packet
    SERVICES.forEach((service) => {
        C_MDNS.found({
            name: service,
            type: "PTR"
        }, (record) => {

            record.match((answer, packet) => {

                let instance = String(answer?.data || "");
                let name = instance.split(`.${service}`)[0];

                if (!rpcHostname(name)) {
                    return;
                }

                let a = [...(packet?.answers || []), ...(packet?.additionals || [])].find((rec) => {
                    return rec.type === "A" && String(rec.name).toLowerCase().startsWith(`${name.toLowerCase()}.`);
                });

                if (!a) {
                    return logger.trace(`No A record for ${instance} in the answer`);
                }

                return announced(name, a.data);

            });

            // running devices: ask now & regularly
            const query = () => {
                try {
                    record.query?.();
                } catch (err) {
                    logger.debug(`Could not query ${service}: ${err.message}`);
                }
            };

            query();
            setInterval(query, QUERY_INTERVAL).unref?.();

        }, add);
    });

};

module.exports.rpcHostname = rpcHostname;

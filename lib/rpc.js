// JSON-RPC client for Shelly Gen2+ devices over WebSocket (ws://<device>/rpc)
// API: https://shelly-api-docs.shelly.cloud/gen2/General/RPCProtocol
//
// The connection runs over the device interface (`iface.bridge()`), like every
// other connection of OpenHaus (connector). The device sends notifications
// (NotifyStatus, NotifyFullStatus, NotifyEvent) to clients that made at least
// one request with a `src`, so `Shelly.GetDeviceInfo` is called right after connect.
//
// Events:
// - "open"                  connected & first request done
// - "close"                 connection lost (reconnects if enabled)
// - "notify" (method, params)

const { EventEmitter } = require("events");
const { randomBytes } = require("crypto");
const WebSocket = require("ws");

// reconnect delays in seconds, the last one repeats
const RECONNECT = [1, 2, 5, 10, 30, 60];


/**
 * Socket of the device interface, with the methods the http client/ws expect
 */
function socket(iface) {

    let sock = iface.bridge();

    ["ref", "unref", "setKeepAlive", "setTimeout", "setNoDelay"].forEach((fnc) => {
        if (typeof sock[fnc] !== "function") {
            sock[fnc] = () => sock;
        }
    });

    return sock;

}


class RpcError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}


class Rpc extends EventEmitter {

    /**
     * @param {Object} iface Device interface (ETHERNET, host/port of the device)
     * @param {Object} [options]
     * @param {Number} [options.timeout=5000] Request timeout in ms
     * @param {Boolean} [options.reconnect=true] Reconnect when the connection is lost
     * @param {Object} [options.logger]
     */
    constructor(iface, { timeout = 5000, reconnect = true, logger = null, name = null } = {}) {

        super();

        this.iface = iface;
        this.timeout = timeout;
        this.reconnect = reconnect;
        this.logger = logger;
        this.name = name || iface?.settings?.host;

        // own id, the device answers & notifies to it
        this.src = `openhaus-${randomBytes(4).toString("hex")}`;

        this.ws = null;
        this.id = 0;
        this.pending = new Map();
        this.connected = false;
        this.stopped = true;
        this.attempt = 0;
        this.timer = null;

    }

    start() {

        if (!this.stopped) {
            return;
        }

        this.stopped = false;
        this.connect();

    }

    stop() {

        this.stopped = true;
        clearTimeout(this.timer);

        if (this.ws) {
            this.ws.removeAllListeners();
            this.ws.on("error", () => { });
            this.ws.terminate();
            this.ws = null;
        }

        this.closed(new RpcError("Connection stopped", "ESTOPPED"));

    }

    connect() {

        clearTimeout(this.timer);

        let { host, port = 80 } = this.iface.settings;

        let ws = this.ws = new WebSocket(`ws://${host}:${port}/rpc`, {
            createConnection: () => socket(this.iface),
            handshakeTimeout: this.timeout,
            perMessageDeflate: false
        });

        ws.on("open", () => {

            this.connected = true;
            this.attempt = 0;

            // first request with `src`: the device sends notifications from now on
            this.call("Shelly.GetDeviceInfo").then((info) => {
                this.emit("open", info);
            }).catch((err) => {
                this.logger?.debug(`${this.name}: Shelly.GetDeviceInfo failed: ${err.message}`);
                ws.terminate();
            });

        });

        ws.on("message", (data) => {
            this.message(data);
        });

        ws.on("error", (err) => {
            this.logger?.trace(`${this.name}: websocket error: ${err.message}`);
        });

        ws.on("close", () => {

            if (this.ws !== ws) {
                return;
            }

            this.ws = null;

            let was = this.connected;

            this.closed(new RpcError("Connection closed", "ECLOSED"));

            if (was) {
                this.emit("close");
            }

            if (!this.stopped && this.reconnect) {

                let delay = RECONNECT[Math.min(this.attempt, RECONNECT.length - 1)];
                this.attempt += 1;

                this.timer = setTimeout(() => {
                    if (!this.stopped) {
                        this.connect();
                    }
                }, delay * 1000);

            } else if (!this.reconnect) {

                this.stopped = true;

            }

        });

    }

    closed(err) {

        this.connected = false;

        this.pending.forEach(({ reject, timer }) => {
            clearTimeout(timer);
            reject(err);
        });

        this.pending.clear();

    }

    message(data) {

        let msg = null;

        try {
            msg = JSON.parse(String(data));
        } catch (err) {
            this.logger?.debug(`${this.name}: invalid message: ${String(data).slice(0, 200)}`);
            return;
        }

        // response to a request
        if (msg.id !== undefined && this.pending.has(msg.id)) {

            let { resolve, reject, timer, method } = this.pending.get(msg.id);

            clearTimeout(timer);
            this.pending.delete(msg.id);

            if (msg.error) {

                let { code, message } = msg.error;

                // 401: authentication ("restrict login") enabled
                reject(new RpcError(`${method}: ${message || "error"} (${code})`, code === 401 ? "EAUTH" : code));

            } else {

                resolve(msg.result);

            }

            return;

        }

        // notification
        if (msg.method) {
            this.emit("notify", msg.method, msg.params || {});
        }

    }

    /**
     * Call a RPC method
     * @param {String} method e.g. "Switch.Set"
     * @param {Object} [params]
     * @returns {Promise<Object>} result
     */
    call(method, params) {
        return new Promise((resolve, reject) => {

            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                return reject(new RpcError(`"${this.name}" not connected`, "ENOTCONNECTED"));
            }

            let id = ++this.id;

            let timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new RpcError(`${method}: timeout after ${this.timeout}ms`, "ETIMEDOUT"));
            }, this.timeout);

            this.pending.set(id, { resolve, reject, timer, method });

            this.ws.send(JSON.stringify({
                jsonrpc: "2.0",
                id,
                src: this.src,
                method,
                ...(params ? { params } : {})
            }), (err) => {
                if (err && this.pending.has(id)) {
                    clearTimeout(timer);
                    this.pending.delete(id);
                    reject(err);
                }
            });

        });
    }

}


module.exports = {
    Rpc,
    RpcError,
    socket
};

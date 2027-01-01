"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const adapter_core_1 = require("@iobroker/adapter-core");
const node_fs_1 = require("node:fs");
const MQTTServer_1 = __importDefault(require("./lib/MQTTServer"));
const securityChecker_1 = require("./lib/securityChecker");
const health_1 = require("./lib/health");
const common_1 = require("./lib/common");
class MQTT extends adapter_core_1.Adapter {
    checkTimeout = null;
    messageboxRegex = new RegExp('\\.messagebox$');
    states = {};
    /** States the "publish" mask excludes with "!" (#157) */
    publishExclusions = [];
    server = null;
    client = null;
    constructor(options) {
        super({
            ...options,
            name: 'mqtt',
        });
        this.on('ready', this.onReady);
        this.on('stateChange', this.onStateChange);
        this.on('objectChange', this.onObjectChange);
        this.on('message', this.onMessage);
        this.on('unload', this.onUnload);
    }
    onReady = async () => {
        this.config.maxTopicLength ||= 255;
        // Existing installations have no value stored => keep the previous behavior
        this.config.payloadParsing ||= 'full';
        if (this.config.type === 'client') {
            // it takes a moment, so the slave of a redundant pair has it before it takes over
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- the same as in main()
            require('./lib/MQTTClient');
        }
        // On the slave of a redundant pair everything is loaded, but it connects when its host is the master
        await this.redundancy?.whenActive?.();
        if (this.config.doNotCreateClientObjects) {
            // delete all server connection information
            const states = await this.getStatesAsync('info.clients.*');
            for (const id in states) {
                await this.delForeignObjectAsync(id);
            }
        }
        // update connected clients
        if (this.config.type === 'server') {
            const channel = await this.getObjectAsync('info.clients');
            if (!channel) {
                await this.setObjectAsync('info.clients', {
                    type: 'channel',
                    common: {
                        name: 'Clients',
                        role: 'info',
                    },
                    native: {},
                });
            }
        }
        if (this.config.ssl && this.config.type === 'server') {
            // Load certificates
            try {
                this.config.certificates = (await this.getCertificatesAsync())[0];
            }
            catch (e) {
                // without this the rejection ends the adapter and the controller restarts it again and again
                this.log.error(`"Secure" is on, but the certificates cannot be loaded (${e instanceof Error ? e.message : String(e)}). Select the public and private certificate in the instance settings. The server is not started`);
                return;
            }
        }
        else if (this.config.ssl && this.config.certPublic && this.config.certPrivate) {
            // Client mode: the certificate of this client, for a broker that asks for one (#202)
            try {
                this.config.certificates = (await this.getCertificatesAsync())[0];
            }
            catch (e) {
                this.log.error(`Cannot load the client certificate "${this.config.certPublic}": ${e instanceof Error ? e.message : String(e)}. Connecting without it`);
            }
        }
        // User and password from the central credential storage (#673)
        if (this.config.credentialId && !(await this.readCredentials())) {
            return;
        }
        // Start
        await this.main();
    };
    /**
     * Takes user name and password from the credentials selected in the instance configuration
     * (managed in admin under Settings → Credentials). A change of these credentials restarts the instance.
     *
     * @returns false if the credentials cannot be used. The instance is not started then, so the server
     *          does not run without authentication.
     */
    async readCredentials() {
        const id = this.config.credentialId;
        try {
            await adapter_core_1.Credentials.subscribeCredentials(this, id, () => {
                this.log.info(`Credentials "${id}" were changed. Restarting...`);
                this.restart();
            });
            const credentials = await adapter_core_1.Credentials.getCredentials(this, id);
            if (!credentials.values.login) {
                throw new Error('they have no login. Select credentials with login and password');
            }
            this.config.user = credentials.values.login;
            this.config.pass = credentials.values.password || '';
            this.log.info(`Using user name and password of the credentials "${credentials.name || id}"`);
            return true;
        }
        catch (e) {
            this.log.error(`Cannot use the credentials "${id}": ${e.message}. The instance is not started.`);
            return false;
        }
    }
    async main() {
        this.config.forceCleanSession ||= 'no'; // default
        // Settings that are corrected once. They are written together, so the instance restarts only once.
        const fixedSettings = {};
        // Keep alive could not be set in the admin until 9.2.0, so 1000 seconds is the untouched old
        // default: a lost broker was noticed only after about 25 minutes (#339, #508)
        if (this.config.type === 'client' && Number(this.config.keepalive) === 1000) {
            this.log.warn('Default "keepalive" setting changed from 1000 to 60 seconds. Restarting...');
            fixedSettings.keepalive = 60;
        }
        // The default "publish" mask "mqtt.0.*" of a new instance is changed to the own instance (#702)
        const publishFix = (0, common_1.publishDefaultFix)(this.config.publish, this.instance, this.namespace, this.config.publishDefaultChecked);
        if (publishFix) {
            if (publishFix.publish) {
                this.log.warn(`Default "publish" setting changed to "${publishFix.publish}". Restarting...`);
            }
            else {
                this.log.info('Default "publish" setting checked once. Restarting...');
            }
            Object.assign(fixedSettings, publishFix);
        }
        // "Publish states on subscribe" was a checkbox up to 9.3.0 and is a select now (#314)
        const replayFix = (0, common_1.publishOnSubscribeFix)(this.config.publishOnSubscribe);
        if (replayFix) {
            this.log.info(`Setting "publishOnSubscribe" changed from "${String(this.config.publishOnSubscribe)}" to "${replayFix.publishOnSubscribe}". Restarting...`);
            Object.assign(fixedSettings, replayFix);
        }
        if (Object.keys(fixedSettings).length) {
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: fixedSettings });
            return; // Adapter will be restarted soon, no need to initialize now
        }
        // Files of this instance (binary topics, the list of retained topics) can only be stored
        // below an object of type "meta" with the name of the instance
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'Files of this instance', type: 'meta.user' },
            native: {},
        });
        // Objects deleted by the user: the topics have to create them again (see onObjectChange)
        await this.subscribeObjectsAsync('*');
        // Entries with "!" in front are not published (#157)
        const { patterns, exclusions } = (0, common_1.parsePublishMask)(this.config.publish);
        this.publishExclusions = exclusions;
        if (exclusions.length) {
            this.log.info(`Not publishing: ${this.config.publish
                .split(',')
                .map(p => p.trim())
                .filter(p => p.startsWith('!'))
                .join(', ')}`);
        }
        // Subscribe on own variables to publish it.
        // "doNotSubscribeOwnStates" (client mode) skips this so states that were created from
        // received broker messages are not published back to the broker (loop protection, #414).
        if (this.config.type === 'client' && !this.config.doNotSubscribeOwnStates) {
            await this.subscribeForeignStatesAsync(`${this.namespace}.*`);
            await this.readStatesForPattern(`${this.namespace}.*`);
        }
        if (patterns.length) {
            for (const { pattern, original } of patterns) {
                if (this.config.type === 'client' &&
                    (pattern === `${this.namespace}.*` ||
                        (!this.config.doNotSubscribeOwnStates && pattern.startsWith(`${this.namespace}.`)))) {
                    // already covered by the subscription of the own states above; subscribing it
                    // again would deliver every change twice (#746)
                    continue;
                }
                if (pattern !== original && this.config.type !== 'client') {
                    this.log.warn(`Used MQTT notation for ioBroker in pattern "${original}": use "${pattern}" notation`);
                }
                await this.subscribeForeignStatesAsync(pattern);
                await this.readStatesForPattern(pattern);
            }
        }
        else if (this.config.type !== 'client') {
            this.log.warn(`No ioBroker changes will be published to the clients. Set the "publish" option in the adapter settings to subscribe for relevant changes.`);
        }
        this.config.defaultQoS = (parseInt(this.config.defaultQoS, 10) || 0);
        this.config.retain = this.config.retain === 'true' || this.config.retain === true;
        this.config.persistent =
            this.config.persistent === 'true' || this.config.persistent === true;
        this.config.retransmitInterval = parseInt(this.config.retransmitInterval, 10) || 2000;
        this.config.retransmitCount = parseInt(this.config.retransmitCount, 10) || 10;
        // seconds, 0 = off (#371)
        this.config.republishInterval = Math.max(0, parseInt(this.config.republishInterval, 10) || 0);
        // Loop protection window (#414). A value received from the broker is not published back
        // within this time. Default 2000 ms; an explicit 0 disables the protection.
        this.config.noEchoInterval = parseInt(this.config.noEchoInterval, 10);
        if (isNaN(this.config.noEchoInterval)) {
            this.config.noEchoInterval = 2000;
        }
        if (this.config.retransmitInterval < this.config.sendInterval) {
            this.config.retransmitInterval = this.config.sendInterval * 5;
        }
        // Topics to write to before anything was received on them (#402)
        await (0, common_1.createConfiguredTopics)(this, this.config.createTopics, this.config.prefix, this.config.dotToUnderscore, {});
        // If no subscription, start client or server
        if (this.config.type === 'client') {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- Keep the client library out of server mode.
            const { default: Client } = require('./lib/MQTTClient');
            this.config.clientId = this.config.clientId || `${this.host || 'mqtt'}.${this.namespace}`;
            this.client = new Client(this, this.states);
        }
        else {
            this.server = new MQTTServer_1.default(this, this.states);
            if (!this.config.doNotCheckPublicIP && (!this.config.user || !this.config.pass)) {
                this.checkTimeout = this.setTimeout(async () => {
                    this.checkTimeout = null;
                    try {
                        await (0, securityChecker_1.checkPublicIP)(this.config.port, this.config.ssl);
                    }
                    catch (e) {
                        // this supported first from js-controller 5.0.
                        this.sendToHost(`system.host.${this.host}`, 'addNotification', {
                            scope: 'system',
                            category: 'securityIssues',
                            message: 'Your mqtt instance is accessible from the internet without any protection. ' +
                                'Please enable authentication or disable the access from the internet.',
                            instance: `system.adapter.${this.namespace}`,
                        }, ( /* result */) => {
                            /* ignore */
                        });
                        this.log.error(e.toString());
                    }
                }, 1000);
            }
        }
    }
    async readStatesForPattern(pattern) {
        try {
            const res = await this.getForeignStatesAsync(pattern);
            if (res) {
                this.states ||= {};
                Object.keys(res)
                    .filter(id => !this.messageboxRegex.test(id) && !this.isExcludedFromPublish(id))
                    .forEach(id => {
                    if (!this.states[id]) {
                        this.states[id] = res[id];
                    }
                });
            }
        }
        catch (error) {
            this.log.error(`Cannot read states "${pattern}": ${error}`);
        }
    }
    onMessage = (obj) => {
        if (!obj?.command) {
            return;
        }
        switch (obj.command) {
            case 'sendMessage2Client':
                if (typeof obj.message?.topic !== 'string' || !obj.message.topic) {
                    this.answerInvalidMessage(obj, '{ topic, message }');
                }
                else if (this.server) {
                    this.log.debug(`Sending message from server to clients via topic ${obj.message.topic}: ${obj.message.message} ...`);
                    this.server.onMessage(obj.message.topic, obj.message.message, obj.message?.retain, obj.message?.binary);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { result: true }, obj.callback);
                    }
                }
                else if (this.client) {
                    this.log.debug(`Sending message from client to server via topic ${obj.message.topic}: ${obj.message.message} ...`);
                    this.client.onMessage(obj.message.topic, obj.message.message, obj.message?.retain, obj.message?.binary);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { result: true }, obj.callback);
                    }
                }
                else {
                    this.log.debug(`Neither MQTT server nor client not started, thus not sending message via topic ${obj.message.topic} (${obj.message.message}).`);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: 'Neither MQTT server nor client not started' }, obj.callback);
                    }
                }
                break;
            case 'sendState2Client':
                if (typeof obj.message?.id !== 'string' || !obj.message.id) {
                    this.answerInvalidMessage(obj, '{ id, state }');
                }
                else if (this.server) {
                    this.log.debug(`Sending message from server to clients ${obj.message.id}: ${obj.message.state} ...`);
                    this.server.onStateChange(obj.message.id, obj.message.state);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { result: true }, obj.callback);
                    }
                }
                else if (this.client) {
                    this.log.debug(`Sending message from client to server ${obj.message.id}: ${obj.message.state} ...`);
                    this.client.onStateChange(obj.message.id, obj.message.state);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { result: 'Sending message from client to server.' }, obj.callback);
                    }
                }
                else {
                    this.log.debug(`Neither MQTT server nor client not started, thus not sending message to client ${obj.message.id} (${obj.message.state}).`);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, { error: 'Neither MQTT server nor client not started' }, obj.callback);
                    }
                }
                break;
            case 'test': {
                // Try to connect to mqtt broker
                if (!obj.message) {
                    this.answerInvalidMessage(obj, '{ url, port }');
                }
                else if (obj.callback) {
                    void this.testConnection(obj);
                }
                break;
            }
            case 'getHealth':
                // the system health of admin: from what is known now, without connecting anywhere
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, (0, health_1.healthFindings)({
                        broker: this.config.url,
                        brokerProblem: this.client?.brokerProblem ?? null,
                        rejectedLogins: this.server?.rejectedLogins ?? {},
                    }), obj.callback);
                }
                break;
            default:
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, { error: `Unknown command "${obj.command}"` }, obj.callback);
                }
                break;
        }
    };
    /**
     * Answers a sendTo whose message lacks the topic or ID. Before, such a message threw a TypeError
     * in the message handler.
     *
     * @param obj The received message
     * @param expected What the message has to look like, for the log and the answer
     */
    answerInvalidMessage(obj, expected) {
        const error = `sendTo "${obj.command}" needs a message like ${expected}`;
        this.log.warn(error);
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, { error }, obj.callback);
        }
    }
    /**
     * Tries to connect to the broker with the settings from the admin UI and answers with
     * `connected`, `timeout` or `error`.
     *
     * @param obj The `test` message: `url`, `port`, `ssl` and either `user`/`pass` or `credentialId`
     */
    async testConnection(obj) {
        // MQTT.js is loaded only here (and in client mode); if that fails, the admin still gets an answer
        let connect;
        try {
            ({ connect } = await import('mqtt'));
        }
        catch (e) {
            this.log.warn(`Error on mqtt test: cannot load MQTT.js: ${e.message}`);
            this.sendTo(obj.from, obj.command, 'error', obj.callback);
            return;
        }
        let user = obj.message.user || '';
        let pass = obj.message.pass || '';
        if (obj.message.credentialId) {
            try {
                const credentials = await adapter_core_1.Credentials.getCredentials(this, obj.message.credentialId);
                user = credentials.values.login || '';
                pass = credentials.values.password || '';
            }
            catch (e) {
                this.log.warn(`Error on mqtt test: ${e.message}`);
                this.sendTo(obj.from, obj.command, 'error', obj.callback);
                return;
            }
        }
        // the credentials are passed as options, so special characters in them do not break the URL
        const options = user ? { username: user, password: pass } : {};
        if (obj.message.ssl) {
            // the same TLS settings as the connection of the instance
            options.rejectUnauthorized = obj.message.rejectUnauthorized !== false;
            try {
                if (obj.message.selfSigned && obj.message.rootCertificatePath) {
                    options.ca = (0, node_fs_1.readFileSync)(obj.message.rootCertificatePath);
                }
                if (obj.message.certPublic && obj.message.certPrivate) {
                    const [certificates] = await this.getCertificatesAsync(obj.message.certPublic, obj.message.certPrivate, obj.message.certChained || undefined);
                    Object.assign(options, (0, common_1.clientCertificateOptions)(certificates));
                }
            }
            catch (e) {
                this.log.warn(`Error on mqtt test: cannot load the certificates: ${e instanceof Error ? e.message : String(e)}`);
                this.sendTo(obj.from, obj.command, 'error', obj.callback);
                return;
            }
        }
        const _url = `mqtt${obj.message.ssl ? 's' : ''}://${obj.message.url}${obj.message.port ? `:${obj.message.port}` : ''}?clientId=ioBroker.${this.namespace}`;
        const _client = connect(_url, options);
        // Set timeout for connection
        const timeout = this.setTimeout(() => {
            _client.end();
            this.sendTo(obj.from, obj.command, 'timeout', obj.callback);
        }, 2000);
        // If connected, return success
        _client.on('connect', () => {
            _client.end();
            this.clearTimeout(timeout);
            this.sendTo(obj.from, obj.command, 'connected', obj.callback);
        });
        // If connected, return success
        _client.on('error', (err) => {
            _client.end();
            this.clearTimeout(timeout);
            this.log.warn(`Error on mqtt test: ${err}`);
            this.sendTo(obj.from, obj.command, 'error', obj.callback);
        });
    }
    onObjectChange = (id, obj) => {
        if (!obj) {
            this.server?.onObjectDeleted(id);
            this.client?.onObjectDeleted(id);
        }
        else {
            this.server?.onObjectChanged(id);
        }
    };
    /**
     * Whether the "publish" mask excludes a state with an entry like `!javascript.0.private.*` (#157)
     *
     * @param id the state ID
     * @returns true if the state is not published
     */
    isExcludedFromPublish(id) {
        return this.publishExclusions.some(regex => regex.test(id));
    }
    onStateChange = (id, state) => {
        this.log.debug(`stateChange ${id}: ${JSON.stringify(state)}`);
        if (this.isExcludedFromPublish(id)) {
            return;
        }
        // State deleted
        if (!state) {
            delete this.states[id];
            // If SERVER
            this.server?.onStateChange(id, undefined);
            // if CLIENT
            this.client?.onStateChange(id, undefined);
        }
        else if ((this.config.sendAckToo || !state.ack) && !this.messageboxRegex.test(id)) {
            // you can use the ack flag to detect if state is desired or acknowledged
            const oldVal = this.states[id] ? this.states[id].val : null;
            const oldAck = this.states[id] ? this.states[id].ack : null;
            this.states[id] = state;
            // If value really changed
            if (!this.config.onchange || oldVal !== state.val || oldAck !== state.ack) {
                // If SERVER
                this.server?.onStateChange(id, state);
                // if CLIENT
                this.client?.onStateChange(id, state);
            }
        }
    };
    onUnload = (callback) => {
        if (this.checkTimeout) {
            this.clearTimeout(this.checkTimeout);
            this.checkTimeout = null;
        }
        try {
            this.client?.destroy();
            this.server?.destroy();
            callback();
        }
        catch {
            callback();
        }
    };
}
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new MQTT(options);
}
else {
    // otherwise start the instance directly
    (() => new MQTT())();
}
//# sourceMappingURL=main.js.map
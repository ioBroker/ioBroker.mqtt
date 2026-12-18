"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const MqttConnection_1 = __importDefault(require("./MqttConnection"));
const common_1 = require("./common");
const scram_1 = require("./scram");
const health_1 = require("./health");
const node_https_1 = require("node:https");
const node_http_1 = require("node:http");
const node_tls_1 = require("node:tls");
const node_net_1 = require("node:net");
const node_crypto_1 = require("node:crypto");
const ws_1 = require("ws");
// We cannot export it from @iobroker/adapter-core as this file is used in tests
var EXIT_CODES;
(function (EXIT_CODES) {
    EXIT_CODES[EXIT_CODES["ADAPTER_REQUESTED_TERMINATION"] = 11] = "ADAPTER_REQUESTED_TERMINATION";
})(EXIT_CODES || (EXIT_CODES = {}));
const messageboxRegex = new RegExp('\\.messagebox$');
/**
 * How many MQTT 5 topic aliases a client may use. Announced in the CONNACK; a client must not use
 * an alias above this value, and none at all if we announce 0 (MQTT-5.0 3.1.2.11.3).
 */
const TOPIC_ALIAS_MAXIMUM = 32;
/**
 * How long a state change is still attributed to the client that published it, so a "No Local"
 * subscriber does not get its own message back through the state change fan-out.
 */
const NO_LOCAL_WINDOW = 2000;
/** File in the file storage of the instance that keeps which topics are retained (#314) */
const RETAINED_FILE = 'retained.json';
/** Changes of the retained topics are written at most this often (ms) */
const RETAINED_SAVE_DELAY = 10000;
/**
 * A state without object is looked up again at most this often (ms). Only the objects of the own
 * namespace are subscribed, so for any other state this is how its object is found once it exists.
 */
const NO_OBJECT_RETRY = 60000;
class MQTTServer {
    adapter;
    config;
    namespaceRegEx;
    server = null;
    serverWs = null;
    serverForWs = null;
    clients = {};
    /** Topics whose object is still being looked up or created, see checkObject() */
    pendingObjects = new Map();
    topic2id = {};
    id2topic = {};
    /**
     * States in the publish mask that have no object, with the time of the last lookup: not looked
     * up again for every client and change, but only after NO_OBJECT_RETRY
     */
    idsWithoutObject = new Map();
    // Topics for which `resolveTopicId` already scanned the published states, so the scan runs
    // at most once per topic.
    resolvedTopics = {};
    // Topics ignored for their length, so the warning comes once per topic and not with every value
    tooLongTopics = {};
    // Which client last published a state and when. `onStateChange` fans a state change out to
    // every client without knowing where it came from, so the MQTT 5 "No Local" option needs this
    // to recognise the publisher. Entries are only consulted for a short moment (see NO_LOCAL_WINDOW).
    lastPublisher = {};
    // The QoS a client published a state with. The change comes back through `onStateChange`, and a
    // forwarded message must not get a higher QoS than it was published with (MQTT-3.8.4-6, #715).
    clientPublishQos = {};
    // Per subscription set of a client or session (its `_subs`, shared by both), which subscriptions
    // match a state ID, see matchingSubscriptions(). Dropped whenever the client subscribes or
    // unsubscribes.
    subscriptionMatches = new WeakMap();
    // Wills whose "Will Delay Interval" has not passed yet, keyed by client id. A client that comes
    // back within the delay cancels its own will (MQTT-5.0 3.1.3.2.2).
    delayedWills = {};
    /** Set by destroy(): the adapter is unloading and refuses new timers */
    unloading = false;
    // When the value of a state stops being deliverable, from the MQTT 5 "Message Expiry Interval"
    // of the publish that produced it (MQTT-5.0 3.3.2.3.3). Absent means it never expires.
    messageExpiry = {};
    // MQTT 5 shared subscriptions (MQTT-5.0 4.8.2). Every group delivers a matching message to
    // exactly one of its members, so the choice cannot be made per client and lives here.
    // Salt and derived key for SCRAM. The salt is generated once per adapter start and the
    // expensive derivation is done on first use only, so authenticating stays cheap.
    scramSalt = (0, scram_1.createSalt)();
    scramSaltedPassword = null;
    sharedGroups = {};
    messageId = 1;
    persistentSessions = {};
    resendTimer = null;
    /** Sends all states again every "republishInterval" seconds (#371) */
    republishTimer = null;
    /** Checks once per second all connections for the keep alive and for a missing CONNECT */
    idleTimer = null;
    /** Every open connection, also those that did not send a CONNECT yet */
    connections = new Set();
    verifiedObjects = {};
    updateClientsTimeout;
    clientsCleanupTimer = null;
    /** Per address the failed TLS handshake that was last logged as warning (see onTlsClientError) */
    tlsErrorsLogged = new Map();
    /** Clients whose login was refused recently, by client id: reported to the system health of admin */
    rejectedLogins = {};
    updateClientsRunning = false;
    updateClientsRestart = false;
    ignoredTopicsRegexes = [];
    ignoredTopics = [];
    noReplayTopicsRegexes = [];
    noReplayTopics = [];
    binaryTopicsRegexes = [];
    binaryTopics = [];
    states;
    /** Which known values a client gets on SUBSCRIBE and on connect (#314) */
    replayMode;
    // Whether the last value of a state counts as retained, i.e. may be replayed in mode
    // "retained" (#314). Only states whose flag is known are listed; see isRetained().
    retainFlags = new Map();
    retainedSaveTimer = null;
    retainedSaveFailed = false;
    ownFrom;
    constructor(adapter, states) {
        this.adapter = adapter;
        this.config = adapter.config;
        this.namespaceRegEx = new RegExp(`^${this.adapter.namespace.replace('.', '\\.')}\\.`);
        this.states = states;
        const ignored = (0, common_1.parseTopicList)(this.config.ignoredTopics, adapter, this.config.prefix, this.config.dotToUnderscore);
        this.ignoredTopics = ignored.patterns;
        this.ignoredTopicsRegexes.push(...ignored.regexes);
        if (ignored.patterns.length) {
            this.adapter.log.info(`Ignoring topics: ${ignored.patterns.join(', ')} (RegExp: ${ignored.regexes.map(r => r.source).join(' ')})`);
        }
        const noReplay = (0, common_1.parseTopicList)(this.config.noReplayTopics, adapter, this.config.prefix, this.config.dotToUnderscore);
        this.noReplayTopics = noReplay.patterns;
        this.noReplayTopicsRegexes.push(...noReplay.regexes);
        if (noReplay.patterns.length) {
            this.adapter.log.info(`Not replaying stored values of topics: ${noReplay.patterns.join(', ')} (RegExp: ${noReplay.regexes.map(r => r.source).join(' ')})`);
        }
        const binary = (0, common_1.parseTopicList)(this.config.binaryTopics, adapter, this.config.prefix, this.config.dotToUnderscore);
        this.binaryTopics = binary.patterns;
        this.binaryTopicsRegexes.push(...binary.regexes);
        if (binary.patterns.length) {
            this.adapter.log.info(`Storing topics as file: ${binary.patterns.join(', ')} (RegExp: ${binary.regexes.map(r => r.source).join(' ')})`);
        }
        this.replayMode = (0, common_1.replayMode)(this.config.publishOnSubscribe);
        this.ownFrom = `system.adapter.${this.adapter.namespace}`;
        void this.loadRetainFlags();
        this.config.sendOnStartInterval = parseInt(this.config.sendOnStartInterval, 10) || 2000;
        this.config.sendInterval = parseInt(this.config.sendInterval, 10) || 0;
        this.init();
    }
    destroy(cb) {
        // Closing the connections below runs their close handlers. They must not start new timers
        // of the adapter any more: it is unloading and only logs "setTimeout called, but adapter is
        // shutting down" for each of them.
        this.unloading = true;
        if (this.resendTimer) {
            this.adapter.clearInterval(this.resendTimer);
            this.resendTimer = null;
        }
        if (this.republishTimer) {
            this.adapter.clearInterval(this.republishTimer);
            this.republishTimer = null;
        }
        if (this.idleTimer) {
            this.adapter.clearInterval(this.idleTimer);
            this.idleTimer = null;
        }
        // close the open connections, otherwise server.close() waits for them until the safety timeout
        for (const connection of this.connections) {
            try {
                connection.destroy();
            }
            catch {
                // already gone
            }
        }
        this.connections.clear();
        if (this.clientsCleanupTimer) {
            this.adapter.clearInterval(this.clientsCleanupTimer);
            this.clientsCleanupTimer = null;
        }
        // pending wills must not fire into a torn down adapter
        for (const clientId of Object.keys(this.delayedWills)) {
            this.adapter.clearTimeout(this.delayedWills[clientId]);
            delete this.delayedWills[clientId];
        }
        this.persistentSessions = {};
        // write the last changes of the retained topics (best effort, the adapter is unloading)
        if (this.retainedSaveTimer) {
            this.adapter.clearTimeout(this.retainedSaveTimer);
            this.retainedSaveTimer = null;
            void this.saveRetainFlags();
        }
        let tasks = 0;
        // destroy() runs while the adapter unloads; the adapter's own timers are cleared then,
        // so this safety timeout uses the plain Node.js timer to make sure the callback is always called.
        let timeout = null;
        if (cb) {
            timeout = setTimeout(() => {
                timeout = null;
                if (cb) {
                    cb();
                    cb = undefined;
                }
            }, 2000);
        }
        if (this.server) {
            tasks++;
            // to release all resources
            this.server.close(() => {
                this.adapter.log.debug('MQTT server closed');
                if (!--tasks && cb) {
                    if (timeout) {
                        clearTimeout(timeout);
                        timeout = null;
                    }
                    cb();
                    cb = undefined;
                }
            });
            this.server = null;
        }
        if (this.serverForWs) {
            tasks++;
            // to release all resources
            this.serverWs?.close();
            this.serverWs = null;
            this.serverForWs.close(() => {
                this.adapter.log.debug('MQTT WebSocket server closed');
                if (!--tasks && cb) {
                    if (timeout) {
                        clearTimeout(timeout);
                        timeout = null;
                    }
                    cb();
                    cb = undefined;
                }
            });
            this.serverForWs = null;
        }
        if (!tasks && cb) {
            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            }
            cb();
            cb = undefined;
        }
    }
    /**
     * Publishes a message from "sendMessage2Client" (e.g. the Blockly block "MQTT message"). Like
     * a PUBLISH from a client, it reaches only the clients with a subscription that matches the
     * topic (MQTT-3.3.5-1), not every connected client.
     *
     * @param topic The topic, published exactly as given
     * @param message The payload
     * @param retain The RETAIN flag
     * @param binary Whether the payload is binary
     */
    onMessage(topic, message, retain, binary) {
        if (this.server) {
            setImmediate(() => {
                const ids = this.messageIds(topic);
                const sharedRecipients = new Set();
                for (const id of ids) {
                    this.resolveSharedRecipients(id).forEach(clientId => sharedRecipients.add(clientId));
                }
                let delivered = false;
                for (const k in this.clients) {
                    if (Object.prototype.hasOwnProperty.call(this.clients, k)) {
                        const client = this.clients[k];
                        const subscriptions = this.messageSubscriptions(client, ids, sharedRecipients.has(client.id));
                        if (subscriptions.length) {
                            delivered = true;
                            this.sendMessage2Client(client, topic, message, retain ?? this.config.retain, binary, subscriptions);
                        }
                    }
                }
                if (!delivered) {
                    this.adapter.log.debug(`No client subscribed to "${topic}", the message is not sent`);
                }
                /*
                for (let clientId in persistentSessions) {
                    if (persistentSessions.hasOwnProperty(clientId) && !this.clients[clientId]) {
                        (function (_clientId) {
                            getMqttMessage(persistentSessions[_clientId], id, state, this.config.defaultQoS, true, (err, message) => {
                                message && persistentSessions[_clientId]._messages.push(message);
                            });
                        })(clientId);
                    }
                }
                */
            });
        }
    }
    /**
     * A state that had no object can be sent right away once its object exists. Only called for the
     * objects of the own namespace (the only ones subscribed), others are found by NO_OBJECT_RETRY.
     *
     * @param id ID of the created or changed object
     */
    onObjectChanged(id) {
        this.idsWithoutObject.delete(id);
    }
    /**
     * Forget the object of a deleted state: otherwise the next message of its topic writes the state without object.
     *
     * @param id ID of the deleted object
     */
    onObjectDeleted(id) {
        for (const [topic, entry] of Object.entries(this.topic2id)) {
            // an object which is being created right now is handled by its creation
            if (entry.id === id && !entry.processing) {
                delete this.topic2id[topic];
            }
        }
    }
    onStateChange(id, state) {
        this.adapter.log.debug(`onStateChange ${id}: ${JSON.stringify(state)}`);
        this.noteIoBrokerChange(id, state);
        if (!this.server) {
            return;
        }
        // A change this instance wrote for a client keeps the QoS the client published it with; a
        // value from ioBroker has no publisher and goes out with the QoS of the subscription (#715)
        const publishQos = state?.from === this.ownFrom ? this.clientPublishQos[id] : undefined;
        setImmediate(() => {
            const sharedRecipients = this.resolveSharedRecipients(id);
            Object.keys(this.clients).forEach(k => {
                if (this.publishedItself(this.clients[k], id)) {
                    return;
                }
                if (!this.isRecipient(this.clients[k], id, sharedRecipients, state)) {
                    return;
                }
                this.sendState2Client(this.clients[k], id, state, publishQos, !this.config.noRetain);
            });
            Object.keys(this.persistentSessions).forEach(clientId => {
                if (!this.clients[clientId]) {
                    this.getMqttMessage(this.persistentSessions[clientId], id, state, publishQos, !this.config.noRetain, (_err, message, persistentClient) => message &&
                        persistentClient &&
                        this.addMessageWithTopicCheck(persistentClient._messages, message));
                }
            });
        });
    }
    async updateClientObjects() {
        if (this.config.doNotCreateClientObjects) {
            return;
        }
        if (this.updateClientsRunning) {
            this.updateClientsRestart = true;
            return;
        }
        this.updateClientsRunning = true;
        try {
            const clientIds = [];
            // Only what changes is written: with many client objects, rewriting all of them on every
            // connect or disconnect of any client caused a burst of state events each time (#518).
            const allStates = await this.adapter.getStatesAsync('info.clients.*');
            if (this.clients) {
                for (const id in this.clients) {
                    // A client without own ID gets a new one from the broker on every connection
                    // (auto-…). An object per assigned ID would leave a new one behind on each
                    // reconnect, so such a client is named after its address, as before.
                    const _id = (this.clients[id]?._assignedClientId && this.clients[id].stream?.remoteAddress) ||
                        id ||
                        this.clients[id]?.stream?.remoteAddress;
                    const oid = `info.clients.${(0, common_1.clientId2objectId)(_id, this.adapter.FORBIDDEN_CHARS)}`;
                    clientIds.push(oid);
                    const clientObj = await this.adapter.getObjectAsync(oid);
                    if (!clientObj?.native) {
                        await this.adapter.extendObjectAsync(oid, {
                            type: 'state',
                            common: {
                                name: _id,
                                role: 'indicator.reachable',
                                type: 'boolean',
                                read: true,
                                write: false,
                            },
                            native: {
                                ip: this.clients[id]?.stream?.remoteAddress,
                                port: this.clients[id]?.stream?.remotePort,
                            },
                        });
                    }
                    else if (clientObj.native.port !== this.clients[id]?.stream?.remotePort ||
                        clientObj.native.ip !== this.clients[id]?.stream?.remoteAddress) {
                        clientObj.native.port = this.clients[id]?.stream?.remotePort;
                        clientObj.native.ip = this.clients[id]?.stream?.remoteAddress;
                        await this.adapter.setObjectAsync(clientObj._id, clientObj);
                    }
                    if (allStates[`${this.adapter.namespace}.${oid}`]?.val !== true) {
                        await this.adapter.setStateAsync(oid, true, true);
                    }
                }
            }
            // all other clients are offline; the time they went offline decides when their object
            // is removed (removeStaleClientObjects)
            for (const id in allStates) {
                if (!clientIds.includes(id.replace(`${this.adapter.namespace}.`, '')) && allStates[id]?.val !== false) {
                    await this.adapter.setStateAsync(id, false, true);
                    await this.adapter.extendForeignObjectAsync(id, { native: { lastSeen: Date.now() } });
                }
            }
        }
        finally {
            this.updateClientsRunning = false;
        }
        if (this.updateClientsRestart) {
            this.updateClientsRestart = false;
            this.startUpdateClientObjects();
        }
    }
    /**
     * Removes the objects of clients that have not been connected for the configured number of days.
     * Devices that use a new client ID for every connection leave one object per connection behind,
     * which otherwise grow without limit (#518). The time a client went offline is taken from
     * `native.lastSeen`, for objects of older versions from the last change of the state.
     * Objects with settings of other adapters (e.g. history or influxdb in `common.custom`) are kept,
     * because removing them would lose those settings.
     */
    async removeStaleClientObjects() {
        const days = this.config.removeClientsAfterDays;
        if (this.config.doNotCreateClientObjects || !days || days <= 0) {
            return;
        }
        const limit = Date.now() - days * 24 * 3600 * 1000;
        const allStates = await this.adapter.getStatesAsync('info.clients.*');
        // one query for all objects instead of one per client
        const allObjects = await this.adapter.getForeignObjectsAsync(`${this.adapter.namespace}.info.clients.*`, 'state');
        let removed = 0;
        for (const id in allStates) {
            const state = allStates[id];
            const obj = allObjects[id];
            if (!state || state.val === true || !obj) {
                continue;
            }
            const custom = obj.common?.custom;
            if (custom && Object.values(custom).some(settings => settings)) {
                continue;
            }
            const lastSeen = Number(obj.native?.lastSeen) || state.lc || state.ts;
            // the client may have connected again while this loop was running
            if (lastSeen && lastSeen < limit && (await this.adapter.getForeignStateAsync(id))?.val !== true) {
                await this.adapter.delForeignObjectAsync(id);
                removed++;
            }
        }
        if (removed) {
            this.adapter.log.info(`Removed ${removed} client object(s) without connection for more than ${days} day(s)`);
        }
    }
    startUpdateClientObjects() {
        if (this.updateClientsTimeout) {
            this.adapter.clearTimeout(this.updateClientsTimeout);
            this.updateClientsTimeout = undefined;
        }
        if (this.unloading) {
            return;
        }
        this.updateClientsRestart = false;
        this.updateClientsTimeout = this.adapter.setTimeout(() => {
            this.updateClientObjects().catch(e => this.adapter.log.error(`Cannot update client objects: ${e}`));
        }, 1000);
    }
    updateClients() {
        this.startUpdateClientObjects();
        void this.adapter.setState('info.connection', {
            val: this.clients ? Object.keys(this.clients).join(', ') : '',
            ack: true,
        });
    }
    /**
     * Decides whether a state change may be forwarded to a client.
     *
     * `extraSet` normally lets the publisher receive its own command back, because "get" and "set"
     * then use different topics. A value the client reported itself (ack=true) is not sent back to
     * it: a device that confirms a command got its own confirmation again (#349). An MQTT 5 client
     * that subscribed with the "No Local" option has explicitly asked not to get its own messages,
     * and that wins (MQTT-5.0 3.8.3.1).
     *
     * @param client The client the message would be sent to
     * @param ignoreClient The client the message came from
     * @param id The state id that changed
     * @param state The state that would be sent
     * @returns Whether the message may be sent
     */
    mayReceiveOwnMessage(client, ignoreClient, id, state) {
        if (client !== ignoreClient) {
            return true;
        }
        if (!this.isCommand(state)) {
            return false;
        }
        return !this.isNoLocal(client, id);
    }
    /**
     * Adds a client to a shared subscription group, creating the group if it is new.
     *
     * @param shareName The share name from "$share/<name>/<filter>"
     * @param pattern The ioBroker pattern the filter was converted to
     * @param regex The compiled pattern, used to decide which messages the group receives
     * @param clientId The subscribing client
     */
    /**
     * Converts a topic filter into the ioBroker pattern a shared subscription group is keyed by.
     *
     * The group must be identified by the filter the clients subscribed to, not by the state id it
     * happens to resolve to: the first subscriber of a topic sees the unresolved id and a later one
     * the created object, which would put members of the same group into two different ones.
     *
     * @param filter The topic filter, already without the "$share/<name>/" prefix
     * @returns The pattern used as the group key and for its regex
     */
    sharedPatternFor(filter) {
        let pattern = filter;
        if (this.config.prefix && pattern.startsWith(this.config.prefix)) {
            pattern = pattern.substring(this.config.prefix.length);
        }
        pattern = pattern.replace(/\//g, '.');
        if (pattern[0] === '.') {
            pattern = pattern.substring(1);
        }
        return pattern;
    }
    /**
     * Builds the two regular expressions of a topic filter: one for the IDs as they are and one for
     * the IDs of the own namespace, whose topics are published without "mqtt.N".
     *
     * @param filter The topic filter as the client sent it, without "$share/<name>/"
     * @returns The expression texts for foreign IDs and for the IDs of the own namespace
     */
    filterRegExps(filter) {
        const id = (0, common_1.convertTopic2id)(filter, true, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
        return {
            plain: (0, common_1.idPattern2RegEx)(id),
            namespaced: (0, common_1.idPattern2RegEx)(`${this.adapter.namespace}.${id}`),
        };
    }
    /**
     * Forgets which subscriptions of a client matched which IDs. Called whenever its subscriptions
     * change, or a removed or replaced subscription would still deliver with its old QoS and
     * options (MQTT-3.10.4-2, MQTT-3.8.4-3).
     *
     * @param client The client or offline session
     */
    forgetMatches(client) {
        if (client._subs) {
            this.subscriptionMatches.delete(client._subs);
        }
    }
    /**
     * All subscriptions of a client that match a state ID: the exact one in `_subsID` and every
     * wildcard one in `_subs`. A client may subscribe to overlapping filters, and a message has to
     * respect all of them (MQTT-3.3.5-1). The result is kept until the subscriptions change.
     *
     * @param client The client or offline session
     * @param id The state ID (or "<id>.set" for the "/set" topic of a command)
     * @returns The matching subscriptions, empty if there is none
     */
    matchingSubscriptions(client, id) {
        const subs = client._subs;
        let cache = subs ? this.subscriptionMatches.get(subs) : undefined;
        const cached = cache?.get(id);
        if (cached) {
            return cached;
        }
        const matches = [];
        const exact = client._subsID?.[id];
        if (exact) {
            matches.push(exact);
        }
        if (subs) {
            for (const filter of Object.keys(subs)) {
                if (subs[filter].regex.test(id)) {
                    matches.push(subs[filter]);
                }
            }
            // only hits are kept: an ID without subscription stays cheap to check, but the cache does
            // not grow with every state of the system
            if (matches.length) {
                if (!cache) {
                    cache = new Map();
                    this.subscriptionMatches.set(subs, cache);
                }
                cache.set(id, matches);
            }
        }
        return matches;
    }
    /**
     * The subscriptions of a client a message for a state is delivered through. They decide its QoS,
     * its RETAIN flag and its MQTT 5 subscription identifiers; the client gets one message for all of
     * them.
     *
     * A shared subscription only counts when no normal one matches: then the client was drawn for
     * its group. An own message is not delivered through a "No Local" subscription (MQTT-5.0
     * 3.8.3.1), but still through another one that matches.
     *
     * @param client The receiving client or offline session
     * @param id The state ID
     * @param isCommand A command, which also goes out on "<topic>/set" with `extraSet`
     * @param delivery A live forward or the value the broker already had (to which "No Local" does
     *  not apply, as before)
     * @returns The subscriptions, empty if the message is not delivered to this client
     */
    deliveringSubscriptions(client, id, isCommand, delivery) {
        let subscriptions = this.matchingSubscriptions(client, id);
        if (isCommand) {
            const set = this.matchingSubscriptions(client, `${id}.set`).filter(s => !subscriptions.includes(s));
            if (set.length) {
                subscriptions = [...subscriptions, ...set];
            }
        }
        const unshared = subscriptions.filter(s => !s.shareName);
        if (unshared.length) {
            subscriptions = unshared;
        }
        if (delivery === 'live' && subscriptions.some(s => s.nl) && this.isOwnMessage(client, id)) {
            subscriptions = subscriptions.filter(s => !s.nl);
        }
        return subscriptions;
    }
    /**
     * The QoS a message goes out with: the highest QoS of all subscriptions it is delivered through
     * (MQTT-3.3.5-1), but not higher than the QoS it was published with (MQTT-3.8.4-6). A value from
     * ioBroker has no publisher and keeps the QoS of the subscription.
     *
     * @param subscriptions The subscriptions the message is delivered through
     * @param publishQos The QoS of the PUBLISH the value came from, undefined for a value from ioBroker
     * @returns The QoS of the outgoing message
     */
    deliveryQos(subscriptions, publishQos) {
        let qos = 0;
        for (const subscription of subscriptions) {
            if (subscription.qos > qos) {
                qos = subscription.qos;
            }
        }
        return publishQos !== undefined && publishQos < qos ? publishQos : qos;
    }
    joinSharedGroup(shareName, pattern, regex, clientId) {
        const key = JSON.stringify([shareName, pattern]);
        this.sharedGroups[key] ||= { shareName, pattern, regex, members: [], cursor: 0 };
        if (!this.sharedGroups[key].members.includes(clientId)) {
            this.sharedGroups[key].members.push(clientId);
        }
        this.adapter.log.info(`Client [${clientId}] joined shared subscription "${shareName}" for "${pattern}" ` +
            `(${this.sharedGroups[key].members.length} member(s))`);
    }
    /**
     * Removes a client from shared subscription groups. Empty groups are dropped.
     *
     * @param clientId The client to remove
     * @param pattern Only leave the groups for this pattern; all of them when undefined
     */
    leaveSharedGroups(clientId, pattern) {
        for (const key of Object.keys(this.sharedGroups)) {
            const group = this.sharedGroups[key];
            if (pattern !== undefined && group.pattern !== pattern) {
                continue;
            }
            const index = group.members.indexOf(clientId);
            if (index !== -1) {
                group.members.splice(index, 1);
                if (group.cursor > index) {
                    group.cursor--;
                }
            }
            if (!group.members.length) {
                delete this.sharedGroups[key];
            }
        }
    }
    /**
     * Picks which clients receive a message through a shared subscription.
     *
     * Every group that matches the state gets exactly one recipient, chosen round robin over its
     * connected members. A client that is in several matching groups is picked once per group,
     * which is what the standard asks for — the groups are independent of each other.
     *
     * @param id The state id that changed
     * @returns The ids of the clients that were drawn
     */
    resolveSharedRecipients(id) {
        const chosen = new Set();
        for (const key of Object.keys(this.sharedGroups)) {
            const group = this.sharedGroups[key];
            if (!group.regex.test(id)) {
                continue;
            }
            // skip members that are not connected right now
            const available = group.members.filter(clientId => this.clients[clientId]);
            if (!available.length) {
                continue;
            }
            group.cursor = (group.cursor + 1) % available.length;
            chosen.add(available[group.cursor]);
        }
        return chosen;
    }
    /**
     * Decides whether a client may receive a message at all.
     *
     * A normal subscription always delivers. A shared subscription only delivers to the member that
     * was drawn for this message, so a client that lost the draw and has no other matching
     * subscription is skipped.
     *
     * @param client The client in question
     * @param id The state id that changed
     * @param sharedRecipients The clients drawn for this message
     * @param state The new state, a command goes out on its own "/set" topic with `extraSet`
     * @returns Whether the message may be sent to this client
     */
    isRecipient(client, id, sharedRecipients, state) {
        if (sharedRecipients.has(client.id)) {
            return true;
        }
        return (this.hasUnsharedMatch(client, id) || (this.isCommand(state) && this.hasUnsharedMatch(client, `${id}.set`)));
    }
    /**
     * With `extraSet` a command (ack=false) is published on "<topic>/set". A client that subscribed
     * to exactly that topic, e.g. "zwave/+/+/set", has to get it, although its filter does not match
     * the state id itself (#494).
     *
     * @param state The state to send
     * @returns Whether the state goes out on the "/set" topic
     */
    isCommand(state) {
        return !!(this.config.extraSet && state && !state.ack);
    }
    /**
     * Checks whether a client has a normal (not shared) subscription matching a state.
     *
     * @param client The client
     * @param id The state id
     * @returns Whether a normal subscription matches
     */
    hasUnsharedMatch(client, id) {
        return this.matchingSubscriptions(client, id).some(s => !s.shareName);
    }
    /**
     * Sends one message to a client, honouring its MQTT 5 "Receive Maximum".
     *
     * A client may limit how many QoS 1/2 messages the broker has unacknowledged at any time
     * (MQTT-5.0 4.9). Anything above the limit has to wait instead of being sent, otherwise the
     * client is entitled to close the connection with a protocol error. QoS 0 does not count.
     *
     * @param client The receiving client
     * @param message The message to send
     */
    deliver(client, message) {
        if (!message.qos) {
            client.publish(message);
            return;
        }
        client._messages ||= [];
        const limit = client._receiveMaximum;
        if (limit && !this.hasFreeSlot(client, limit)) {
            client._pendingMessages ||= [];
            client._pendingMessages.push(message);
            this.adapter.log.debug(`Client [${client.id}] receive maximum (${limit}) reached, "${message.topic}" has to wait`);
            return;
        }
        client.publish(message);
        message.sent = true;
        client._messages.push(message);
    }
    /**
     * Counts the QoS 1/2 messages the broker sent to a client and that are still unacknowledged.
     * Inbound QoS 2 packets waiting for a PUBREL are stored in the same list but do not count.
     *
     * @param client The client
     * @returns The number of messages in flight
     */
    inFlightCount(client) {
        let count = 0;
        for (const message of client._messages ?? []) {
            if (message.cmd === 'publish') {
                count++;
            }
        }
        return count;
    }
    /**
     * Whether the client's receive maximum allows one more QoS 1/2 message.
     *
     * Every entry of the queue counts at most once, so a queue shorter than the limit cannot have
     * reached it. That spares counting the queue for every message: MQTT 5 clients announce 65535
     * unless they say otherwise, and counting made sending n states to a slow client cost O(n²),
     * about 2 s for 20000 states.
     *
     * @param client The receiving client
     * @param limit The client's receive maximum
     * @returns Whether a message may be sent now
     */
    hasFreeSlot(client, limit) {
        return (client._messages?.length ?? 0) < limit || this.inFlightCount(client) < limit;
    }
    /**
     * Sends what had to wait for the client's receive maximum, called whenever a slot became free.
     *
     * @param client The client that just acknowledged a message
     */
    flushPending(client) {
        const limit = client._receiveMaximum;
        if (!limit || !client._pendingMessages?.length) {
            return;
        }
        while (client._pendingMessages.length && this.hasFreeSlot(client, limit)) {
            const message = client._pendingMessages.shift();
            if (message.expiresAt && message.expiresAt <= Date.now()) {
                this.adapter.log.debug(`Client [${client.id}] Queued message for "${message.topic}" expired`);
                continue;
            }
            message.ts = Date.now();
            client.publish(message);
            message.sent = true;
            client._messages.push(message);
        }
    }
    /**
     * Builds the MQTT 5 properties of an outgoing PUBLISH.
     *
     * That is the subscription identifier, which tells the client which of its subscriptions matched
     * (MQTT-5.0 3.3.4): one message for overlapping subscriptions carries the identifiers of all of
     * them. MQTT 3.1.1 clients get no properties at all.
     *
     * @param client The receiving client
     * @param id The state id
     * @param subscriptions The subscriptions the message is delivered through
     * @returns The properties, or undefined when there is nothing to send
     */
    outgoingProperties(client, id, subscriptions) {
        if (client.protocolVersion !== 5) {
            return undefined;
        }
        const properties = {};
        // the wildcard filters are stored twice (with and without namespace), so an identifier can repeat
        const identifiers = [
            ...new Set(subscriptions.map(s => s.subscriptionIdentifier).filter((i) => !!i)),
        ];
        if (identifiers.length) {
            properties.subscriptionIdentifier = identifiers.length === 1 ? identifiers[0] : identifiers;
        }
        // What is left of the publisher's "Message Expiry Interval" — the standard wants the value
        // it was published with minus the time it waited here (MQTT-5.0 3.3.2.3.3).
        const remaining = this.remainingExpiry(id);
        if (remaining !== undefined) {
            properties.messageExpiryInterval = remaining;
        }
        return Object.keys(properties).length ? properties : undefined;
    }
    /**
     * Checks whether the value of a state may still be delivered.
     *
     * @param id The state id
     * @returns Whether its message expiry interval has passed
     */
    isExpired(id) {
        const expiresAt = this.messageExpiry[id];
        if (!expiresAt) {
            return false;
        }
        if (expiresAt > Date.now()) {
            return false;
        }
        delete this.messageExpiry[id];
        return true;
    }
    /**
     * Calculates how many seconds a value may still be delivered.
     *
     * @param id The state id
     * @returns The remaining seconds, or undefined when it never expires or already did
     */
    remainingExpiry(id) {
        const expiresAt = this.messageExpiry[id];
        if (!expiresAt) {
            return undefined;
        }
        const remaining = Math.ceil((expiresAt - Date.now()) / 1000);
        return remaining > 0 ? remaining : undefined;
    }
    /**
     * Determines the RETAIN flag of an outgoing message.
     *
     * MQTT 3.1.1 clients keep what the adapter always did: the flag comes from the
     * `Publish messages without "retain" flag` setting, because every value is stored in the
     * States DB and a reconnecting client should find it.
     *
     * MQTT 5 defines it per subscription (MQTT-5.0 3.8.3.1): a message delivered because the
     * subscription was just established is retained, everything forwarded afterwards carries
     * RETAIN 0 — unless the client asked for "Retain As Published", then it keeps the flag the
     * message was published with. With overlapping subscriptions one of them asking for it is enough.
     *
     * @param client The receiving client (or an offline session, which is never MQTT 5)
     * @param subscriptions The subscriptions the message is delivered through
     * @param retain The flag the message was published with
     * @param delivery Whether this is retained delivery or a live forward
     * @returns The RETAIN flag to put on the wire
     */
    effectiveRetain(client, subscriptions, retain, delivery) {
        if (client.protocolVersion !== 5) {
            return retain;
        }
        if (delivery === 'retained') {
            return true;
        }
        return subscriptions.some(s => s.rap) ? retain : false;
    }
    /**
     * Whether a client just published this state itself, so a message about it is its own message.
     *
     * @param client The client the message would be sent to (an offline session never is)
     * @param id The state id that changed
     * @returns Whether the client published the state within the last moments
     */
    isOwnMessage(client, id) {
        const secret = client.__secret;
        const publisher = this.lastPublisher[id];
        if (!publisher || !secret || publisher.secret !== secret) {
            return false;
        }
        if (Date.now() - publisher.ts > NO_LOCAL_WINDOW) {
            delete this.lastPublisher[id];
            return false;
        }
        return true;
    }
    /**
     * Checks whether this client just published the state itself and subscribed with "No Local",
     * so the state change must not be sent back to it.
     *
     * @param client The client the message would be sent to
     * @param id The state id that changed
     * @returns Whether the message has to be suppressed for this client
     */
    publishedItself(client, id) {
        return this.isOwnMessage(client, id) && this.isNoLocal(client, id);
    }
    /**
     * Checks whether every subscription that matches `id` was made with the MQTT 5 "No Local" option.
     * One without it still delivers the own message (MQTT-5.0 3.8.3.1).
     *
     * @param client The subscribing client
     * @param id The state id
     * @returns Whether the client asked not to receive its own messages for this topic
     */
    isNoLocal(client, id) {
        const subscriptions = this.matchingSubscriptions(client, id);
        return subscriptions.length > 0 && subscriptions.every(s => s.nl);
    }
    /**
     * Applies the MQTT 5 topic alias of an incoming PUBLISH (MQTT-5.0 3.3.2.3.4).
     *
     * A packet that carries a topic name together with an alias establishes the mapping for the
     * rest of the connection; a packet with an empty topic name refers back to it. An alias the
     * client never established, or one above the maximum we announced, is a protocol error.
     *
     * @param client The publishing client
     * @param packet The received PUBLISH; its `topic` is filled in from the alias when needed
     * @returns Whether the packet may be processed
     */
    resolveTopicAlias(client, packet) {
        const alias = packet.properties?.topicAlias;
        if (alias === undefined) {
            return true;
        }
        if (!alias || alias > TOPIC_ALIAS_MAXIMUM) {
            this.adapter.log.warn(`Client [${client.id}] used the invalid topic alias ${alias} (maximum is ${TOPIC_ALIAS_MAXIMUM})`);
            client.disconnect({ reasonCode: 0x94 }); // topic alias invalid
            client.close();
            return false;
        }
        client._topicAliases ||= new Map();
        if (packet.topic) {
            client._topicAliases.set(alias, packet.topic);
            return true;
        }
        const topic = client._topicAliases.get(alias);
        if (!topic) {
            this.adapter.log.warn(`Client [${client.id}] used the unknown topic alias ${alias}`);
            client.disconnect({ reasonCode: 0x94 }); // topic alias invalid
            client.close();
            return false;
        }
        packet.topic = topic;
        if (this.config.debug) {
            this.adapter.log.debug(`Client [${client.id}] topic alias ${alias} resolved to "${topic}"`);
        }
        return true;
    }
    /**
     * Builds the message for a state to a client or offline session, if one of its subscriptions
     * matches.
     *
     * @param client The receiving client or offline session
     * @param id The state ID
     * @param state The value to send
     * @param qos The QoS of the PUBLISH the value came from, if a client published it; undefined for
     *  a value from ioBroker. The message never gets a higher QoS (MQTT-3.8.4-6).
     * @param retain The RETAIN flag the value was published with
     * @param cb Gets the message, or none if the client is not subscribed
     * @param delivery Whether this is the value the broker already had or a live forward
     */
    getMqttMessage(client, id, state, qos, retain, cb, delivery = 'live') {
        if (!this.id2topic[id]) {
            // Without an object there is no topic. Looking it up again for every client and every
            // change of such a state only costs database requests, see onObjectChanged().
            const missed = this.idsWithoutObject.get(id);
            if (missed !== undefined && Date.now() - missed < NO_OBJECT_RETRY) {
                cb(`Client [${client.id}] Cannot resolve topic name for ID: ${id} (object not found)`);
                return;
            }
            void this.adapter.getForeignObject(id, (err, obj) => {
                if (err) {
                    cb(`Client [${client.id}] Cannot resolve topic name for ID: ${id} (err: ${err})`);
                    return;
                }
                if (!obj) {
                    if (!this.idsWithoutObject.has(id)) {
                        this.adapter.log.debug(`State "${id}" has no object, it is not sent until the object exists (checked again every ${NO_OBJECT_RETRY / 1000} s)`);
                    }
                    this.idsWithoutObject.set(id, Date.now());
                    cb(`Client [${client.id}] Cannot resolve topic name for ID: ${id} (object not found)`);
                    return;
                }
                this.idsWithoutObject.delete(id);
                if (!obj._id) {
                    cb(`Client [${client.id}] Cannot resolve topic name for ID: ${id} (object has no id): ${JSON.stringify(obj)}`);
                    return;
                }
                if (!obj.native?.topic) {
                    this.id2topic[obj._id] = (0, common_1.convertID2topic)(obj._id, null, this.config.prefix, this.adapter.namespace, this.config.removePrefix);
                }
                else {
                    this.id2topic[obj._id] = obj.native.topic;
                }
                const topic = this.id2topic[obj._id];
                obj.common ||= {};
                this.topic2id[topic] ||= { obj: obj, id: obj._id };
                void this.getMqttMessage(client, obj._id, state, qos, retain, cb, delivery);
            });
            return;
        }
        // Binary states are delivered as raw files via sendBinaryState2Client, never as a
        // (URL) string message. Skip here so the file URL is not published as the payload.
        if (this.topic2id[this.id2topic[id]]?.obj?.native?.binary) {
            cb(null, undefined, client);
            return;
        }
        // An expired value must not be handed out any more as the value the broker "already had".
        // Only the delivery is suppressed — the ioBroker state itself stays untouched, other
        // adapters keep using it.
        if (delivery === 'retained' && this.isExpired(id)) {
            this.adapter.log.debug(`Value of "${id}" expired, not sending it on subscribe`);
            cb(null, undefined, client);
            return;
        }
        // client has subscription for this ID
        let message;
        // A deleted state and a value of null go out as an empty payload, which is how MQTT deletes
        // a value. As the string "null", a client that deleted a topic got a value back (#682).
        const payload = state?.val != null ? (0, common_1.state2string)(state.val) : null;
        const isCommand = this.isCommand(state);
        const subscriptions = this.deliveringSubscriptions(client, id, isCommand, delivery);
        if (subscriptions.length) {
            const topic = this.id2topic[id];
            const messageQos = this.deliveryQos(subscriptions, qos);
            message = this.addMessageAttributes({
                topic: isCommand ? `${topic}/set` : topic,
                payload,
                qos: messageQos,
                retain: false,
                ts: Date.now(),
                count: 0,
                messageId: 0,
            }, {
                qos: messageQos,
                retain: this.effectiveRetain(client, subscriptions, retain ?? false, delivery),
            }, client);
            const properties = this.outgoingProperties(client, id, subscriptions);
            if (properties) {
                message.properties = properties;
            }
            if (this.messageExpiry[id]) {
                message.expiresAt = this.messageExpiry[id];
            }
        }
        cb(null, message, client);
    }
    /**
     * Hands out the packet identifier of the next QoS 1/2 message to a client.
     *
     * An identifier must not be used again while a message carrying it is unacknowledged
     * (MQTT-2.3.1-2). The counter is shared by all clients and wraps at 65535, so the identifiers
     * still in flight to this client are skipped.
     *
     * Usually the next value is free and one look at the queue is enough. Only when it is taken (the
     * counter has wrapped and reached unacknowledged messages) the identifiers in flight are
     * collected once, so skipping a block of them does not search the whole queue for every value.
     * Searching per value made each new message cost O(queue²): with 20000 unacknowledged messages
     * about 0.4 s, which kept the broker busy and delayed the acknowledgements even more.
     *
     * @param client The receiving client or offline session
     * @returns The packet identifier
     */
    getNextMessageId(client) {
        let inFlight = null;
        for (let i = 0; i < 65535; i++) {
            const id = this.messageId;
            this.messageId = this.messageId >= 65535 ? 1 : this.messageId + 1;
            if (!client) {
                return id;
            }
            if (!inFlight) {
                if (!this.isMessageIdInFlight(client, id)) {
                    return id;
                }
                inFlight = this.messageIdsInFlight(client);
            }
            else if (!inFlight.has(id)) {
                return id;
            }
        }
        // every identifier is in flight, which no client can take in
        return this.messageId;
    }
    /**
     * Collects the packet identifiers of the QoS 1/2 messages in flight to a client, with the same
     * rules as {@link isMessageIdInFlight}.
     *
     * @param client The receiving client or offline session
     * @returns The identifiers that are taken
     */
    messageIdsInFlight(client) {
        const ids = new Set();
        client._messages?.forEach(m => m.cmd === 'publish' && ids.add(m.messageId));
        client._pendingMessages?.forEach(m => ids.add(m.messageId));
        return ids;
    }
    /**
     * Whether a QoS 1/2 message to a client already carries this packet identifier. Inbound QoS 2
     * messages are in the same queue, but they carry identifiers of the client and do not count.
     *
     * @param client The receiving client or offline session
     * @param id The packet identifier
     * @param except A queued message that is not to be compared with
     * @returns Whether the identifier is taken
     */
    isMessageIdInFlight(client, id, except) {
        return (!!client._messages?.some(m => m !== except && m.cmd === 'publish' && m.messageId === id) ||
            !!client._pendingMessages?.some(m => m !== except && m.messageId === id));
    }
    addMessageAttributes(message, attributes, client) {
        const qos = message.qos ?? attributes.qos;
        return {
            ...message,
            qos,
            retain: attributes.retain,
            // Every QoS 1/2 PUBLISH needs its own packet identifier (MQTT-2.3.1-2). Reusing the
            // current counter value gave all messages the same ID, so a PUBACK could not be matched
            // to the message it acknowledged and unacknowledged messages were retransmitted forever.
            messageId: qos ? this.getNextMessageId(client) : 0,
            ts: Date.now(),
            count: 0,
            binary: attributes.binary,
            cmd: 'publish',
        };
    }
    /**
     * The state IDs a topic of "sendMessage2Client" stands for, to match it against the
     * subscriptions, which are kept as IDs. A known topic has its ID; otherwise the ID in the own
     * namespace and the foreign one, as a PUBLISH of a client on this topic would look them up.
     *
     * @param topic The topic of the message
     * @returns The IDs, empty for a topic that is no ID
     */
    messageIds(topic) {
        const known = this.topic2id[topic]?.id;
        if (known) {
            return [known];
        }
        const id = (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
        return id ? [`${this.adapter.namespace}.${id}`, id] : [];
    }
    /**
     * The subscriptions of a client a message of "sendMessage2Client" is delivered through.
     *
     * @param client The connected client
     * @param ids The IDs of the topic, see messageIds()
     * @param drawn Whether the client was drawn for one of its shared subscriptions
     * @returns The subscriptions, empty if the client does not get the message
     */
    messageSubscriptions(client, ids, drawn) {
        const subscriptions = new Set();
        for (const id of ids) {
            this.matchingSubscriptions(client, id).forEach(s => subscriptions.add(s));
        }
        const all = [...subscriptions];
        const unshared = all.filter(s => !s.shareName);
        if (unshared.length) {
            return unshared;
        }
        return drawn ? all : [];
    }
    sendMessage2Client(client, topic, payload, retain, binary, subscriptions) {
        // the message has no publisher, so it goes out with the QoS of the subscription
        const qos = this.deliveryQos(subscriptions);
        const message = this.addMessageAttributes({
            topic,
            payload: (0, common_1.state2string)(payload),
            binary,
            retain,
            ts: Date.now(),
            count: 0,
            qos,
            messageId: 0,
        }, { qos, retain }, client);
        if (this.config.debug) {
            this.adapter.log.debug(`Client [${client.id}] send to this client "${message.topic}" (retain: ${message.retain}): ${message.payload !== 'null' ? message.payload : 'deleted'}`);
        }
        this.deliver(client, message);
    }
    /**
     * Whether a value the broker already has may be sent to a client on SUBSCRIBE or on connect
     * ("Publish own states on connect"). Live forwards do not pass here.
     *
     * @param client The receiving client
     * @param id The state id
     * @returns false if the value must not be replayed
     */
    mayReplay(client, id) {
        // "Do not replay topics" (#709): never handed out as the value the broker already had, in
        // every mode. Live forwards do not pass here.
        if ((0, common_1.isIgnoredTopic)(id, this.noReplayTopicsRegexes)) {
            if (this.config.debug) {
                this.adapter.log.debug(`Client [${client.id}] not replaying the stored value of "${id}"`);
            }
            return false;
        }
        if (this.replayMode === 'retained' && !this.isRetained(id)) {
            if (this.config.debug) {
                this.adapter.log.debug(`Client [${client.id}] "${id}" is not retained, not replaying it`);
            }
            return false;
        }
        return true;
    }
    /**
     * Whether the last value of a state counts as retained (#314). A value that a client published
     * with RETAIN 1 is retained until the client deletes it with an empty retained message; a later
     * message with RETAIN 0 does not change that (MQTT-3.3.1-12). The replayed value is always the
     * current state, in ioBroker the state is the source of truth. A value set in ioBroker is
     * published with RETAIN 1 unless "Publish messages without retain flag" is on, so a state from the
     * "publish" mask counts as retained as long as no client published it without RETAIN.
     *
     * @param id The state id
     * @returns Whether the value may be replayed in mode "retained"
     */
    isRetained(id) {
        return this.retainFlags.get(id) ?? (!this.config.noRetain && !this.namespaceRegEx.test(id));
    }
    /**
     * Remembers the RETAIN flag of a message a client published (#314).
     *
     * @param id The state id
     * @param retain The RETAIN flag of the message
     * @param empty Whether the payload is empty, which deletes a retained message (MQTT-3.3.1-10)
     */
    noteClientPublish(id, retain, empty) {
        if (retain) {
            this.setRetainFlag(id, !empty);
        }
        else if (!this.retainFlags.get(id)) {
            this.setRetainFlag(id, false);
        }
    }
    /**
     * Remembers that a state was changed in ioBroker (#314). Changes this instance wrote for a client
     * come back here too (from = this instance) and are already handled by noteClientPublish().
     *
     * @param id The state id
     * @param state The new state, or null/undefined if it was deleted
     */
    noteIoBrokerChange(id, state) {
        if (!state) {
            if (this.retainFlags.delete(id)) {
                this.scheduleRetainSave();
            }
            return;
        }
        // without RETAIN a change does not replace the retained message (MQTT-3.3.1-12)
        if (this.config.noRetain || (state.from === this.ownFrom && this.retainFlags.has(id))) {
            return;
        }
        if (this.namespaceRegEx.test(id)) {
            this.setRetainFlag(id, true);
        }
        else if (this.retainFlags.delete(id)) {
            // retained is the default for a state outside this instance, see isRetained()
            this.scheduleRetainSave();
        }
    }
    setRetainFlag(id, retained) {
        if (this.retainFlags.get(id) !== retained) {
            this.retainFlags.set(id, retained);
            this.scheduleRetainSave();
        }
    }
    /**
     * Reads which topics are retained from the file storage. A missing or broken file starts with
     * an empty list. Flags noted since the start are newer and are kept.
     */
    async loadRetainFlags() {
        let data;
        try {
            const res = await this.adapter.readFileAsync(this.adapter.namespace, RETAINED_FILE);
            data = JSON.parse(res.file.toString());
        }
        catch (e) {
            this.adapter.log.debug(`No list of retained topics read, starting with an empty one: ${e}`);
            return;
        }
        for (const [list, retained] of [
            [data?.retained, true],
            [data?.notRetained, false],
        ]) {
            if (Array.isArray(list)) {
                for (const id of list) {
                    if (typeof id === 'string' && !this.retainFlags.has(id)) {
                        this.retainFlags.set(id, retained);
                    }
                }
            }
        }
    }
    scheduleRetainSave() {
        if (this.unloading) {
            // no timer any more: a change from a closing connection (e.g. its will) is written at once
            void this.saveRetainFlags();
            return;
        }
        this.retainedSaveTimer ||= this.adapter.setTimeout(() => {
            this.retainedSaveTimer = null;
            void this.saveRetainFlags();
        }, RETAINED_SAVE_DELAY);
    }
    /**
     * Writes which topics are retained to the file storage. Only what differs from the default of
     * isRetained() is stored: retained states, and states outside this instance that are not.
     */
    async saveRetainFlags() {
        const retained = [];
        const notRetained = [];
        for (const [id, flag] of this.retainFlags) {
            if (flag) {
                retained.push(id);
            }
            else if (!this.namespaceRegEx.test(id)) {
                notRetained.push(id);
            }
        }
        try {
            await this.adapter.writeFileAsync(this.adapter.namespace, RETAINED_FILE, JSON.stringify({ retained, notRetained }));
            this.retainedSaveFailed = false;
        }
        catch (e) {
            // logged once, a broken file storage would otherwise fill the log every few seconds
            if (!this.retainedSaveFailed) {
                this.retainedSaveFailed = true;
                this.adapter.log.warn(`Cannot store the list of retained topics: ${e}`);
            }
        }
    }
    sendState2Client(client, id, state, qos, retain, cb, delivery = 'live') {
        if (messageboxRegex.test(id)) {
            return;
        }
        if (delivery === 'retained' && !this.mayReplay(client, id)) {
            cb?.(id);
            return;
        }
        // Binary state: send the raw file bytes instead of the stored URL string
        const binaryTopic = this.id2topic[id];
        if (binaryTopic && this.topic2id[binaryTopic]?.obj?.native?.binary) {
            this.sendBinaryState2Client(client, id, qos, retain, cb, delivery);
            return;
        }
        this.getMqttMessage(client, id, state, qos, retain, (_err, message, client) => {
            if (message) {
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] send to this client "${message.topic}": ${message.payload !== null ? message.payload : 'deleted'}`);
                }
                this.deliver(client, message);
            }
            cb?.(id);
        }, delivery);
    }
    /**
     * Sends a binary state to a subscribed client by reading its raw bytes back from the file
     * storage (the state value itself only holds the file URL).
     */
    sendBinaryState2Client(client, id, qos, retain, cb, delivery = 'live') {
        const topic = this.id2topic[id];
        const file = topic ? this.topic2id[topic]?.obj?.native?.file : undefined;
        // Determine whether the client is subscribed and with which QoS
        const subscriptions = this.deliveringSubscriptions(client, id, false, delivery);
        if (!topic || !file || !subscriptions.length) {
            // not subscribed or file unknown
            cb?.(id);
            return;
        }
        const messageQos = this.deliveryQos(subscriptions, qos);
        this.adapter
            .readFileAsync(this.adapter.namespace, file)
            .then(res => {
            const data = res?.file;
            if (data === undefined || data === null) {
                cb?.(id);
                return;
            }
            const wireRetain = this.effectiveRetain(client, subscriptions, retain ?? false, delivery);
            const message = this.addMessageAttributes({
                topic,
                payload: data,
                qos: messageQos,
                retain: wireRetain,
                ts: Date.now(),
                count: 0,
                messageId: 0,
            }, { qos: messageQos, retain: wireRetain, binary: true }, client);
            const properties = this.outgoingProperties(client, id, subscriptions);
            if (properties) {
                message.properties = properties;
            }
            if (this.config.debug) {
                this.adapter.log.debug(`Client [${client.id}] send binary to this client "${message.topic}" (${data.length} bytes)`);
            }
            this.deliver(client, message);
            cb?.(id);
        })
            .catch(err => {
            this.adapter.log.warn(`Cannot read binary file "${file}" for topic "${topic}": ${err}`);
            cb?.(id);
        });
    }
    sendStates2Client(client, list, done) {
        if (list?.length) {
            const id = list.shift() || '';
            this.sendState2Client(client, id, this.states[id], 
            // the value the broker has: the QoS of the subscription
            undefined, !this.config.noRetain, () => this.adapter.setTimeout(() => this.sendStates2Client(client, list, done), this.config.sendInterval), 
            // these are the values the broker already had, not live forwards
            'retained');
        }
        else {
            done?.();
        }
    }
    /**
     * Sends every connected client the values of its subscriptions again, even if they did not
     * change, every "republishInterval" seconds (#371). They go out like the values sent on connect:
     * "Do not replay topics" and "Only retained values" apply, so a command is not executed again.
     * A client still busy with the previous run, or waiting for the values sent on connect, is
     * skipped this time.
     */
    republishAll() {
        for (const client of Object.values(this.clients)) {
            if (!client || client._sendOnStart || client._republishing) {
                continue;
            }
            client._republishing = true;
            this.sendStates2Client(client, Object.keys(this.states), () => (client._republishing = false));
        }
    }
    resendMessages2Client(client, messages, i) {
        i ||= 0;
        if (messages && i < messages.length) {
            if (messages[i].expiresAt && messages[i].expiresAt <= Date.now()) {
                this.adapter.log.debug(`Client [${client.id}] Queued message for "${messages[i].topic}" expired, not resending it`);
                messages.splice(i, 1);
                setImmediate(() => this.resendMessages2Client(client, messages, i));
                return;
            }
            let next = i + 1;
            try {
                messages[i].ts = Date.now();
                messages[i].count = 0; // keep at 0 in case checkResends fires between resend steps
                this.adapter.log.debug(`Client [${client.id}] Resend messages on connect: ${messages[i].topic} and id ${messages[i].messageId} (${messages[i].cmd}) = ${messages[i].payload}`);
                if (messages[i].cmd === 'publish' && !messages[i].qos) {
                    // A QoS 0 message kept for the offline client goes out once and is done: nothing
                    // acknowledges it, so it must not stay in the queue (and be sent again and again)
                    client.publish(messages[i]);
                    messages.splice(i, 1);
                    next = i;
                }
                else if (messages[i].cmd === 'publish' && messages[i].released) {
                    // The client already has the message and confirmed it with PUBREC: only the
                    // PUBREL is repeated, never the PUBLISH again (MQTT-4.3.3-1, MQTT-4.4.0-1)
                    client.pubrel({ messageId: messages[i].messageId });
                }
                else if (messages[i].cmd === 'publish') {
                    // An unacknowledged message is sent again with the identifier it had
                    // (MQTT-4.4.0-1). Only one without an identifier, or whose identifier is
                    // taken by another queued message, gets a new one.
                    if (!messages[i].messageId ||
                        this.isMessageIdInFlight(client, messages[i].messageId, messages[i])) {
                        messages[i].messageId = this.getNextMessageId(client);
                    }
                    // DUP only for a real redelivery; a message queued while the client was offline
                    // goes out for the first time (MQTT-3.3.1-1)
                    messages[i].dup = !!messages[i].sent && messages[i].qos > 0;
                    client.publish(messages[i]);
                    messages[i].sent = true;
                }
            }
            catch (e) {
                this.adapter.log.warn(`Client [${client.id}] Cannot resend message: ${e}`);
            }
            if (this.config.sendInterval) {
                this.adapter.setTimeout(() => this.resendMessages2Client(client, messages, next), this.config.sendInterval);
            }
            else {
                setImmediate(() => this.resendMessages2Client(client, messages, next));
            }
        }
        else {
            // return;
        }
    }
    /*
     4.7.1.2 Multi-level wildcard

     The number sign (‘#’ U+0023) is a wildcard character that matches any number of levels within a topic. The multi-level wildcard represents the parent and any number of child levels. The multi-level wildcard character MUST be specified either on its own or following a topic level separator. In either case it MUST be the last character specified in the Topic Filter [MQTT-4.7.1-2].

     Non-normative comment,
     For example, if a Client subscribes to “sport/tennis/player1/#”, it would receive messages published using these topic names:
     ·         “sport/tennis/player1”
     ·         “sport/tennis/player1/ranking”
     ·         “sport/tennis/player1/score/wimbledon”

     Non-normative comment
     ·         “sport/#” also matches the singular “sport”, since # includes the parent level.
     ·         “#” is valid and will receive every Application Message
     ·         “sport/tennis/#” is valid
     ·         “sport/tennis#” is not valid
     ·         “sport/tennis/#/ranking” is not valid

     */
    checkPattern(patterns, id) {
        const pattern = Object.keys(patterns).find(p => patterns[p].regex.test(id));
        return pattern ? patterns[pattern] : null;
    }
    async processTopic(id, topic, message, qos, retain, isAck, ignoreClient, expiryInterval) {
        if (id === `${this.adapter.namespace}.info.connection`) {
            this.adapter.log.debug(`Ignore State update for ${id} because adapter internal state.`);
            return;
        }
        if (ignoreClient.__secret) {
            this.lastPublisher[id] = { secret: ignoreClient.__secret, ts: Date.now() };
        }
        this.clientPublishQos[id] = qos;
        this.noteClientPublish(id, retain, (0, common_1.isEmptyPayload)(message));
        if (expiryInterval) {
            this.messageExpiry[id] = Date.now() + expiryInterval * 1000;
        }
        else {
            delete this.messageExpiry[id];
        }
        // An empty payload deletes the value (MQTT-3.3.1-10 for a retained message). It becomes null
        // and keeps the type of the state; parsed as a number it was NaN (#682).
        const deleted = this.config.payloadParsing !== 'none' && (0, common_1.isEmptyPayload)(message);
        // expand an old version of objects
        // The payload is parsed only for type detection (the value handling further down
        // still uses the raw `message`): an ioBroker state object yields the type of its
        // `val` (a `val` of null is indeterminate → 'mixed'), and a JSON string that is not
        // a valid ioBroker state object yields 'mixed'.
        const parsedForType = deleted
            ? { message: null, isStateObject: false }
            : (0, common_1.convertMessage)(topic, message, this.adapter, this.config.parseCharCodes, this.config.payloadParsing, undefined, this.config.jsonValueAttribute);
        let messageType = typeof parsedForType.message;
        let stateType = Array.isArray(parsedForType.message)
            ? 'array'
            : messageType === 'string' ||
                messageType === 'number' ||
                messageType === 'boolean' ||
                messageType === 'object'
                ? messageType
                : 'mixed';
        // if it is an ioBroker State object, derive the type from its `val`
        if (parsedForType.isStateObject) {
            if (parsedForType.message.val === null) {
                // val is null: type cannot be determined, use 'mixed'
                stateType = 'mixed';
            }
            else {
                messageType = typeof parsedForType.message.val;
                stateType = Array.isArray(parsedForType.message.val)
                    ? 'array'
                    : messageType === 'string' ||
                        messageType === 'number' ||
                        messageType === 'boolean' ||
                        messageType === 'object'
                        ? messageType
                        : 'mixed';
            }
        }
        else if (typeof parsedForType.message === 'string' && parsedForType.message[0] === '{') {
            // JSON payload that is not a valid ioBroker state object (non-state properties)
            stateType = 'mixed';
        }
        // update a type of state if necessary
        const obj = this.topic2id[topic].obj;
        if (obj &&
            this.namespaceRegEx.test(id) &&
            (!obj.native?.topic ||
                (!deleted && obj.common && obj.common.type !== 'mixed' && obj.common.type !== stateType))) {
            if (!deleted && obj.common && obj.common.type !== 'mixed' && obj.common.type !== stateType) {
                // A topic that changes its type after it had a value becomes "mixed" for good. Taking over
                // the new type each time made the type flip with every message (#340). An object without
                // a value yet (e.g. created by a subscription as "string") takes the type of the first one.
                const previous = this.states[id]?.val;
                const previousType = Array.isArray(previous) ? 'array' : typeof previous;
                const newType = previous !== null && previous !== undefined && previousType !== stateType ? 'mixed' : stateType;
                this.adapter.log.info(`Server: Changed type of "${id}" from "${obj.common.type}" to "${newType}"`);
                obj.common.type = newType;
            }
            obj.native ||= {};
            obj.native.topic = topic;
            // Not awaited: the messages of a client are handled side by side, so a message that waited
            // here was overtaken by the next one of the topic, which then was written and forwarded
            // first (MQTT-4.6.0-6). The object write is sent before the state write anyway.
            this.adapter
                .setForeignObjectAsync(id, obj)
                .catch(e => this.adapter.log.error(`Could not update object "${id}": ${e.message}`));
        }
        if (this.config.debug) {
            this.adapter.log.debug(`Server received "${topic}" (${typeof message}): ${JSON.stringify(message)}`);
        }
        if (deleted || parsedForType.message != null) {
            let value;
            if (deleted) {
                value = { val: null, ack: isAck };
            }
            else if (typeof parsedForType.message === 'object') {
                if (parsedForType.isStateObject) {
                    value = parsedForType.message;
                }
                else {
                    value = { val: JSON.stringify(parsedForType.message), ack: isAck };
                }
            }
            else {
                value = { val: parsedForType.message, ack: isAck };
            }
            if (value.val !== undefined &&
                value.val !== null &&
                this.namespaceRegEx.test(this.topic2id[topic].id) &&
                this.topic2id[topic].obj?.common &&
                this.topic2id[topic].obj.common.type !== 'mixed' &&
                this.topic2id[topic].obj.common.type !== typeof value.val) {
                this.adapter.log.info(`Server: Changed type of "${this.topic2id[topic].id}" from "${this.topic2id[topic].obj.common.type}" to "mixed"`);
                // Not awaited, see above: the cached type is set first, so the next message sees it
                const objId = this.topic2id[topic].id;
                this.topic2id[topic].obj.common.type = 'mixed';
                this.adapter
                    .extendObjectAsync(objId, { common: { type: 'mixed' } })
                    .catch(err => this.adapter.log.warn(`Error while updating object "${objId}" for Server: ${err}`));
            }
            // Before the write: the type check above takes the previous value from here, and the next
            // message of the topic may be handled before this write resolved
            this.states[id] = value;
            try {
                await this.adapter.setForeignStateAsync(id, value);
            }
            catch {
                // ignore
            }
        }
        else {
            this.states[id] = { val: null, ack: isAck };
        }
        // send a message to all other clients
        if (this.config.onchange && this.server && (deleted || parsedForType.message != null)) {
            setImmediate(() => {
                let state;
                if (deleted) {
                    // goes out as an empty payload again
                    state = { val: null, ack: isAck };
                }
                else if (typeof parsedForType.message === 'object') {
                    if (parsedForType.isStateObject) {
                        state = parsedForType.message;
                    }
                    else {
                        state = { val: JSON.stringify(parsedForType.message) };
                    }
                }
                else {
                    state = { val: parsedForType.message, ack: isAck };
                }
                const sharedRecipients = this.resolveSharedRecipients(id);
                Object.keys(this.clients).forEach(k => {
                    // if 'get' and 'set' have different topic names, send state to issuing a client too.
                    if (this.mayReceiveOwnMessage(this.clients[k], ignoreClient, id, state) &&
                        this.isRecipient(this.clients[k], id, sharedRecipients, state)) {
                        this.sendState2Client(this.clients[k], id, state, qos, retain);
                    }
                });
            });
        }
        // ELSE
        // this will be done indirectly. The message will be sent to js-controller, and if the adapter is subscribed, it gets this message over stateChange
    }
    /**
     * Resolves a received topic back to the state ID it was published from, for IDs that cannot be
     * restored from the topic because "+"/"#"/whitespace were replaced with "_".
     *
     * This must also correct an *already cached* mapping: `topic2id` is filled first-wins by
     * `sendState2Client`, so on an installation that still carries a leftover
     * `mqtt.<n>.<lossy topic>` state (created by this bug before it was fixed) that leftover can
     * claim the topic before any message arrives. The cache entry is dropped so the caller
     * re-runs the object lookup for the correct ID.
     *
     * The scan itself is O(number of published states), so it runs at most once per topic.
     *
     * @param topic The received topic (already stripped of a possible "/set" suffix)
     * @param id The ID the topic was converted to (or the cached one)
     * @returns The original state ID, or `id` unchanged if the topic does not belong to one
     */
    resolveTopicId(topic, id) {
        if (this.resolvedTopics[topic]) {
            return id;
        }
        this.resolvedTopics[topic] = true;
        const knownId = (0, common_1.findIdForTopic)(topic, this.states, this.config.prefix, this.adapter.namespace, this.config.removePrefix);
        if (!knownId || knownId === id) {
            return id;
        }
        this.adapter.log.debug(`Topic "${topic}" resolved to the published state "${knownId}"`);
        if (this.topic2id[topic]) {
            this.adapter.log.warn(`Topic "${topic}" was mapped to "${this.topic2id[topic].id}" instead of "${knownId}". ` +
                `"${this.topic2id[topic].id}" is a leftover of an earlier version and can be deleted.`);
            delete this.topic2id[topic];
        }
        return knownId;
    }
    /**
     * Looks up or creates the object of a topic. Callers for the same topic at the same time share
     * one lookup, so a message that arrives meanwhile can wait for it.
     *
     * @param id The state id for the topic
     * @param topic The topic
     * @param message The first payload, only used to choose the type of a new state
     * @returns Resolves when topic2id[topic] is ready, rejects if the object must not be created
     */
    checkObject(id, topic, message) {
        let pending = this.pendingObjects.get(topic);
        if (!pending) {
            pending = this.findOrCreateObject(id, topic, message).finally(() => this.pendingObjects.delete(topic));
            this.pendingObjects.set(topic, pending);
        }
        return pending;
    }
    async findOrCreateObject(id, topic, message) {
        // Topic of a state we publish ourselves whose ID cannot be restored from it
        // ("+"/"#"/whitespace became "_") — resolve it back to the original state.
        // For a received message this already happened in `onMessage`; this call covers the
        // subscribe and "last will" paths.
        id = this.resolveTopicId(topic, id);
        if ((0, common_1.isIgnoredTopic)(id, this.ignoredTopicsRegexes)) {
            return;
        }
        this.topic2id[topic] ||= {
            id: '',
            obj: { _id: '', common: {}, native: {}, type: 'state' },
            processing: true,
        };
        if (this.config.debug) {
            this.adapter.log.debug(`Check object for topic "${topic}"`);
        }
        let obj = null;
        try {
            obj = await this.adapter.getObjectAsync(id);
        }
        catch {
            // ignore
        }
        if (obj &&
            obj._id?.startsWith(`${this.adapter.namespace}.`) &&
            obj.type === 'folder' &&
            obj.native?.autocreated === 'by automatic ensure logic') {
            // ignore a default created object because we now have a more defined one
            obj = null;
        }
        if (!obj) {
            try {
                obj = await this.adapter.getForeignObjectAsync(id);
            }
            catch {
                // ignore
            }
            if (obj &&
                obj._id?.startsWith(`${this.adapter.namespace}.`) &&
                obj.type === 'folder' &&
                obj.native?.autocreated === 'by automatic ensure logic') {
                // ignore a default created object because we now have a more defined one
                obj = null;
            }
            if (!obj) {
                id = `${this.adapter.namespace}.${id}`;
                if (this.config.ignoreNewObjects) {
                    this.adapter.log.warn(`Object ${id} ignored and not created`);
                    throw new Error(`Object ${id} not exists`);
                }
                // only for type detection
                const parsedMessage = (0, common_1.convertMessage)(topic, message, this.adapter, this.config.parseCharCodes, this.config.payloadParsing, undefined, this.config.jsonValueAttribute);
                let stateType;
                if (parsedMessage.isStateObject) {
                    stateType = typeof parsedMessage.message.val;
                    stateType = Array.isArray(parsedMessage.message.val)
                        ? 'array'
                        : parsedMessage.message.val !== null &&
                            (stateType === 'string' ||
                                stateType === 'number' ||
                                stateType === 'boolean' ||
                                stateType === 'object')
                            ? stateType
                            : 'mixed';
                }
                else {
                    const messageType = typeof parsedMessage.message;
                    stateType = Array.isArray(parsedMessage.message)
                        ? 'array'
                        : parsedMessage.message !== null &&
                            (messageType === 'string' ||
                                messageType === 'number' ||
                                messageType === 'boolean' ||
                                messageType === 'object')
                            ? messageType
                            : 'mixed';
                }
                // create state
                obj = {
                    _id: id,
                    common: {
                        name: topic,
                        write: true,
                        read: true,
                        role: 'state',
                        desc: 'mqtt server variable',
                        type: stateType,
                    },
                    native: {
                        topic,
                    },
                    type: 'state',
                };
                if (typeof parsedMessage.message === 'string' && parsedMessage.message[0] === '{') {
                    // JSON payload that is not a valid ioBroker state object (non-state properties)
                    obj.common.type = 'mixed';
                }
                this.adapter.log.debug(`Create object for topic: ${topic}[ID: ${id}]`);
                try {
                    await this.adapter.setForeignObject(id, obj);
                }
                catch {
                    // ignore
                }
            }
            else if (this.config.debug) {
                this.adapter.log.debug(`    Found object for topic "${topic}" = ${obj._id}`);
            }
        }
        else if (this.config.debug) {
            this.adapter.log.debug(`    Found object for topic "${topic}" = ${obj._id}`);
        }
        if (obj && !obj._id) {
            obj._id = id;
        }
        const stateObj = obj;
        this.topic2id[topic].id = stateObj._id;
        this.topic2id[topic].obj = stateObj;
        this.topic2id[topic].processing = false;
        // do not wait for the finish of the function
        (0, common_1.ensureObjectStructure)(this.adapter, stateObj._id, this.verifiedObjects).catch(e => this.adapter.log.error(e));
    }
    /**
     * Stores a received binary payload as a file in the adapter's file storage, updates the
     * corresponding state with the file URL and forwards the raw bytes to the other subscribed
     * clients. Used for topics matching `binaryTopics`.
     */
    async storeBinaryMessage(id, topic, message, isAck, qos, retain, ignoreClient) {
        const file = (0, common_1.topic2filename)(topic);
        // Resolve / create the object only once, then reuse it from the cache
        if (!this.topic2id[topic]?.obj?.native?.binary) {
            let obj = null;
            try {
                obj = await this.adapter.getObjectAsync(id);
            }
            catch {
                // ignore
            }
            if (!obj) {
                try {
                    obj = await this.adapter.getForeignObjectAsync(id);
                }
                catch {
                    // ignore
                }
            }
            if (obj?._id?.startsWith(`${this.adapter.namespace}.`) &&
                obj.type === 'folder' &&
                obj.native?.autocreated === 'by automatic ensure logic') {
                // ignore a default created folder object because we now have a more defined one
                obj = null;
            }
            const fullId = obj?._id || `${this.adapter.namespace}.${id}`;
            if (!obj) {
                if (this.config.ignoreNewObjects) {
                    this.adapter.log.warn(`Object ${fullId} ignored and not created`);
                    return;
                }
                obj = {
                    _id: fullId,
                    type: 'state',
                    common: {
                        name: topic,
                        read: true,
                        write: false,
                        role: 'text.url',
                        type: 'string',
                        desc: 'mqtt binary payload (stored as file)',
                    },
                    native: { topic, binary: true, file, meta: this.adapter.namespace },
                };
                this.adapter.log.debug(`Create binary (file) object for topic: ${topic}[ID: ${fullId}]`);
                try {
                    await this.adapter.setForeignObject(fullId, obj);
                }
                catch (err) {
                    this.adapter.log.error(`Could not create object "${fullId}": ${err.message}`);
                    return;
                }
            }
            else if (!obj.native?.binary ||
                obj.native.file !== file ||
                obj.native.topic !== topic ||
                obj.common?.role !== 'url') {
                // migrate an existing object to the file-based representation
                obj.native ||= {};
                obj.native.binary = true;
                obj.native.file = file;
                obj.native.topic = topic;
                obj.native.meta = this.adapter.namespace;
                obj.common ||= {};
                obj.common.role = 'url';
                obj.common.type = 'string';
                try {
                    await this.adapter.setForeignObject(fullId, obj);
                }
                catch (err) {
                    this.adapter.log.error(`Could not update object "${fullId}": ${err.message}`);
                }
            }
            this.topic2id[topic] = { id: fullId, obj: obj };
            this.id2topic[fullId] = topic;
            (0, common_1.ensureObjectStructure)(this.adapter, fullId, this.verifiedObjects).catch(e => this.adapter.log.error(e));
        }
        const entry = this.topic2id[topic];
        try {
            await this.adapter.writeFileAsync(this.adapter.namespace, file, message);
        }
        catch (err) {
            this.adapter.log.error(`Cannot store binary payload of "${topic}" as file "${file}": ${err}`);
            return;
        }
        const url = `/files/${this.adapter.namespace}/${file}`;
        const state = { val: url, ack: isAck };
        if (this.config.debug) {
            this.adapter.log.debug(`Server stored binary "${topic}" (${message.length} bytes) as ${url}`);
        }
        this.clientPublishQos[entry.id] = qos;
        try {
            await this.adapter.setForeignStateAsync(entry.id, state);
        }
        catch {
            // ignore
        }
        this.states[entry.id] = state;
        // forward the binary to all other subscribed clients (like the onchange path in processTopic)
        if (this.config.onchange && this.server) {
            setImmediate(() => {
                const sharedRecipients = this.resolveSharedRecipients(entry.id);
                Object.keys(this.clients).forEach(k => {
                    if (this.mayReceiveOwnMessage(this.clients[k], ignoreClient, entry.id, state) &&
                        this.isRecipient(this.clients[k], entry.id, sharedRecipients, state)) {
                        this.sendState2Client(this.clients[k], entry.id, state, qos, retain);
                    }
                });
            });
        }
    }
    async receivedTopic(packet, client) {
        let isAck = true;
        let topic = packet.topic;
        const message = packet.payload;
        const qos = packet.qos;
        const retain = packet.retain;
        const now = Date.now();
        let id;
        if (this.config.extraSet && packet.topic.match(/\/set$/)) {
            isAck = false;
            packet.topic = packet.topic.substring(0, packet.topic.length - 4);
            topic = packet.topic;
        }
        if (this.topic2id[topic]) {
            id =
                this.topic2id[topic].id ||
                    (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
        }
        else {
            id = (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
        }
        if (!id) {
            this.adapter.log.error(`Client [${client.id}] Invalid topic name: ${JSON.stringify(topic)}`);
            return;
        }
        if ((0, common_1.isIgnoredTopic)(id, this.ignoredTopicsRegexes)) {
            return;
        }
        // Binary payload: store the raw bytes as a file instead of a (lossy) string state
        if ((0, common_1.isBinaryTopic)(id, this.binaryTopicsRegexes)) {
            await this.storeBinaryMessage(id, topic, message, isAck, qos, retain, client);
            return;
        }
        // If state is unknown => create mqtt.X.topic
        const idLength = `${this.adapter.namespace}.${id}`.length;
        if (idLength > this.config.maxTopicLength) {
            // once per topic, a device repeats its topics with every value
            const text = `Client [${client.id}] Topic name is too long (${idLength} > ${this.config.maxTopicLength} characters, see "Maximum topic name length" in the instance settings) and is ignored: ${id.substring(0, 100)}...`;
            if (!this.tooLongTopics[topic]) {
                this.tooLongTopics[topic] = true;
                this.adapter.log.warn(text);
            }
            else {
                this.adapter.log.debug(text);
            }
            return;
        }
        // Topic of a state we publish ourselves whose ID cannot be restored from it
        // ("+"/"#"/whitespace became "_") — resolve it back to the original state. `checkObject`
        // does the same, but it is only reached on a cache miss and the cache may already point
        // to a leftover state (see `resolveTopicId`).
        id = this.resolveTopicId(topic, id);
        if (!this.topic2id[topic] || this.topic2id[topic].processing) {
            // A message that arrives while the object of a new topic is still being created waits for
            // it, so the messages of a topic are written in the order they came (MQTT-4.6.0-6).
            // Before, it was dropped and the older message was written last.
            const pending = this.topic2id[topic]
                ? this.pendingObjects.get(topic)
                : this.checkObject(id, topic, message);
            try {
                await pending;
            }
            catch {
                return;
            }
            // no object (e.g. "Do not create new objects"): the topic is ignored
            if (!this.topic2id[topic] || this.topic2id[topic].processing) {
                return;
            }
        }
        let parsedMessage;
        if (this.topic2id[topic].obj) {
            parsedMessage = (0, common_1.convertMessage)(topic, message, this.adapter, this.config.parseCharCodes, this.config.payloadParsing, client.id, this.config.jsonValueAttribute);
        }
        if (qos) {
            Object.keys(this.persistentSessions).forEach(clientId => {
                if (clientId !== client.id && !this.persistentSessions[clientId].connected) {
                    const state = parsedMessage.isStateObject
                        ? parsedMessage.message
                        : {
                            val: typeof parsedMessage.message === 'object'
                                ? JSON.stringify(parsedMessage.message)
                                : parsedMessage.message,
                            ack: isAck,
                        };
                    // try to collect this message if a client subscribed
                    this.getMqttMessage(this.persistentSessions[clientId], id, state, qos, true, (_err, sendMessage, persistentClient) => 
                    // if sendMessage is defined, then the message should be delivered because subscribed,
                    // but we deliver the original message. Its QoS is the one it is delivered with:
                    // not higher than the subscription allows (MQTT-3.8.4-6)
                    sendMessage &&
                        persistentClient &&
                        this.addMessageWithTopicCheck(persistentClient._messages, {
                            topic,
                            qos: sendMessage.qos,
                            retain,
                            // an identifier of this session, not the one of the publisher
                            messageId: sendMessage.qos
                                ? sendMessage.messageId || this.getNextMessageId(persistentClient)
                                : 0,
                            ts: now,
                            payload: message,
                            count: 0,
                            cmd: 'publish',
                        }));
                }
            });
        }
        await this.processTopic(this.topic2id[topic].id, topic, message, qos, retain, isAck, client, packet.properties?.messageExpiryInterval);
    }
    addMessageWithTopicCheck(arr, message) {
        for (let i = 0; i < arr.length; i++) {
            if (arr[i].topic === message.topic) {
                // if same topic we do not add a new entry but pot. update existing of newer
                if (message.ts > arr[i].ts) {
                    arr[i] = message;
                }
                return;
            }
        }
        arr.push(message);
    }
    /**
     * Publishes the last will of a client whose connection dropped.
     *
     * MQTT 5 lets a client ask for a delay, so a short network hiccup does not announce it as
     * offline: the will is only published once the delay passed and the client did not come back
     * (MQTT-5.0 3.1.3.2.2). The delay is capped by the session expiry interval, because the will
     * must not outlive the session. MQTT 3.1.1 has no delay and is published right away.
     *
     * @param client The client that just disconnected
     */
    publishWill(client) {
        const will = { ...client._will, messageId: 0 };
        const send = () => {
            delete this.delayedWills[client.id];
            void this.receivedTopic(will, client).catch(() => null);
        };
        let delay = client._willDelayInterval ?? 0;
        if (client._sessionExpiryInterval !== undefined) {
            delay = Math.min(delay, client._sessionExpiryInterval);
        }
        if (!delay) {
            send();
            return;
        }
        if (this.unloading) {
            // a delayed will would be cleared right away by destroy(), so it is not scheduled at all
            return;
        }
        this.adapter.log.debug(`Client [${client.id}] will is delayed by ${delay} seconds`);
        if (this.delayedWills[client.id]) {
            this.adapter.clearTimeout(this.delayedWills[client.id]);
        }
        this.delayedWills[client.id] = this.adapter.setTimeout(send, delay * 1000);
    }
    /**
     * The salted password for SCRAM, derived from the configured one exactly once.
     *
     * @returns The salted password
     */
    getScramSaltedPassword() {
        this.scramSaltedPassword ||= (0, scram_1.saltPassword)(this.config.pass || '', this.scramSalt);
        return this.scramSaltedPassword;
    }
    /**
     * Starts a SCRAM-SHA-256 exchange: takes the client's first message and answers with an AUTH
     * packet carrying the server's first message (MQTT-5.0 4.12).
     *
     * @param client The connecting client
     * @param clientFirst The authentication data of its CONNECT packet
     */
    startScram(client, clientFirst) {
        if (!clientFirst?.length) {
            this.adapter.log.warn(`Client [${client.id}] started SCRAM without a first message`);
            this.rejectAuthentication(client);
            return;
        }
        const exchange = new scram_1.ScramExchange(this.config.user, this.scramSalt);
        let serverFirst;
        try {
            serverFirst = exchange.begin(clientFirst);
        }
        catch (e) {
            this.adapter.log.warn(`Client [${client.id}] sent an unusable SCRAM message: ${e.message}`);
            this.rejectAuthentication(client);
            return;
        }
        client._scram = exchange;
        client.auth({
            reasonCode: 0x18, // continue authentication
            properties: { authenticationMethod: scram_1.SCRAM_SHA_256, authenticationData: serverFirst },
        });
    }
    /**
     * Finishes a SCRAM exchange with the client's proof.
     *
     * @param client The authenticating client
     * @param clientFinal The authentication data of its AUTH packet
     * @param reAuthentication Whether this is a re-authentication of an already connected client
     */
    async finishScram(client, clientFinal, reAuthentication) {
        const exchange = client._scram;
        if (!exchange || !clientFinal?.length) {
            this.rejectAuthentication(client, reAuthentication);
            return;
        }
        let serverFinal;
        try {
            serverFinal = exchange.finish(clientFinal, await this.getScramSaltedPassword());
        }
        catch (e) {
            // Always the same message: which half was wrong is not the client's business.
            this.adapter.log.warn(`Client [${client.id}] failed the SCRAM authentication (${e.message})`);
            this.rejectAuthentication(client, reAuthentication);
            return;
        }
        finally {
            client._scram = undefined;
        }
        client.authenticated = true;
        this.adapter.log.info(`Client [${client.id}] authenticated with ${scram_1.SCRAM_SHA_256}`);
        if (reAuthentication) {
            // the connection stays as it is, only the proof was renewed
            client.auth({
                reasonCode: 0x00, // success
                properties: { authenticationMethod: scram_1.SCRAM_SHA_256, authenticationData: serverFinal },
            });
            return;
        }
        const complete = client._completeConnect;
        client._completeConnect = undefined;
        client._scramServerFinal = serverFinal;
        complete?.();
    }
    /**
     * Rejects an authentication attempt and closes the connection.
     *
     * @param client The client to reject
     * @param reAuthentication Whether an established connection is being torn down
     */
    rejectAuthentication(client, reAuthentication = false) {
        client.authenticated = false;
        this.rememberLogin(client, false);
        client._scram = undefined;
        client._completeConnect = undefined;
        if (reAuthentication) {
            // an established connection is ended with a DISCONNECT, not with a CONNACK
            client.disconnect({ reasonCode: 0x87 }); // not authorized
        }
        else {
            client.connack({ reasonCode: 0x87 }); // not authorized
        }
        client.close();
    }
    /**
     * Remembers how the login of a client ended, for the system health of admin
     *
     * @param client the client
     * @param accepted the login was accepted
     */
    rememberLogin(client, accepted) {
        const ip = client.stream?.remoteAddress ?? '';
        // an id the broker assigned changes with every attempt
        (0, health_1.trackLogin)(this.rejectedLogins, client._assignedClientId ? ip : client.id, ip, accepted);
    }
    clientClose(client, reason) {
        if (!client) {
            return;
        }
        // A connection that was taken over by a newer one with the same client ID must not touch
        // the session or the shared subscriptions, they belong to the new connection now.
        const isCurrent = !!this.clients[client.id] && client.__secret === this.clients[client.id].__secret;
        if (isCurrent && this.persistentSessions[client.id]) {
            this.persistentSessions[client.id].connected = false;
        }
        // A shared subscription only makes sense while the client is there; on reconnect it
        // subscribes again. Leaving now keeps messages from being drawn for a gone member.
        if (isCurrent) {
            this.leaveSharedGroups(client.id);
        }
        // never keep a half finished authentication around
        client._scram = undefined;
        client._completeConnect = undefined;
        client._scramServerFinal = undefined;
        // Anything that was still waiting for a free slot belongs into the session queue, so a
        // persistent session replays it on the next connection instead of losing it.
        if (client._pendingMessages?.length) {
            client._messages ||= [];
            client._messages.push(...client._pendingMessages);
            client._pendingMessages = [];
        }
        if (client._sendOnStart) {
            this.adapter.clearTimeout(client._sendOnStart);
            client._sendOnStart = null;
        }
        if (client._resendonStart) {
            this.adapter.clearTimeout(client._resendonStart);
            client._resendonStart = null;
        }
        try {
            if (isCurrent) {
                this.adapter.log.info(`Client [${client.id}] connection closed: ${reason}`);
                delete this.clients[client.id];
                this.updateClients();
                if (client._will && reason !== 'disconnected') {
                    this.publishWill(client);
                }
                client.destroy();
            }
            else {
                client.destroy();
            }
        }
        catch (e) {
            this.adapter.log.warn(`Client [${client.id}] Cannot close client: ${e}`);
        }
    }
    validateRequest(type, client) {
        if (this.config.user && !client.authenticated) {
            this.adapter.log.warn(`Client [${client.id}] sends ${type} after unsuccessful authentication. Ignore!`);
            return false;
        }
        if (this.clients[client.id] && client.__secret !== this.clients[client.id].__secret) {
            this.adapter.log.debug(`Old client ${client.id} with secret ${client.__secret} sends ${type}. Ignore! Actual secret is ${this.clients[client.id].__secret}`);
            return false;
        }
        return true;
    }
    startServer(socket, server, port, bind, ssl, ws) {
        // A TLS server reports a connection after the TLS handshake ("secureConnection"). The WebSocket
        // server always reports "connection", also over HTTPS: listening for "secureConnection" there
        // never accepted a client, so MQTT over secure WebSocket did not work at all.
        const connectionEvent = ssl && !ws ? 'secureConnection' : 'connection';
        // a failed TLS handshake ends before any MQTT packet, so it is logged here or not at all
        if (ssl) {
            const tlsServer = ws ? server : socket;
            // remember the address on the TCP socket: after a reset during the handshake the TLS socket has lost it
            tlsServer?.on('connection', (tcpSocket) => {
                tcpSocket.__mqttAddress = tcpSocket.remoteAddress;
            });
            tlsServer?.on('tlsClientError', (err, tlsSocket) => this.onTlsClientError(err, tlsSocket));
        }
        socket.on(connectionEvent, (stream) => {
            if (ssl && !ws && stream?.remoteAddress) {
                // the next failure of this address is worth a warning again
                this.tlsErrorsLogged.delete((0, common_1.plainAddress)(stream.remoteAddress) ?? '');
            }
            const client = new MqttConnection_1.default(ws ? (0, ws_1.createWebSocketStream)(stream) : stream);
            this.connections.add(client);
            // Store unique connection identifier
            client.__secret = `${Date.now()}_${Math.round(Math.random() * 10000)}`;
            client.on('connect', (options) => {
                if (!options.clientId) {
                    // An empty client ID is only allowed when the client does not ask for a stored
                    // session (MQTT-3.1.3-7/-8); MQTT 3.1 requires 1 to 23 characters. The broker
                    // then assigns a unique ID (MQTT-3.1.3-6) and tells a MQTT 5 client which one
                    // (MQTT-5.0 3.2.2.3.7). Without this, all such clients shared the ID "".
                    // When the instance forces clean sessions, no session is stored anyway, so such
                    // a client is accepted instead of locked out as before.
                    if (client.protocolVersion === 3 ||
                        (client.protocolVersion === 4 &&
                            !options.clean &&
                            this.config.forceCleanSession !== 'clean')) {
                        this.adapter.log.warn(`Client from ${client.stream?.remoteAddress} rejected: empty client ID ${client.protocolVersion === 3 ? 'is not allowed in MQTT 3.1' : 'with clean session = false'}`);
                        client.connack({ returnCode: 2 }); // identifier rejected
                        client.close();
                        return;
                    }
                    options.clientId = `auto-${(0, node_crypto_1.randomBytes)(8).toString('hex')}`;
                    client._assignedClientId = true;
                }
                // set client id
                client.id = options.clientId;
                // MQTT 5 replaced the "clean session" flag: "clean start" only says whether an
                // existing session is resumed, while the session expiry interval decides whether
                // it survives the connection at all (MQTT-5.0 3.1.2.11.2). An interval of 0 —
                // and the absence of the property — means the session ends with the connection.
                client._sessionExpiryInterval =
                    client.protocolVersion === 5 ? (options.properties?.sessionExpiryInterval ?? 0) : undefined;
                // How many unacknowledged QoS 1/2 messages this client accepts at once. The
                // default of 65535 means "no practical limit" (MQTT-5.0 3.1.2.11.3).
                client._receiveMaximum =
                    client.protocolVersion === 5 ? (options.properties?.receiveMaximum ?? 65535) : undefined;
                client._pendingMessages = [];
                if (this.config.forceCleanSession === 'clean') {
                    client.cleanSession = true;
                }
                else if (this.config.forceCleanSession === 'keep') {
                    client.cleanSession = false;
                }
                else if (client._sessionExpiryInterval !== undefined) {
                    client.cleanSession = client._sessionExpiryInterval === 0;
                }
                else {
                    // The old logic always resulted in 'undefined' when cleanSession was not active,
                    // because options.cleanSession was undefined. This led to client.cleanSession being set to undefined.
                    // client.cleanSession = options.cleanSession === undefined ? options.cleanSession : options.clean;
                    // The improved logic below should be better:
                    client.cleanSession = options.cleanSession !== undefined ? options.cleanSession : options.clean;
                }
                client._keepalive = options.keepalive;
                // get possible an old client
                const oldClient = this.clients[client.id];
                // Everything that happens once the client is authenticated. Enhanced
                // authentication needs another round trip first, so this cannot run inline.
                const completeConnect = () => {
                    if (this.config.user) {
                        this.rememberLogin(client, true);
                    }
                    const previous = this.clients[client.id];
                    if (previous && previous !== client) {
                        const oldAddress = previous.stream?.remoteAddress;
                        const newAddress = client.stream?.remoteAddress;
                        if (oldAddress && newAddress && oldAddress !== newAddress) {
                            // Usually two devices with the same client ID: they keep closing each
                            // other's connection, so this has to be visible without debug logging.
                            this.adapter.log.warn(`Client [${client.id}] from ${newAddress} takes over the connection of ${oldAddress}. If this repeats, two devices use the same client ID and keep disconnecting each other`);
                        }
                        else {
                            this.adapter.log.info(`Client [${client.id}] reconnected. Old secret ${previous.__secret}. New secret ${client.__secret}`);
                        }
                        // The new connection takes over the session, the old one has to be closed
                        // (MQTT-3.1.4-2). A MQTT 5 client is told why (MQTT-5.0 3.1.4-3).
                        previous.disconnect({ reasonCode: 0x8e }); // session taken over
                        previous.close();
                    }
                    else if (oldClient) {
                        this.adapter.log.info(`Client [${client.id}] reconnected with secret ${client.__secret}`);
                    }
                    else {
                        this.adapter.log.info(`Client [${client.id}] connected with secret ${client.__secret}`);
                    }
                    let sessionPresent = false;
                    if (!client.cleanSession && this.config.storeClientsTime !== 0) {
                        if (this.persistentSessions[client.id]) {
                            sessionPresent = true;
                            this.persistentSessions[client.id].lastSeen = Date.now();
                        }
                        else {
                            this.persistentSessions[client.id] = {
                                id: client.id,
                                _subsID: {},
                                _subs: {},
                                _messages: [],
                                lastSeen: Date.now(),
                            };
                        }
                        client._messages = this.persistentSessions[client.id]._messages || [];
                        this.persistentSessions[client.id].connected = true;
                    }
                    else if (client.cleanSession && this.persistentSessions[client.id]) {
                        delete this.persistentSessions[client.id];
                    }
                    client._messages ||= [];
                    client.connack({
                        returnCode: 0,
                        // The second byte of the CONNACK is reserved in MQTT 3.1
                        sessionPresent: client.protocolVersion === 3 ? false : sessionPresent,
                        // Only MQTT 5 has CONNACK properties; MqttConnection drops them otherwise.
                        // Only what differs from the defaults is announced — "maximum QoS" for
                        // example must not be sent at all when it is 2 (MQTT-5.0 3.2.2.3.4).
                        properties: {
                            topicAliasMaximum: TOPIC_ALIAS_MAXIMUM,
                            ...(client._assignedClientId ? { assignedClientIdentifier: client.id } : {}),
                            // The client verifies the server with this, so it knows it did not
                            // hand its proof to an impostor (MQTT-5.0 4.12).
                            ...(client._scramServerFinal
                                ? {
                                    authenticationMethod: client._authMethod,
                                    authenticationData: client._scramServerFinal,
                                }
                                : {}),
                        },
                    });
                    client._scramServerFinal = undefined;
                    this.clients[client.id] = client;
                    client._accepted = true;
                    this.updateClients();
                    // The client is back before its will was published, so it must not be sent
                    // any more (MQTT-5.0 3.1.3.2.2).
                    if (this.delayedWills[client.id]) {
                        this.adapter.clearTimeout(this.delayedWills[client.id]);
                        delete this.delayedWills[client.id];
                        this.adapter.log.debug(`Client [${client.id}] reconnected, its delayed will is dropped`);
                    }
                    if (options.will) {
                        // the client's will message options. object that supports the following properties:
                        // topic:   the will topic. string
                        // payload: the will payload. string
                        // qos:     will qos level. number
                        // retain:  will retain a flag. boolean
                        client._will = JSON.parse(JSON.stringify(options.will));
                        client._willDelayInterval =
                            client.protocolVersion === 5 ? (options.will.properties?.willDelayInterval ?? 0) : 0;
                        let id;
                        if (this.topic2id[client._will.topic]) {
                            id =
                                this.topic2id[client._will.topic].id ||
                                    (0, common_1.convertTopic2id)(client._will.topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                        }
                        else {
                            id = (0, common_1.convertTopic2id)(client._will.topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                        }
                        this.checkObject(id, client._will.topic, options.will.payload)
                            .then(() => {
                            // something went wrong while JSON.parse, so the payload of last will not be handled correctly as buffer
                            client._will.payload = options.will.payload;
                            this.adapter.log.debug(`Client [${client.id}] with last will ${JSON.stringify(client._will)}`);
                        })
                            .catch(err => this.adapter.log.info(err.message));
                    }
                    // Send all subscribed variables to a client
                    if (this.config.publishAllOnStart) {
                        // Give to client 2 seconds to send the `subscribe` message
                        client._sendOnStart = this.adapter.setTimeout(() => {
                            client._sendOnStart = null;
                            this.sendStates2Client(client, Object.keys(this.states));
                        }, this.config.sendOnStartInterval);
                    }
                    if (this.persistentSessions[client.id]) {
                        client._subsID = this.persistentSessions[client.id]._subsID;
                        client._subs = this.persistentSessions[client.id]._subs;
                        if (this.persistentSessions[client.id]._messages.length) {
                            // Restart the clock of the queued messages, so that checkResends()
                            // does not take them as unacknowledged for too long and close the
                            // freshly reconnected client before resendMessages2Client() runs.
                            const now = Date.now();
                            for (const msg of this.persistentSessions[client.id]._messages) {
                                msg.count = 0;
                                msg.ts = now;
                            }
                            // give to the client a little bit time
                            client._resendonStart = this.adapter.setTimeout((clientId) => {
                                client._resendonStart = null;
                                if (this.persistentSessions[clientId]) {
                                    this.resendMessages2Client(client, this.persistentSessions[clientId]._messages);
                                }
                            }, 100, client.id);
                        }
                    }
                    // The keep alive (1.5 times the interval, MQTT-3.1.2-24) is checked by checkIdle(),
                    // for TCP and WebSocket alike, and only incoming packets count.
                    if (client._keepalive) {
                        this.adapter.log.debug(`Client [${client.id}] with keepalive ${client._keepalive} set timeout to ${1.5 * client._keepalive} seconds`);
                    }
                };
                // MQTT 5 enhanced authentication: the client names a method instead of sending
                // its password, and the exchange runs over AUTH packets (MQTT-5.0 4.12).
                const authMethod = options.properties?.authenticationMethod;
                if (authMethod) {
                    if (!this.config.user || authMethod !== scram_1.SCRAM_SHA_256) {
                        this.adapter.log.warn(`Client [${client.id}] asked for the unsupported authentication method "${authMethod}"`);
                        client.connack({ reasonCode: 0x8c }); // bad authentication method
                        client.close();
                        return;
                    }
                    client._authMethod = authMethod;
                    client._completeConnect = completeConnect;
                    this.startScram(client, options.properties?.authenticationData);
                    return;
                }
                if (this.config.user) {
                    if (this.config.user !== options.username ||
                        this.config.pass !== (options.password || '').toString()) {
                        // never log the credentials themselves
                        this.adapter.log.warn(`Client [${client.id}] has invalid credentials for user "${options.username ?? ''}"`);
                        client.authenticated = false;
                        this.rememberLogin(client, false);
                        // A rejected login must not end the session of a client that is connected
                        // with the same ID; only an accepted CONNECT takes it over.
                        client.connack({ returnCode: 4 });
                        client.close();
                        return;
                    }
                    client.authenticated = true;
                }
                completeConnect();
            });
            // only when we are the RECEIVER of the message
            client.on('publish', async (packet) => {
                if (!this.validateRequest('publish', client)) {
                    return;
                }
                if (!this.resolveTopicAlias(client, packet)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received publish package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                if (packet.qos === 1) {
                    // send PUBACK to a client
                    client.puback({ messageId: packet.messageId });
                }
                else if (packet.qos === 2) {
                    // The queue holds our own messages too. Their identifiers are ours, not the
                    // client's, so only inbound messages waiting for a PUBREL can be duplicates.
                    const pack = client._messages?.find(e => e.cmd === 'pubrel' && e.messageId === packet.messageId);
                    if (pack) {
                        // The client did not get our PUBREC and sends the message again: it is not
                        // processed twice, but has to be confirmed again, otherwise the client
                        // repeats it forever (MQTT-4.3.3-2, MQTT 5 §4.3.3)
                        this.adapter.log.debug(`Client [${client.id}] Duplicate message with ID ${packet.messageId}, PUBREC sent again`);
                        client.pubrec({ messageId: packet.messageId });
                        return;
                    }
                    packet.ts = Date.now();
                    packet.cmd = 'pubrel';
                    packet.count = 0;
                    client._messages ||= [];
                    client._messages.push(packet);
                    client.pubrec({ messageId: packet.messageId });
                    return;
                }
                await this.receivedTopic(packet, client);
            });
            // response for QoS2
            // only when we are the SENDER of the message
            client.on('pubrec', (packet) => {
                if (!this.validateRequest('pubrec', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received pubrec package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                // remove this message from queue
                const frame = client._messages?.find(e => e.cmd === 'publish' && e.messageId === packet.messageId);
                if (frame && (packet.reasonCode ?? 0) >= 0x80) {
                    // MQTT 5: the client refused the message; the exchange ends here without
                    // PUBREL and the identifier is free again (MQTT 5 §4.3.3)
                    this.adapter.log.debug(`Client [${client.id}] refused message ${packet.messageId} for "${frame.topic}" (reason 0x${packet.reasonCode.toString(16)})`);
                    client._messages.splice(client._messages.indexOf(frame), 1);
                    this.flushPending(client);
                }
                else if (frame) {
                    // From now on only the PUBREL is repeated, never the PUBLISH (MQTT-4.3.3-1)
                    frame.released = true;
                    frame.ts = Date.now();
                    frame.count = 0;
                    client.pubrel({ messageId: packet.messageId });
                }
                else {
                    // The message is not in our queue anymore (e.g. purged after exceeding the
                    // retransmitted limit, or a late/duplicate pubrec). Some devices use a hardcoded
                    // QoS 2 and keep resending pubrec forever until they get a pubrel, which blocks
                    // the whole session. Send pubrel anyway to let the client complete the handshake.
                    this.adapter.log.info(`Client [${client.id}] Received pubrec on ${client.id} for unknown messageId ${packet.messageId} - sending pubrel anyway to complete the QoS 2 handshake`);
                    try {
                        client.pubrel({ messageId: packet.messageId });
                    }
                    catch (e) {
                        this.adapter.log.warn(`Client [${client.id}] Cannot send pubrel for unknown messageId ${packet.messageId}: ${e}`);
                    }
                }
            });
            // response for QoS2
            // only when we are the SENDER of the message
            client.on('pubcomp', (packet) => {
                if (!this.validateRequest('pubcomp', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received pubcomp package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                let pos = -1;
                // remove this message from queue
                if (client._messages) {
                    pos = client._messages.findIndex(e => e.cmd === 'publish' && e.messageId === packet.messageId);
                }
                if (pos !== -1) {
                    client._messages.splice(pos, 1);
                    this.flushPending(client);
                }
                else {
                    this.adapter.log.info(`Client [${client.id}] Received pubcomp for unknown message ID: ${packet.messageId}`);
                }
            });
            // response for QoS2
            // only when we are the RECEIVER of the message
            client.on('pubrel', async (packet) => {
                if (!this.validateRequest('pubrel', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received pubrel package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                // remove this message from queue
                let pos = -1;
                // remove this message from queue
                if (client._messages) {
                    pos = client._messages.findIndex(e => e.cmd === 'pubrel' && e.messageId === packet.messageId);
                }
                if (pos !== -1) {
                    // Taken out of the queue before the await. receivedTopic() waits for the
                    // database, meanwhile another PUBREL can change the queue and `pos` would point to a
                    // different message (one message delivered twice, another one kept forever).
                    const [message] = client._messages.splice(pos, 1);
                    client.pubcomp({ messageId: packet.messageId });
                    await this.receivedTopic(message, client);
                }
                else {
                    // A repeated PUBREL (our PUBCOMP got lost) is confirmed again, otherwise the client
                    // keeps the identifier busy forever (MQTT-4.3.3-2; MQTT 5 with reason 0x92)
                    this.adapter.log.debug(`Client [${client.id}] Received pubrel for unknown message ID: ${packet.messageId}, PUBCOMP sent`);
                    client.pubcomp(client.protocolVersion === 5
                        ? { messageId: packet.messageId, reasonCode: 0x92 }
                        : { messageId: packet.messageId });
                }
            });
            // response for QoS1
            client.on('puback', (packet) => {
                if (!this.validateRequest('puback', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received puback package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                // remove this message from queue
                let pos = -1;
                // remove this message from queue
                if (client._messages) {
                    pos = client._messages.findIndex(e => e.cmd === 'publish' && e.messageId === packet.messageId);
                }
                if (pos !== -1) {
                    this.adapter.log.debug(`Client [${client.id}] Received puback for ${client.id} message ID: ${packet.messageId}`);
                    client._messages.splice(pos, 1);
                    this.flushPending(client);
                }
                else {
                    this.adapter.log.info(`Client [${client.id}] Received puback for unknown message ID: ${packet.messageId}`);
                }
            });
            client.on('subscribe', async (packet) => {
                if (!this.validateRequest('subscribe', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received subscribe package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                const granted = [];
                client._subsID ||= {};
                client._subs ||= {};
                // MQTT 5 names the reason (0x8F Topic Filter invalid), MQTT 3.1.1 only knows 0x80
                const failure = client.protocolVersion === 5 ? 0x8f : 0x80;
                for (let i = 0; i < packet.subscriptions.length; i++) {
                    this.adapter.log.debug(`Client [${client.id}] Handle subscribe: ${JSON.stringify(packet.subscriptions[i])}`);
                    granted.push(packet.subscriptions[i].qos);
                    // MQTT 5 subscription options; undefined for MQTT 3.1.1 clients
                    const { nl, rap, rh } = packet.subscriptions[i];
                    // one identifier applies to every subscription of this SUBSCRIBE packet
                    const subscriptionIdentifier = packet.properties?.subscriptionIdentifier;
                    // "$share/<name>/<filter>" makes this one member of a group that shares the
                    // messages. Everything below works on the plain filter; only the delivery
                    // differs (MQTT-5.0 4.8.2).
                    const { shareName, filter } = (0, common_1.parseSharedTopic)(packet.subscriptions[i].topic);
                    // "#" only at the end, "+" only as a whole level, not empty (MQTT-4.7.1-2,
                    // MQTT-4.7.1-3, MQTT-4.7.3-1): such a filter cannot be subscribed to
                    if (!(0, common_1.isValidTopicFilter)(filter)) {
                        this.adapter.log.warn(`Client [${client.id}] subscribed to the invalid topic filter "${packet.subscriptions[i].topic}"`);
                        granted[i] = failure;
                        continue;
                    }
                    // "No Local" is not allowed on a shared subscription (MQTT-5.0 3.8.3.1)
                    if (shareName && nl) {
                        this.adapter.log.warn(`Client [${client.id}] used "No Local" on the shared subscription "${packet.subscriptions[i].topic}"`);
                        client.disconnect({ reasonCode: 0x82 }); // protocol error
                        client.close();
                        return;
                    }
                    // Retain Handling 2 means the client does not want the value it already
                    // missed, only what is published from now on. A shared subscription never
                    // gets the stored value on subscribe either.
                    const sendKnownValue = this.replayMode !== 'none' && rh !== 2 && !shareName;
                    if (shareName) {
                        // the group matches the IDs of the own namespace too, like a normal
                        // subscription does with its second entry below
                        const { plain, namespaced } = this.filterRegExps(filter);
                        this.joinSharedGroup(shareName, this.sharedPatternFor(filter), new RegExp(`${plain}|${namespaced}`), client.id);
                    }
                    const topic = filter;
                    let id;
                    if (this.topic2id[topic]) {
                        id =
                            this.topic2id[topic].id ||
                                (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                    }
                    else {
                        id = (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                    }
                    if (!id) {
                        this.adapter.log.error(`Client [${client.id}] Invalid topic: ${topic}`);
                        continue;
                    }
                    // if pattern without wildcards
                    if (!id.includes('*') && !id.includes('#') && !id.includes('+')) {
                        // Resolve the topic to a valid id (create the object if needed);
                        // otherwise reject this subscription with a SUBACK failure code (0x80)
                        // and keep processing the remaining subscriptions.
                        if (!this.topic2id[topic]?.id) {
                            try {
                                await this.checkObject(id, topic);
                            }
                            catch {
                                granted[i] = 0x80;
                                continue;
                            }
                        }
                        if (!this.topic2id[topic]?.id) {
                            granted[i] = 0x80;
                            continue;
                        }
                        const exactRegex = new RegExp((0, common_1.pattern2RegEx)(id, this.adapter, this.config.prefix));
                        // Retain Handling 1: the known value only for a new subscription (MQTT-5.0 3.8.3.1)
                        const subscribedBefore = !!client._subsID[this.topic2id[topic].id];
                        client._subsID[this.topic2id[topic].id] = {
                            pattern: id,
                            regex: exactRegex,
                            qos: packet.subscriptions[i].qos,
                            nl,
                            rap,
                            rh,
                            subscriptionIdentifier,
                            shareName,
                        };
                        this.forgetMatches(client);
                        this.adapter.log.debug(`Client [${client.id}] subscribes on "${this.topic2id[topic].id}"`);
                        if (sendKnownValue && !(rh === 1 && subscribedBefore)) {
                            this.adapter.setTimeout(() => {
                                this.adapter.log.debug(`Client [${client.id}] publishOnSubscribe`);
                                this.sendState2Client(client, this.topic2id[topic].id, this.states[this.topic2id[topic].id], undefined, !this.config.noRetain, undefined, 'retained');
                            }, 200);
                        }
                    }
                    else {
                        let pattern = topic;
                        // remove prefix
                        if (pattern.startsWith(this.config.prefix)) {
                            pattern = pattern.substring(this.config.prefix.length);
                        }
                        pattern = pattern.replace(/\//g, '.');
                        if (pattern[0] === '.') {
                            pattern = pattern.substring(1);
                        }
                        const { plain, namespaced } = this.filterRegExps(topic);
                        const namespacedTopic = `${this.adapter.namespace}/${topic}`;
                        // Retain Handling 1: the known values only for a new subscription (MQTT-5.0 3.8.3.1)
                        const subscribedBefore = !!client._subs[topic];
                        // add a simple pattern
                        client._subs[topic] = {
                            regex: new RegExp(plain),
                            qos: packet.subscriptions[i].qos,
                            pattern: pattern,
                            nl,
                            rap,
                            rh,
                            subscriptionIdentifier,
                            shareName,
                        };
                        this.adapter.log.debug(`Client [${client.id}] subscribes on "${topic}" with regex /${plain}/`);
                        // add simple mqtt.0.pattern
                        client._subs[namespacedTopic] = {
                            regex: new RegExp(namespaced),
                            qos: packet.subscriptions[i].qos,
                            pattern: `${this.adapter.namespace}/${pattern}`,
                            nl,
                            rap,
                            rh,
                            subscriptionIdentifier,
                            shareName,
                        };
                        // A SUBSCRIBE to a filter that is already subscribed replaces it (MQTT-3.8.4-3),
                        // so the IDs the old one matched must not keep its QoS and options
                        this.forgetMatches(client);
                        this.adapter.log.debug(`Client [${client.id}] subscribes on "${topic}"  with regex /${namespaced}/`);
                        if (sendKnownValue && !(rh === 1 && subscribedBefore)) {
                            // only the values of this filter, not again those of the other
                            // subscriptions of the client (MQTT-3.8.4-4)
                            const newSubs = {
                                [topic]: client._subs[topic],
                                [namespacedTopic]: client._subs[namespacedTopic],
                            };
                            this.adapter.setTimeout(() => {
                                this.adapter.log.debug(`Client [${client.id}] publishOnSubscribe send all known states`);
                                Object.keys(this.states).forEach(savedId => {
                                    if (this.checkPattern(newSubs, savedId)) {
                                        this.sendState2Client(client, savedId, this.states[savedId], undefined, !this.config.noRetain, undefined, 'retained');
                                    }
                                });
                            }, 200);
                        }
                    }
                }
                client.suback({ granted, messageId: packet.messageId });
            });
            client.on('unsubscribe', (packet) => {
                if (!this.validateRequest('unsubscribe', client)) {
                    return;
                }
                if (this.config.debug) {
                    this.adapter.log.debug(`Client [${client.id}] received unsubscribe package ${JSON.stringify(packet)}`);
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                for (let i = 0; i < packet.unsubscriptions.length; i++) {
                    // "$share/<name>/<filter>" only leaves that group; everything below works on
                    // the plain filter again
                    const { shareName, filter } = (0, common_1.parseSharedTopic)(packet.unsubscriptions[i]);
                    const topic = filter;
                    let id;
                    if (this.topic2id[topic]) {
                        id =
                            this.topic2id[topic].id ||
                                (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                    }
                    else {
                        id = (0, common_1.convertTopic2id)(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);
                    }
                    if (!id) {
                        this.adapter.log.error(`Client [${client.id}] unsubscribes from invalid topic: ${topic}`);
                        continue;
                    }
                    if (shareName) {
                        this.leaveSharedGroups(client.id, this.sharedPatternFor(topic));
                        this.adapter.log.info(`Client [${client.id}] left the shared subscription "${shareName}" for "${topic}"`);
                    }
                    // if pattern without wildcards
                    if (!id.includes('*') && !id.includes('#') && !id.includes('+')) {
                        // If the state is known
                        if (this.topic2id[topic]) {
                            const _id = this.topic2id[topic].id;
                            if (client._subsID?.[_id]) {
                                delete client._subsID[_id];
                                this.forgetMatches(client);
                                this.adapter.log.debug(`Client [${client.id}] unsubscribes on "${_id}"`);
                            }
                            else {
                                this.adapter.log.debug(`Client [${client.id}] unsubscribes on unknown "${_id}"`);
                            }
                        }
                        else {
                            this.adapter.log.debug(`Client [${client.id}] unsubscribes on unknown topic "${topic}"`);
                        }
                    }
                    else {
                        let pattern = topic.replace(/\//g, '.');
                        if (pattern[0] === '.') {
                            pattern = pattern.substring(1);
                        }
                        // add a simple pattern
                        if (client._subs?.[topic]) {
                            this.adapter.log.debug(`Client [${client.id}] unsubscribes on "${topic}"`);
                            // the IDs this filter matched are cached and would still be delivered
                            // (MQTT-3.10.4-2)
                            this.forgetMatches(client);
                            delete client._subs[topic];
                            if (client._subs[`${this.adapter.namespace}/${topic}`]) {
                                // add simple mqtt.0.pattern
                                delete client._subs[`${this.adapter.namespace}/${topic}`];
                                this.adapter.log.debug(`Client [${client.id}] unsubscribes on "${this.adapter.namespace}/${topic}"`);
                            }
                        }
                        else {
                            this.adapter.log.debug(`Client [${client.id}] unsubscribes on unknown "${topic}"`);
                        }
                    }
                }
                // MQTT 5 wants one reason code per unsubscribed topic
                client.unsuback({ messageId: packet.messageId, count: packet.unsubscriptions.length });
            });
            // MQTT 5 enhanced authentication (MQTT-5.0 4.12): either the second half of the
            // exchange that started with the CONNECT, or a re-authentication of a client that is
            // already connected.
            client.on('auth', (packet) => {
                const method = packet.properties?.authenticationMethod;
                // The method must not change during a connection (MQTT-5.0 3.15.2.2.2)
                if (!client._authMethod || method !== client._authMethod) {
                    this.adapter.log.warn(`Client [${client.id}] sent AUTH with the wrong method "${method ?? ''}"`);
                    this.rejectAuthentication(client, !!client.authenticated);
                    return;
                }
                if (packet.reasonCode === 0x19) {
                    // re-authentication: only allowed once the client is through
                    if (!client.authenticated) {
                        this.rejectAuthentication(client);
                        return;
                    }
                    this.adapter.log.debug(`Client [${client.id}] re-authenticates`);
                    this.startScram(client, packet.properties?.authenticationData);
                    return;
                }
                if (packet.reasonCode !== 0x18) {
                    this.adapter.log.warn(`Client [${client.id}] sent AUTH with the unexpected reason code ${packet.reasonCode}`);
                    this.rejectAuthentication(client, !!client.authenticated);
                    return;
                }
                void this.finishScram(client, packet.properties?.authenticationData, !!client.authenticated);
            });
            client.on('pingreq', ( /*packet*/) => {
                if (!this.validateRequest('pingreq', client)) {
                    return;
                }
                if (this.persistentSessions[client.id]) {
                    this.persistentSessions[client.id].lastSeen = Date.now();
                }
                this.adapter.log.debug(`Client [${client.id}] pingreq`);
                client.pingresp();
            });
            // connection error handling
            client.on('close', (hadError) => this.clientClose(client, hadError ? 'closed because of error' : 'closed'));
            client.on('error', (e) => this.clientClose(client, e.toString()));
            client.on('disconnect', () => this.clientClose(client, 'disconnected'));
            // the keep alive is checked in checkIdle(); here only the bookkeeping of the open connections
            client.on('close', () => this.connections.delete(client));
        });
        (server || socket)
            .listen(port, bind, () => {
            this.adapter.log.info(`Starting MQTT${ws ? '-WebSocket' : ''}${ssl ? ' (Secure)' : ''}${this.config.user ? ' authenticated' : ''} server on ${bind || '0.0.0.0'}:${port}`);
            this.adapter.log.debug(`The MQTT server${ws ? ' (WebSocket)' : ''} has successfully started!`);
            void this.registerUsedPort(port);
        })
            .on('error', (err) => this.adapter.log.error(`Error starting MQTT (Setting up listener)${ws ? '-WebSocket' : ''}${ssl ? ' (Secure)' : ''}${this.config.user ? ' authenticated' : ''} server on ${bind || '0.0.0.0'}:${port}: ${err}`));
    }
    /**
     * Runs once per second over all open connections:
     * - a client that sent nothing for 1.5 times its keep alive is disconnected (MQTT-3.1.2-24). Only
     *   incoming packets count, so a client that only receives is noticed too; before, the socket
     *   timeout was also reset by our own writes, and WebSocket connections had no timeout at all.
     * - a connection that did not complete its CONNECT within the connect timeout is closed, so half open
     *   sockets (port scanners, a stuck authentication) do not stay forever.
     */
    checkIdle() {
        const now = Date.now();
        // Not a setting in the admin: native.connectTimeout has no field there (30 from
        // io-package.json); it is only read so that the tests can use a short time.
        const connectTimeout = (parseInt(this.config.connectTimeout, 10) || 30) * 1000;
        for (const client of this.connections) {
            if (!client._accepted) {
                if (now - client.openedAt > connectTimeout) {
                    this.adapter.log.debug(`Connection from ${(0, common_1.plainAddress)(client.stream?.remoteAddress)} closed: no CONNECT within ${connectTimeout / 1000} seconds`);
                    this.connections.delete(client);
                    client.destroy();
                }
            }
            else if (client._keepalive && now - client.lastIncoming > client._keepalive * 1500) {
                this.connections.delete(client);
                this.clientClose(client, 'timeout');
            }
        }
    }
    /**
     * Runs every `retransmitInterval`: drops expired messages and closes connections without keep
     * alive whose messages stay unacknowledged; then deletes old sessions.
     *
     * A message is not sent again while the connection stands, to no client. MQTT 5 forbids it
     * (MQTT-4.4.0-1 in 5.0). MQTT 3.1.1 allows it, but over TCP a lost packet means a lost
     * connection anyway: the resend mostly hit clients that were just slow, which then answered
     * twice. As mosquitto does since 1.6, an unacknowledged message is sent again only after a
     * reconnect with a kept session, see resendMessages2Client() (#715).
     *
     * A client with keep alive 0 switched off the only way to notice a dead connection. If a message
     * to it stays unacknowledged for `retransmitInterval` × `retransmitCount`, its connection is
     * closed; a persistent session keeps the message and sends it after the reconnect.
     */
    checkResends() {
        const now = Date.now();
        const timeout = this.config.retransmitInterval * this.config.retransmitCount;
        for (const clientId of Object.keys(this.clients)) {
            const client = this.clients[clientId];
            if (!client?._messages) {
                continue;
            }
            for (let m = client._messages.length - 1; m >= 0; m--) {
                const message = client._messages[m];
                if (message.expiresAt && message.expiresAt <= now) {
                    this.adapter.log.debug(`Client [${clientId}] Message ${message.messageId} for "${message.topic}" expired, dropping it`);
                    client._messages.splice(m, 1);
                    continue;
                }
                // only the messages of the broker: an inbound QoS 2 message waiting for its PUBREL
                // is up to the client
                if (client._keepalive === 0 && message.cmd === 'publish' && now - message.ts >= timeout) {
                    this.adapter.log.warn(`Client [${clientId}] Message ${message.messageId} not acknowledged within ${Math.round(timeout / 1000)} seconds - disconnecting client (keepalive=0)`);
                    this.clientClose(client, 'unresponsive - message not acknowledged');
                    break; // _messages of this client are no longer valid after close
                }
            }
        }
        // delete old sessions
        if (this.config.storeClientsTime !== -1) {
            Object.keys(this.persistentSessions).forEach(id => {
                if (!this.persistentSessions[id] ||
                    now - this.persistentSessions[id].lastSeen > this.config.storeClientsTime * 60000) {
                    delete this.persistentSessions[id];
                }
            });
        }
    }
    init() {
        // create a connected object and state
        this.adapter.getObject('info.connection', (_err, obj) => {
            if (!obj?.common || obj.common.type !== 'string') {
                obj = {
                    _id: 'info.connection',
                    type: 'state',
                    common: {
                        role: 'info.clients',
                        name: {
                            en: 'List of connected clients',
                            de: 'Liste der verbundenen Clients',
                            ru: 'Список подключенных клиентов',
                            it: 'Elenco dei client connessi',
                            es: 'Lista de clientes conectados',
                            pt: 'Lista de clientes conectados',
                            nl: 'Lijst van verbonden clients',
                            fr: 'Liste des clients connectés',
                            pl: 'Lista podłączonych klientów',
                            uk: 'Список підключених клієнтів',
                            'zh-cn': '已连接客户端的列表',
                        },
                        type: 'string',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                };
                this.adapter.extendObject('info.connection', obj, () => this.updateClients());
            }
            else {
                this.updateClients();
            }
        });
        this.config.port = parseInt(this.config.port, 10) || 1883;
        if (this.config.port < 0 || this.config.port > 65535) {
            this.adapter.log.error(`Port ${this.config.port} is invalid, using 1883.`);
            this.config.port = 1883;
        }
        this.config.retransmitInterval ||= 2000;
        this.config.retransmitCount ||= 10;
        if (this.config.storeClientsTime === undefined) {
            this.config.storeClientsTime = 1440;
        }
        else {
            this.config.storeClientsTime = parseInt(this.config.storeClientsTime, 10) || 0;
        }
        // instances of older versions have no value: 7 days, as for new instances
        this.config.removeClientsAfterDays = parseInt((this.config.removeClientsAfterDays ?? 7), 10);
        if (isNaN(this.config.removeClientsAfterDays) || this.config.removeClientsAfterDays < 0) {
            this.config.removeClientsAfterDays = 0;
        }
        try {
            // If using MQTTs, then create a TLS server with tls.createServer(), it's better for the TLS handshake.
            // Otherwise, the server may not send MQTT-CONNACK, and protocol handling could fail.
            this.server = this.config.ssl ? (0, node_tls_1.createServer)(this.config.certificates) : (0, node_net_1.createServer)();
        }
        catch (err) {
            this.adapter.log.error(`Cannot create server: ${err}`);
            this.adapter.terminate(EXIT_CODES.ADAPTER_REQUESTED_TERMINATION);
            return;
        }
        this.server.on('error', (err) => {
            this.adapter.log.error(`Cannot create server: ${err}`);
            this.adapter.terminate(EXIT_CODES.ADAPTER_REQUESTED_TERMINATION);
        });
        // Ask js-controller (>= 8) first whether another instance holds one of our ports, so a
        // failing listen can name it. Older controllers have no registry: listen right away.
        if (this.resourceRegistry()?.checkUsedResource) {
            void this.warnAboutUsedPorts().then(() => this.server && this.startListeners());
        }
        else {
            this.startListeners();
        }
        this.idleTimer = this.adapter.setInterval(() => this.checkIdle(), 1000);
        this.resendTimer = this.adapter.setInterval(() => this.checkResends(), this.config.retransmitInterval || 2000);
        const republishInterval = Number(this.config.republishInterval) || 0;
        if (republishInterval > 0) {
            this.republishTimer = this.adapter.setInterval(() => this.republishAll(), republishInterval * 1000);
        }
        // remove the objects of clients that did not connect for a while: now and once a day
        if (!this.config.doNotCreateClientObjects && this.config.removeClientsAfterDays > 0) {
            const cleanup = () => {
                this.removeStaleClientObjects().catch(e => this.adapter.log.warn(`Cannot remove old client objects: ${e?.message ?? e}`));
            };
            cleanup();
            this.clientsCleanupTimer = this.adapter.setInterval(cleanup, 24 * 3600 * 1000);
        }
    }
    /**
     * Logs a TLS handshake that failed, with the most likely reason. A client retries every few seconds,
     * so each address is logged once as warning and then at debug level, until it connects successfully
     * or fails for another reason.
     * The list of addresses is limited, so a port scan cannot make it grow without limit.
     *
     * @param err the error of the TLS server
     * @param tlsSocket the TLS socket of the failed connection
     */
    onTlsClientError(err, tlsSocket) {
        // When the client closes the connection during the handshake, the TLS socket no longer
        // knows the address. The address noted on the TCP socket below it (_parent, not documented) is used then.
        const address = (0, common_1.plainAddress)(tlsSocket?.remoteAddress || tlsSocket?._parent?.__mqttAddress) || 'unknown address';
        let reason;
        if (err.code === 'ECONNRESET') {
            reason =
                'the client closed the connection during the TLS handshake. Usually it does not trust the certificate of this server (self-signed?), or it was only a port check';
        }
        else if (err.code === 'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA' ||
            err.code === 'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE' ||
            err.code === 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN' ||
            err.code === 'ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED') {
            // the client refused the certificate and said so (e.g. mosquitto), instead of just closing
            reason =
                'the client does not trust the certificate of this server. For a self-signed certificate give the client its CA certificate (e.g. mosquitto: --cafile)';
        }
        else if (err.code === 'ERR_SSL_WRONG_VERSION_NUMBER' || err.code === 'ERR_SSL_HTTP_REQUEST') {
            reason = 'the client does not use TLS. Switch on TLS (SSL) in the client or switch off "SSL" here';
        }
        else if (err.code === 'ERR_SSL_UNSUPPORTED_PROTOCOL' || err.code === 'ERR_SSL_UNEXPECTED_MESSAGE') {
            reason = 'the client uses a TLS version that is too old or not supported';
        }
        else {
            // OpenSSL messages span several lines and name source files: keep the first line only
            reason = String(err.message).split('\n')[0].trim();
        }
        const text = `TLS connection from ${address} failed: ${reason} (${err.code || 'TLS error'})`;
        const code = err.code || err.message;
        if (this.tlsErrorsLogged.get(address) === code) {
            this.adapter.log.debug(text);
            return;
        }
        if (this.tlsErrorsLogged.size >= 100 && !this.tlsErrorsLogged.has(address)) {
            this.tlsErrorsLogged.clear();
        }
        this.tlsErrorsLogged.set(address, code);
        this.adapter.log.warn(text);
    }
    /** The ports this server listens on: MQTT and, if enabled, MQTT over WebSocket on the next one */
    usedPorts() {
        const port = this.config.port; // normalized in init()
        return this.config.webSocket ? [port, port + 1] : [port];
    }
    /** The exclusive-resource API of js-controller 8, or null if the controller does not have it */
    resourceRegistry() {
        const registry = this.adapter;
        return typeof registry.registerUsedResource === 'function' ? registry : null;
    }
    /** Address for the registry entries; an unset or wildcard bind is the registry's default anyway */
    usedBind() {
        return this.config.bind && this.config.bind !== '0.0.0.0' ? this.config.bind : undefined;
    }
    async warnAboutUsedPorts() {
        const registry = this.resourceRegistry();
        if (!registry?.checkUsedResource) {
            return;
        }
        for (const port of this.usedPorts()) {
            try {
                const holders = await registry.checkUsedResource('tcpPort', { port, bind: this.usedBind() });
                if (holders.length) {
                    this.adapter.log.warn(`Port ${port} is already used by ${holders.map(h => h.instance).join(', ')}. The MQTT server will probably not start.`);
                }
            }
            catch (err) {
                this.adapter.log.debug(`Cannot check if port ${port} is free: ${err.message}`);
            }
        }
    }
    /** Reports a port this server listens on to js-controller (>= 8), so it shows up as occupied */
    async registerUsedPort(port) {
        const registry = this.resourceRegistry();
        if (!registry) {
            return;
        }
        try {
            await registry.registerUsedResource('tcpPort', { port, bind: this.usedBind() });
        }
        catch (err) {
            this.adapter.log.warn(`Cannot register port ${port} as used: ${err.message}`);
        }
    }
    startListeners() {
        const port = this.config.port; // normalized in init()
        try {
            this.adapter.log.debug(`The MQTT server is starting now...`);
            this.startServer(this.server, null, port, this.config.bind, this.config.ssl, false);
        }
        catch (err) {
            this.adapter.log.error(`Cannot create server: ${err}`);
            this.adapter.terminate(EXIT_CODES.ADAPTER_REQUESTED_TERMINATION);
            return;
        }
        if (this.config.webSocket) {
            this.serverForWs = this.config.ssl ? (0, node_https_1.createServer)(this.config.certificates) : (0, node_http_1.createServer)();
            this.serverWs = new ws_1.Server({ server: this.serverForWs });
            try {
                this.adapter.log.debug(`The MQTT server (Websocket) is starting now...`);
                this.startServer(this.serverWs, this.serverForWs, port + 1, this.config.bind, this.config.ssl, true);
            }
            catch (err) {
                this.adapter.log.error(`Cannot create server: ${err}`);
                this.adapter.terminate(EXIT_CODES.ADAPTER_REQUESTED_TERMINATION);
            }
        }
    }
}
exports.default = MQTTServer;
//# sourceMappingURL=MQTTServer.js.map
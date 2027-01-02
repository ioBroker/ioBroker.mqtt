import { connect, type MqttClient, type IClientOptions } from 'mqtt';
import { readFileSync } from 'node:fs'; // Load the built-in Node.js file system module
import {
    state2string,
    convertTopic2id,
    convertID2topic,
    ensureObjectStructure,
    isIgnoredTopic,
    parseTopicList,
    isBinaryTopic,
    convertMessage,
    topic2filename,
    findEchoIndex,
    findIdForTopic,
    clientCertificateOptions,
} from './common';
import type { MqttAdapterConfig, MqttTopic } from './types';
import type { BrokerProblem } from './health';

const messageboxRegex = new RegExp('\\.messagebox$');
// Loop protection (#414): maximum number of received values remembered per state id. Entries expire
// after `noEchoInterval` anyway, so this is only a safety net. It must not be small: all values of a
// burst (e.g. the queued messages of a persistent session after a reconnect, mosquitto keeps up to
// 1000 per client) are written before the first state change comes back, and a value pushed out of
// the list would be published back as an old value.
const MAX_RECEIVED_PER_ID = 1000;

/**
 * Detects the CONNACK a broker sends when it does not know the requested protocol level:
 * return code 1 in MQTT 3.1/3.1.1, reason code 0x84 in MQTT 5.
 *
 * @param error The error the mqtt client reported
 * @returns Whether the connection failed because of the protocol version
 */
function isUnsupportedVersionError(error: Error & { code?: number }): boolean {
    return error?.code === 1 || error?.code === 0x84 || /unacceptable|unsupported protocol version/i.test(`${error}`);
}

/**
 * Detects the CONNACK a broker sends when it refuses the login: return code 4 (bad user name or password)
 * or 5 (not authorized) in MQTT 3.1/3.1.1, reason code 0x86 or 0x87 in MQTT 5.
 *
 * @param error The error the mqtt client reported
 * @returns Whether the broker refused the credentials
 */
function isAuthError(error: Error & { code?: number }): boolean {
    return error?.code === 4 || error?.code === 5 || error?.code === 0x86 || error?.code === 0x87;
}

const invalidChars =
    // eslint-disable-next-line no-control-regex, no-misleading-character-class
    /[\x00-\x1F\x7F-\x9F\xAD\u0378\u0379\u037F-\u0383\u038B\u038D\u03A2\u0528-\u0530\u0557\u0558\u0560\u0588\u058B-\u058E\u0590\u05C8-\u05CF\u05EB-\u05EF\u05F5-\u0605\u061C\u061D\u06DD\u070E\u070F\u074B\u074C\u07B2-\u07BF\u07FB-\u07FF\u082E\u082F\u083F\u085C\u085D\u085F-\u089F\u08A1\u08AD-\u08E3\u08FF\u0978\u0980\u0984\u098D\u098E\u0991\u0992\u09A9\u09B1\u09B3-\u09B5\u09BA\u09BB\u09C5\u09C6\u09C9\u09CA\u09CF-\u09D6\u09D8-\u09DB\u09DE\u09E4\u09E5\u09FC-\u0A00\u0A04\u0A0B-\u0A0E\u0A11\u0A12\u0A29\u0A31\u0A34\u0A37\u0A3A\u0A3B\u0A3D\u0A43-\u0A46\u0A49\u0A4A\u0A4E-\u0A50\u0A52-\u0A58\u0A5D\u0A5F-\u0A65\u0A76-\u0A80\u0A84\u0A8E\u0A92\u0AA9\u0AB1\u0AB4\u0ABA\u0ABB\u0AC6\u0ACA\u0ACE\u0ACF\u0AD1-\u0ADF\u0AE4\u0AE5\u0AF2-\u0B00\u0B04\u0B0D\u0B0E\u0B11\u0B12\u0B29\u0B31\u0B34\u0B3A\u0B3B\u0B45\u0B46\u0B49\u0B4A\u0B4E-\u0B55\u0B58-\u0B5B\u0B5E\u0B64\u0B65\u0B78-\u0B81\u0B84\u0B8B-\u0B8D\u0B91\u0B96-\u0B98\u0B9B\u0B9D\u0BA0-\u0BA2\u0BA5-\u0BA7\u0BAB-\u0BAD\u0BBA-\u0BBD\u0BC3-\u0BC5\u0BC9\u0BCE\u0BCF\u0BD1-\u0BD6\u0BD8-\u0BE5\u0BFB-\u0C00\u0C04\u0C0D\u0C11\u0C29\u0C34\u0C3A-\u0C3C\u0C45\u0C49\u0C4E-\u0C54\u0C57\u0C5A-\u0C5F\u0C64\u0C65\u0C70-\u0C77\u0C80\u0C81\u0C84\u0C8D\u0C91\u0CA9\u0CB4\u0CBA\u0CBB\u0CC5\u0CC9\u0CCE-\u0CD4\u0CD7-\u0CDD\u0CDF\u0CE4\u0CE5\u0CF0\u0CF3-\u0D01\u0D04\u0D0D\u0D11\u0D3B\u0D3C\u0D45\u0D49\u0D4F-\u0D56\u0D58-\u0D5F\u0D64\u0D65\u0D76-\u0D78\u0D80\u0D81\u0D84\u0D97-\u0D99\u0DB2\u0DBC\u0DBE\u0DBF\u0DC7-\u0DC9\u0DCB-\u0DCE\u0DD5\u0DD7\u0DE0-\u0DF1\u0DF5-\u0E00\u0E3B-\u0E3E\u0E5C-\u0E80\u0E83\u0E85\u0E86\u0E89\u0E8B\u0E8C\u0E8E-\u0E93\u0E98\u0EA0\u0EA4\u0EA6\u0EA8\u0EA9\u0EAC\u0EBA\u0EBE\u0EBF\u0EC5\u0EC7\u0ECE\u0ECF\u0EDA\u0EDB\u0EE0-\u0EFF\u0F48\u0F6D-\u0F70\u0F98\u0FBD\u0FCD\u0FDB-\u0FFF\u10C6\u10C8-\u10CC\u10CE\u10CF\u1249\u124E\u124F\u1257\u1259\u125E\u125F\u1289\u128E\u128F\u12B1\u12B6\u12B7\u12BF\u12C1\u12C6\u12C7\u12D7\u1311\u1316\u1317\u135B\u135C\u137D-\u137F\u139A-\u139F\u13F5-\u13FF\u169D-\u169F\u16F1-\u16FF\u170D\u1715-\u171F\u1737-\u173F\u1754-\u175F\u176D\u1771\u1774-\u177F\u17DE\u17DF\u17EA-\u17EF\u17FA-\u17FF\u180F\u181A-\u181F\u1878-\u187F\u18AB-\u18AF\u18F6-\u18FF\u191D-\u191F\u192C-\u192F\u193C-\u193F\u1941-\u1943\u196E\u196F\u1975-\u197F\u19AC-\u19AF\u19CA-\u19CF\u19DB-\u19DD\u1A1C\u1A1D\u1A5F\u1A7D\u1A7E\u1A8A-\u1A8F\u1A9A-\u1A9F\u1AAE-\u1AFF\u1B4C-\u1B4F\u1B7D-\u1B7F\u1BF4-\u1BFB\u1C38-\u1C3A\u1C4A-\u1C4C\u1C80-\u1CBF\u1CC8-\u1CCF\u1CF7-\u1CFF\u1DE7-\u1DFB\u1F16\u1F17\u1F1E\u1F1F\u1F46\u1F47\u1F4E\u1F4F\u1F58\u1F5A\u1F5C\u1F5E\u1F7E\u1F7F\u1FB5\u1FC5\u1FD4\u1FD5\u1FDC\u1FF0\u1FF1\u1FF5\u1FFF\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2072\u2073\u208F\u209D-\u209F\u20BB-\u20CF\u20F1-\u20FF\u218A-\u218F\u23F4-\u23FF\u2427-\u243F\u244B-\u245F\u2700\u2B4D-\u2B4F\u2B5A-\u2BFF\u2C2F\u2C5F\u2CF4-\u2CF8\u2D26\u2D28-\u2D2C\u2D2E\u2D2F\u2D68-\u2D6E\u2D71-\u2D7E\u2D97-\u2D9F\u2DA7\u2DAF\u2DB7\u2DBF\u2DC7\u2DCF\u2DD7\u2DDF\u2E3C-\u2E7F\u2E9A\u2EF4-\u2EFF\u2FD6-\u2FEF\u2FFC-\u2FFF\u3040\u3097\u3098\u3100-\u3104\u312E-\u3130\u318F\u31BB-\u31BF\u31E4-\u31EF\u321F\u32FF\u4DB6-\u4DBF\u9FCD-\u9FFF\uA48D-\uA48F\uA4C7-\uA4CF\uA62C-\uA63F\uA698-\uA69E\uA6F8-\uA6FF\uA78F\uA794-\uA79F\uA7AB-\uA7F7\uA82C-\uA82F\uA83A-\uA83F\uA878-\uA87F\uA8C5-\uA8CD\uA8DA-\uA8DF\uA8FC-\uA8FF\uA954-\uA95E\uA97D-\uA97F\uA9CE\uA9DA-\uA9DD\uA9E0-\uA9FF\uAA37-\uAA3F\uAA4E\uAA4F\uAA5A\uAA5B\uAA7C-\uAA7F\uAAC3-\uAADA\uAAF7-\uAB00\uAB07\uAB08\uAB0F\uAB10\uAB17-\uAB1F\uAB27\uAB2F-\uABBF\uABEE\uABEF\uABFA-\uABFF\uD7A4-\uD7AF\uD7C7-\uD7CA\uD7FC-\uF8FF\uFA6E\uFA6F\uFADA-\uFAFF\uFB07-\uFB12\uFB18-\uFB1C\uFB37\uFB3D\uFB3F\uFB42\uFB45\uFBC2-\uFBD2\uFD40-\uFD4F\uFD90\uFD91\uFDC8-\uFDEF\uFDFE\uFDFF\uFE1A-\uFE1F\uFE27-\uFE2F\uFE53\uFE67\uFE6C-\uFE6F\uFE75\uFEFD-\uFF00\uFFBF-\uFFC1\uFFC8\uFFC9\uFFD0\uFFD1\uFFD8\uFFD9\uFFDD-\uFFDF\uFFE7\uFFEF-\uFFFB\uFFFE\uFFFF]/g;

/** Errors of Node.js when the certificate of the broker cannot be verified */
const CERTIFICATE_ERRORS = [
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
];

/** Messages per topic kept while its object is created, see the "message" handler */
const MAX_QUEUED_PER_TOPIC = 100;

const CERTIFICATE_HINT =
    'The certificate of the broker is not trusted. For a self-signed certificate enter its root certificate ' +
    '("Use Self-Signed-Certificate") or switch off "Reject unauthorized servers" in the instance settings.';

/** Errors of Node.js when the broker refuses the certificate of this client, or wants one (#202) */
const CLIENT_CERTIFICATE_ERRORS = [
    'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED',
    'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
    'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN',
    'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
];

const CLIENT_CERTIFICATE_HINT =
    'The broker requires a client certificate or refused the one of this client. Select the certificate ' +
    'of this client and its private key ("Public certificate", "Private certificate") in the instance settings.';

export default class MQTTClient {
    private client: MqttClient | null = null;
    private readonly topic2id: Record<
        MqttTopic,
        {
            processing?: boolean;
            obj: ioBroker.StateObject | null;
            id: string;
            isAck?: boolean;
            message?:
                | { message: string | number | boolean | Record<string, any>; isStateObject: false }
                | { message: ioBroker.State; isStateObject: true };
            /** Messages that arrived while the object of the topic was created */
            queued?: { topic: MqttTopic; message: Buffer }[];
            /** The topic gets no object (e.g. "Do not create new objects"), its messages are dropped */
            ignored?: boolean;
        }
    > = Object.create(null);
    private readonly id2topic: Record<string, MqttTopic> = Object.create(null);
    // Topics for which `resolveTopicId` already scanned the published states, so the scan runs
    // at most once per topic.
    private readonly resolvedTopics: Record<MqttTopic, true> = Object.create(null);
    // Topics ignored for their length, so the warning comes once per topic and not with every value
    private readonly tooLongTopics: Record<MqttTopic, true> = Object.create(null);
    private readonly queueFullLogged: Record<MqttTopic, true> = Object.create(null);
    // Loop protection (#414): values written to a state because they were received from the broker,
    // keyed by state id, together with the time they were received. Used to suppress echoing them back.
    private readonly lastReceived: Record<string, { val: string; ts: number }[]> = Object.create(null);
    // The last state change handled per id. Overlapping subscriptions (e.g. the own namespace and a
    // publish pattern inside it) make js-controller with Redis deliver the same change twice (#746).
    private readonly lastStateChange: Record<string, ioBroker.State> = Object.create(null);
    private readonly namespaceRegEx: RegExp;
    private connected = false;
    // Protocol level to connect with. Starts at the configured one and is lowered to MQTT 3.1.1
    // once a broker rejects it, so a wrong setting does not leave the adapter in a retry loop.
    private protocolVersion: 3 | 4 | 5;
    private protocolVersionRejected = false;
    /** The last connection error that was logged: the same error on every reconnect is logged only once */
    private lastLoggedError = '';
    /** Set by destroy(): errors of the connection that is just being closed are not reported as errors */
    private stopping = false;
    /** Publishes all states again every "republishInterval" seconds (#371) */
    private republishTimer: ioBroker.Interval | undefined | null = null;
    /** The current run of publishAllStates(); a newer run replaces it */
    private publishRun: { periodic: boolean; progress: number; done?: boolean } | null = null;
    /** Why the broker did not accept the last connection: reported to the system health of admin until connected */
    public brokerProblem: BrokerProblem | null = null;
    /** After the broker refused the login, the next attempt comes not earlier than this (in ms) */
    private authErrorReconnectPeriod = 60_000;
    private readonly verifiedObjects = Object.create(null);

    private readonly ignoredTopicsRegexes: RegExp[] = [];
    private readonly ignoredTopics: string[];
    private readonly binaryTopicsRegexes: RegExp[] = [];
    private readonly binaryTopics: string[];
    private readonly adapter: ioBroker.Adapter;
    private readonly config: MqttAdapterConfig;
    private patterns: string[] = [];
    private readonly states: Record<string, ioBroker.State>;

    constructor(adapter: ioBroker.Adapter, states: Record<string, ioBroker.State>) {
        this.adapter = adapter;
        this.states = states;
        this.namespaceRegEx = new RegExp(`^${this.adapter.namespace.replace('.', '\\.')}\\.`);
        this.config = this.adapter.config as MqttAdapterConfig;
        // The admin UI delivers the version as a string
        const configuredVersion = parseInt(this.config.protocolVersion as unknown as string, 10);
        this.protocolVersion = configuredVersion === 3 || configuredVersion === 5 ? configuredVersion : 4;
        const ignored = parseTopicList(
            this.config.ignoredTopics,
            this.adapter,
            this.config.prefix,
            this.config.dotToUnderscore,
        );
        this.ignoredTopics = ignored.patterns;
        this.ignoredTopicsRegexes.push(...ignored.regexes);
        if (ignored.patterns.length) {
            this.adapter.log.info(
                `Ignoring topics: ${ignored.patterns.join(', ')} (RegExp: ${ignored.regexes.map(r => r.source).join(' ')})`,
            );
        }

        const binary = parseTopicList(
            this.config.binaryTopics,
            this.adapter,
            this.config.prefix,
            this.config.dotToUnderscore,
        );
        this.binaryTopics = binary.patterns;
        this.binaryTopicsRegexes.push(...binary.regexes);
        if (binary.patterns.length) {
            this.adapter.log.info(
                `Storing topics as file: ${binary.patterns.join(', ')} (RegExp: ${binary.regexes.map(r => r.source).join(' ')})`,
            );
        }

        // No process.on('uncaughtException') here. In compact mode many adapters share one
        // process: such a handler swallowed the errors of all of them, added one more listener with every
        // start of the instance and was never removed. Errors of the MQTT connection arrive at
        // client.on('error'); everything else is handled by js-controller / adapter-core.
        this.init();

        const republishInterval = (Number(this.config.republishInterval) || 0) * 1000;
        if (republishInterval > 0) {
            this.republishTimer = this.adapter.setInterval(() => this.publishAll(republishInterval), republishInterval);
        }
    }

    public destroy(): void {
        this.stopping = true;
        if (this.republishTimer) {
            this.adapter.clearInterval(this.republishTimer);
            this.republishTimer = null;
        }
        if (this.client) {
            this.client.end();
            this.client = null;
        }
    }

    /**
     * Logs an error of the connection to the broker. The client retries every few seconds, so the same
     * error is logged once and then only at debug level until the connection works or the error changes.
     * Certificate errors get a hint which setting helps. Errors while the instance stops are not errors.
     *
     * @param err the error of the mqtt client
     */
    private logConnectionError(err: Error & { code?: string | number }): void {
        const text = `Client error: ${err}`;
        if (this.stopping) {
            this.adapter.log.debug(text);
            return;
        }
        if (text === this.lastLoggedError) {
            this.adapter.log.debug(text);
            return;
        }
        this.lastLoggedError = text;
        const code = String(err.code);
        const hint = CERTIFICATE_ERRORS.includes(code)
            ? CERTIFICATE_HINT
            : CLIENT_CERTIFICATE_ERRORS.includes(code)
              ? CLIENT_CERTIFICATE_HINT
              : '';
        this.adapter.log.error(hint ? `${text}. ${hint}` : text);
    }

    /** Drops the current connection and builds a new one, e.g. with a lowered protocol version. */
    private reconnect(): void {
        if (this.client) {
            this.client.removeAllListeners();
            this.client.end(true);
            this.client = null;
        }
        this.connected = false;
        void this.adapter.setState('info.connection', false, true);
        this.init();
    }

    /**
     * Forget the object of a deleted state: otherwise the next message of its topic writes the state without object.
     *
     * @param id ID of the deleted object
     */
    public onObjectDeleted(id: string): void {
        for (const [topic, entry] of Object.entries(this.topic2id)) {
            // an object which is being created right now is handled by its creation
            if (entry.id === id && !entry.processing) {
                delete this.topic2id[topic];
            }
        }
    }

    public onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (state && typeof state.ts === 'number') {
            const last = this.lastStateChange[id];
            if (last && last.ts === state.ts && last.ack === state.ack && last.val === state.val) {
                // the same change once more (#746): publishing it would bypass the loop protection,
                // because its echo entry was already used by the first delivery
                return;
            }
            this.lastStateChange[id] = state;
        } else if (!state) {
            delete this.lastStateChange[id];
        }
        this.send2Server(id, state);
    }
    public onMessage(topic: MqttTopic, message: any, retain: boolean, binary: boolean): void {
        this.publishMessage(topic, message, retain, binary);
    }

    /**
     * Remembers a value that was written to a state because it was received from the broker, so a
     * subsequent state change carrying the same value can be recognised as an echo and not be
     * published back (loop protection, #414). Keyed by state id. A no-op when the protection is off.
     *
     * Must be called before the state is written, because the state change may arrive before the
     * write resolved (js-controller 8). Several values may be in flight for one id, so all values
     * received within `noEchoInterval` are kept.
     *
     * @param id The state id
     * @param val The value that is written to the state
     * @returns The remembered entry (to pass to `forgetReceived` if the write fails), or undefined
     */
    private rememberReceived(id: string, val: unknown): { val: string; ts: number } | undefined {
        if (!this.config.noEchoInterval) {
            return undefined;
        }
        const now = Date.now();
        const list = this.pruneReceived(id, now) || [];
        const entry = { val: JSON.stringify(val ?? null), ts: now };
        list.push(entry);
        if (list.length > MAX_RECEIVED_PER_ID) {
            list.splice(0, list.length - MAX_RECEIVED_PER_ID);
        }
        this.lastReceived[id] = list;
        return entry;
    }

    /**
     * Removes a remembered received value again, e.g. because writing the state failed or because
     * its echo was suppressed.
     *
     * @param id The state id
     * @param entry The entry returned by `rememberReceived`
     */
    private forgetReceived(id: string, entry: { val: string; ts: number } | undefined): void {
        const list = this.lastReceived[id];
        if (!entry || !list) {
            return;
        }
        const index = list.indexOf(entry);
        if (index !== -1) {
            list.splice(index, 1);
        }
        if (!list.length) {
            delete this.lastReceived[id];
        }
    }

    /**
     * Drops the remembered received values of a state id that are older than `noEchoInterval`.
     *
     * @param id The state id
     * @param now The current timestamp in ms
     * @returns The remaining list, or undefined if nothing is left
     */
    private pruneReceived(id: string, now: number): { val: string; ts: number }[] | undefined {
        const list = this.lastReceived[id];
        if (!list) {
            return undefined;
        }
        // entries are pushed in the order they were received, so the expired ones are at the start
        while (list.length && now - list[0].ts > this.config.noEchoInterval) {
            list.shift();
        }
        if (!list.length) {
            delete this.lastReceived[id];
            return undefined;
        }
        return list;
    }

    /**
     * Resolves a received topic back to the state ID it was published from, for IDs that cannot be
     * restored from the topic because "+"/"#"/whitespace were replaced with "_".
     *
     * This must also correct an *already cached* mapping: `topic2id` is filled first-wins by
     * `send2Server` / `publishAllStates`, so on an installation that still carries a leftover
     * `mqtt.<n>.<lossy topic>` state (created by this bug before it was fixed) that leftover is
     * published on start and claims the topic before any message arrives. The cache entry is
     * dropped so the caller re-runs the object lookup for the correct ID.
     *
     * The scan itself is O(number of published states), so it runs at most once per topic.
     *
     * @param topic The received topic (already stripped of a possible "/set" suffix)
     * @param id The ID the topic was converted to (or the cached one)
     * @returns The original state ID, or `id` unchanged if the topic does not belong to one
     */
    private resolveTopicId(topic: MqttTopic, id: string): string {
        if (this.resolvedTopics[topic]) {
            return id;
        }
        this.resolvedTopics[topic] = true;

        const knownId = findIdForTopic(
            topic,
            this.states,
            this.config.prefix,
            this.adapter.namespace,
            this.config.removePrefix,
        );

        if (!knownId || knownId === id) {
            return id;
        }

        this.adapter.log.debug(`Topic "${topic}" resolved to the published state "${knownId}"`);

        if (this.topic2id[topic]) {
            this.adapter.log.warn(
                `Topic "${topic}" was mapped to "${this.topic2id[topic].id}" instead of "${knownId}". ` +
                    `"${this.topic2id[topic].id}" is a leftover of an earlier version and can be deleted.`,
            );
            delete this.topic2id[topic];
        }

        return knownId;
    }

    private send2Server(id: string, state: ioBroker.State | null | undefined, cb?: (id: string) => void): void {
        if (!this.client) {
            return;
        }

        // Loop protection (#414): do not publish a value straight back to the broker that we just
        // received from it and stored as a state. The value must match one of the received values
        // and still be within the configured time window, so a later genuine change (or the same
        // value after the window) is published normally. A matching entry is consumed, so every
        // received value suppresses exactly one echo.
        if (state && this.config.noEchoInterval && this.lastReceived[id]) {
            const now = Date.now();
            const received = this.pruneReceived(id, now);
            const index = findEchoIndex(received, JSON.stringify(state.val ?? null), now, this.config.noEchoInterval);
            if (index !== -1) {
                this.forgetReceived(id, received![index]);
                this.adapter.log.debug(`Skip publish of "${id}": echo of a value just received from the broker`);
                cb?.(id);
                return;
            }
        }

        const topic = this.id2topic[id];

        if (!topic) {
            void this.adapter.getForeignObject(id, (_err, obj) => {
                if (!this.client) {
                    return;
                }
                if (!obj) {
                    this.adapter.log.warn(`Cannot resolve topic name for ID: ${id} (object not found)`);
                    cb?.(id);
                    return;
                }
                let _topic;
                if (!obj.native?.topic) {
                    _topic = convertID2topic(
                        obj._id,
                        null,
                        this.config.prefix,
                        this.adapter.namespace,
                        this.config.removePrefix,
                    );
                } else {
                    _topic = obj.native.topic;
                }

                this.id2topic[obj._id] = _topic;
                this.topic2id[_topic] ||= { obj: obj as ioBroker.StateObject, id: obj._id };

                this.send2Server(obj._id, state, cb);
            });
            return;
        }
        this.adapter.log.debug(`send2Server ${id}[${topic}]`);

        // Binary state: publish the raw bytes read back from the file storage
        if (this.topic2id[topic]?.obj?.native?.binary) {
            void this.publishBinaryFromFile(topic);
            cb?.(id);
            return;
        }

        this.publishMessage(this.config.extraSet && state && !state.ack ? `${topic}/set` : topic, state || null);

        cb?.(id);
    }

    private publishMessage(topic: MqttTopic, message: any, retain?: boolean, binary?: boolean): void {
        // The topic is published as it is: the prefix is already part of the topic of a state, and
        // "sendMessage2Client" sends exactly the topic it was given (#448)
        if (message === null || message === undefined) {
            message = null;
            this.adapter.log.debug(`Send to server "${topic}": deleted`);
        } else {
            this.adapter.log.debug(`Send to server "${topic}": ${JSON.stringify(message)}`);
        }

        if (!this.topic2id[topic]) {
            // it is from messageBox, so try to detect binary state
            if (!binary) {
                message = this.toPayload(message);
            }
        } else {
            message =
                // @ts-expect-error binary states are deprecated but could happen
                this.topic2id[topic].obj?.common && this.topic2id[topic].obj.common.type === 'file'
                    ? message
                    : this.toPayload(message);
        }

        this.client?.publish(
            topic,
            message,
            { qos: this.config.defaultQoS, retain: retain ?? this.config.retain },
            err => err && this.adapter.log.error(`client publishMessage: ${err}`),
        );
    }

    /**
     * Converts a state or a value into the payload to publish. A deleted state and a value of null go
     * out as an empty payload, which is how MQTT deletes a value. As the string "null" a device took
     * it as the new value, e.g. Tasmota as its "FullTopic" (#499). The server does the same since #682.
     *
     * @param state The state or the plain value
     * @returns The payload
     */
    private toPayload(state: ioBroker.State | ioBroker.StateValue | undefined): string {
        if (
            state === null ||
            state === undefined ||
            (!this.config.sendStateObject && typeof state === 'object' && state.val === null)
        ) {
            return '';
        }
        return state2string(state, this.config.sendStateObject);
    }

    /**
     * Stores a received binary payload as a file in the adapter's file storage and updates the
     * corresponding state with the file URL. Used for topics matching `binaryTopics`.
     */
    private async storeBinaryMessage(topic: MqttTopic, id: string, message: Buffer, isAck: boolean): Promise<void> {
        const file = topic2filename(topic);

        // Resolve / create the object only once, then reuse it from the cache
        if (!this.topic2id[topic]?.obj) {
            let obj: ioBroker.Object | undefined | null = null;
            try {
                obj = await this.adapter.getObjectAsync(id);
            } catch {
                // ignore
            }
            if (!obj) {
                try {
                    obj = await this.adapter.getForeignObjectAsync(id);
                } catch {
                    // ignore
                }
            }
            if (
                obj?._id?.startsWith(`${this.adapter.namespace}.`) &&
                obj.type === 'folder' &&
                obj.native?.autocreated === 'by automatic ensure logic'
            ) {
                // ignore a default created folder object because we now have a more defined one
                obj = null;
            }

            const fullId = obj?._id || `${this.adapter.namespace}.${id}`;

            if (!obj) {
                if (this.config.ignoreNewObjects) {
                    this.adapter.log.info(`Object ${fullId} ignored and not created`);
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
                } catch (err) {
                    this.adapter.log.error(`Could not create object "${fullId}": ${(err as Error).message}`);
                    return;
                }
            } else if (
                !obj.native?.binary ||
                obj.native.file !== file ||
                obj.native.topic !== topic ||
                obj.common?.role !== 'url'
            ) {
                // migrate an existing object to the file-based representation
                obj.native ||= {};
                obj.native.binary = true;
                obj.native.file = file;
                obj.native.topic = topic;
                obj.native.meta = this.adapter.namespace;
                obj.common ||= {} as ioBroker.StateCommon;
                obj.common.role = 'url';
                obj.common.type = 'string';
                try {
                    await this.adapter.setForeignObject(fullId, obj);
                } catch (err) {
                    this.adapter.log.error(`Could not update object "${fullId}": ${(err as Error).message}`);
                }
            }

            this.topic2id[topic] = { id: fullId, obj: obj as ioBroker.StateObject };
            this.id2topic[fullId] = topic;

            ensureObjectStructure(this.adapter, fullId, this.verifiedObjects).catch(e =>
                this.adapter.log.error(`Cannot ensure object structure: ${e}`),
            );
        }

        const entry = this.topic2id[topic];

        try {
            await this.adapter.writeFileAsync(this.adapter.namespace, file, message);
        } catch (err) {
            this.adapter.log.error(`Cannot store binary payload of "${topic}" as file "${file}": ${err as Error}`);
            return;
        }

        const url = `/files/${this.adapter.namespace}/${file}`;
        if (this.config.debug) {
            this.adapter.log.debug(`Client stored binary "${topic}" (${message.length} bytes) as ${url}`);
        }
        try {
            await this.adapter.setForeignStateAsync(entry.id, { val: url, ack: isAck });
        } catch (err) {
            this.adapter.log.warn(`Error while setting binary state "${entry.id}" for Client: ${err as Error}`);
        }
    }

    /**
     * Publishes a binary state by reading its raw bytes back from the file storage
     * (instead of publishing the file URL that is stored as the state value).
     */
    private async publishBinaryFromFile(topic: MqttTopic, retain?: boolean): Promise<void> {
        const file: string | undefined = this.topic2id[topic]?.obj?.native?.file;
        if (!file) {
            return;
        }
        try {
            const res = await this.adapter.readFileAsync(this.adapter.namespace, file);
            const data = res?.file;
            if (data === undefined || data === null) {
                return;
            }
            this.client?.publish(
                topic,
                data,
                { qos: this.config.defaultQoS, retain: retain ?? this.config.retain },
                err => err && this.adapter.log.error(`client publishBinary: ${err}`),
            );
        } catch (err) {
            this.adapter.log.warn(`Cannot read binary file "${file}" for topic "${topic}": ${err as Error}`);
        }
    }

    /**
     * Publishes all states of the "publish" mask: on connect with "Publish all states at start", and
     * every "republishInterval" seconds even if they did not change (#371).
     *
     * A periodic run is skipped while the broker is not connected (the messages would pile up) and
     * while the previous run still makes progress. A run that made no progress for a whole interval
     * hangs (e.g. the broker does not confirm a QoS 1 message) and is replaced by the new one.
     *
     * @param interval the interval of the periodic run in ms, 0 for the run on connect
     */
    private publishAll(interval: number): void {
        const periodic = interval > 0;
        if (periodic) {
            const previous = this.publishRun;
            if (!this.client?.connected || (previous && !previous.done && Date.now() - previous.progress < interval)) {
                return;
            }
        }
        const toPublish: string[] = [];
        Object.keys(this.states).forEach(id => {
            if (!messageboxRegex.test(id) && !isIgnoredTopic(id, this.ignoredTopicsRegexes)) {
                if (!periodic) {
                    this.adapter.log.debug(`Publishing state ${id}`);
                }
                toPublish.push(id);
            }
        });
        const run = { periodic, progress: Date.now() };
        this.publishRun = run;
        this.publishAllStates(toPublish, run);
    }

    private publishAllStates(toPublish: string[], run: { periodic: boolean; progress: number; done?: boolean }): void {
        if (run !== this.publishRun) {
            // replaced by a newer run
            return;
        }
        run.progress = Date.now();
        if (!toPublish?.length) {
            run.done = true;
            if (run.periodic) {
                this.adapter.log.debug('All states published again');
            } else {
                this.adapter.log.info('All states published');
            }
            return;
        }

        if (!this.client) {
            return;
        }

        const id = toPublish[0];
        if (!this.id2topic[id]) {
            void this.adapter.getForeignObject(id, (_err, obj) => {
                if (!this.client) {
                    return;
                }

                let _topic;
                if (!obj) {
                    // skip this state and go on with the others; before, the first state without an
                    // object stopped "Publish all states on start" for all following states
                    this.adapter.log.warn(`Cannot resolve topic name for ID: "${id}" (object not found)`);
                    toPublish.shift();
                    setImmediate(() => this.publishAllStates(toPublish, run));
                    return;
                } else if (!obj.native || !obj.native.topic) {
                    _topic = convertID2topic(
                        obj._id,
                        null,
                        this.config.prefix,
                        this.adapter.namespace,
                        this.config.removePrefix,
                    );
                } else {
                    _topic = obj.native.topic;
                }

                this.id2topic[obj._id] = _topic;
                this.topic2id[_topic] = this.topic2id[_topic] || { obj, id: obj._id };

                setImmediate(() => this.publishAllStates(toPublish, run));
            });
            return;
        }
        toPublish.shift();

        // Binary state: publish the raw bytes read back from the file storage
        if (this.topic2id[this.id2topic[id]]?.obj?.native?.binary) {
            void this.publishBinaryFromFile(this.id2topic[id]).finally(() =>
                setImmediate(() => this.publishAllStates(toPublish, run)),
            );
            return;
        }

        if (this.config.extraSet && this.states[id] && !this.states[id].ack) {
            this.client.publish(
                `${this.id2topic[id]}/set`,
                this.toPayload(this.states[id]),
                { qos: this.config.defaultQoS, retain: this.config.retain },
                err => {
                    if (err) {
                        this.adapter.log.error(`client.publish /set: ${err}`);
                    }
                    setImmediate(() => this.publishAllStates(toPublish, run));
                },
            );
        } else {
            if (this.states[id]) {
                this.client.publish(
                    this.id2topic[id],
                    this.toPayload(this.states[id]),
                    { qos: this.config.defaultQoS, retain: this.config.retain },
                    err => {
                        err && this.adapter.log.error(`client.publish AllStates: ${err}`);
                        setImmediate(() => this.publishAllStates(toPublish, run));
                    },
                );
            } else {
                setImmediate(() => this.publishAllStates(toPublish, run));
            }
        }
    }

    /**
     * Marks a topic whose messages are dropped because it gets no object.
     *
     * @param topic The topic
     */
    private ignoreTopic(topic: MqttTopic): void {
        this.topic2id[topic].ignored = true;
        delete this.topic2id[topic].queued;
    }

    /**
     * QoS for subscriptions: the configured default QoS (0, 1 or 2), 0 if it is not set or invalid.
     */
    private subscribeQos(): 0 | 1 | 2 {
        const qos = parseInt(this.config.defaultQoS as unknown as string, 10);
        return qos === 1 || qos === 2 ? qos : 0;
    }

    private init(): void {
        const clientId = this.config.clientId;
        const _url = `${this.config.ssl ? 'mqtts' : 'mqtt'}://${this.config.url}${this.config.port ? `:${this.config.port}` : ''}`;
        const __url = `${this.config.ssl ? 'mqtts' : 'mqtt'}://${this.config.url}${this.config.port ? `:${this.config.port}` : ''} with clientId=${encodeURIComponent(clientId)}${this.config.user ? ` and credentials ${encodeURIComponent(this.config.user)}:*******************` : ''}`;
        this.adapter.log.info(`Try to connect to ${__url}`);

        // This variable will hold the root certificate path provided in the this.adapter UI.
        let rootCertPath = null;

        // Load certificate only if SSL and self-signed certificate are enabled
        if (this.config.ssl && this.config.selfSigned) {
            if (this.config.rootCertificatePath) {
                rootCertPath = this.config.rootCertificatePath;
                this.adapter.log.debug(
                    `SSL and self-signed certificates are enabled. Using root certificate at: ${rootCertPath}`,
                );
            } else {
                this.adapter.log.warn(
                    `SSL and self-signed certificates are enabled, but the root certificate path was not set in the UI.`,
                );
            }
        } else {
            this.adapter.log.debug(
                `SSL and/or self-signed certificates not enabled. Root certificate will not be used.`,
            );
        }

        try {
            const opts: IClientOptions = {
                clientId: clientId,
                keepalive: parseInt(this.config.keepalive as unknown as string, 10) || 60 /* in seconds */,
                // MQTT 3.1 uses the older "MQIsdp" protocol name
                protocolId: this.protocolVersion === 3 ? 'MQIsdp' : 'MQTT',
                protocolVersion: this.protocolVersion,
                reconnectPeriod: (this.config.reconnectPeriod || 10) * 1000 /* in milliseconds */,
                // retry after a refused CONNACK too, e.g. while the broker is still starting (#703)
                reconnectOnConnackError: true,
                connectTimeout: (this.config.connectTimeout || 30) * 1000 /* in milliseconds */,
                clean: !this.config.persistent,
                // MQTT 5 ends a session when the connection closes unless the client asks for a session
                // expiry interval; without it "persistent session" had no effect with MQTT 5. The
                // largest value means "never expires", like a persistent session of MQTT 3.1.1.
                ...(this.config.persistent && this.protocolVersion === 5
                    ? { properties: { sessionExpiryInterval: 0xffffffff } }
                    : {}),
                rejectUnauthorized:
                    this.config.rejectUnauthorized /* added option to disable certification validation */,
            };

            // If SSL and self-signed are used, try to load the certificate!
            if (rootCertPath) {
                try {
                    opts.ca = readFileSync(rootCertPath);
                } catch (err) {
                    this.adapter.log.error(
                        `Could not read root certificate from: ${rootCertPath}. Error: ${(err as Error).message}`,
                    );
                }
            }

            // The certificate of this client, for a broker that asks for one (#202)
            const clientCertificate = this.config.ssl ? clientCertificateOptions(this.config.certificates) : undefined;
            if (clientCertificate) {
                opts.cert = clientCertificate.cert;
                opts.key = clientCertificate.key;
                this.adapter.log.debug(`Using the client certificate "${this.config.certPublic}"`);
            }

            if (this.config.user) {
                opts.username = this.config.user;
                opts.password = this.config.pass;
            }

            this.adapter.log.debug(`The connection is now being established to URL: ${__url}`);

            this.client = connect(_url, opts);
        } catch (err) {
            this.adapter.log.error(`Can not connect to mqtt server: ${err as Error}`);
            this.adapter.terminate(11);
            return;
        }

        // An empty field subscribes to all topics, as it always did; to only publish, nothing is
        // subscribed when "Do not subscribe" is set (#319)
        this.patterns = this.config.noSubscriptions
            ? []
            : (this.config.patterns || '#')
                  .split(',')
                  .map(pattern => pattern.trim())
                  .filter(pattern => pattern);
        if (this.config.noSubscriptions) {
            this.adapter.log.info('No topics are subscribed ("Do not subscribe"), only ioBroker states are published');
        }

        // delete all server connection information
        void this.adapter.getStatesAsync('info.clients.*').then(async states => {
            for (const id in states) {
                await this.adapter.delForeignObjectAsync(id);
            }
        });

        // create a connected object and state
        this.adapter.getObject('info.connection', (_err, obj) => {
            if (!obj || !obj.common || obj.common.type !== 'boolean') {
                obj = {
                    _id: 'info.connection',
                    type: 'state',
                    common: {
                        role: 'indicator.connected',
                        name: {
                            en: 'If connected to MQTT broker',
                            de: 'Ob mit MQTT Broker verbunden',
                            ru: 'Подключен ли к MQTT брокеру',
                            pt: 'Se conectado ao corretor MQTT',
                            nl: 'Indien verbonden met MQTT broker',
                            fr: 'Si connecté au courtier MQTT',
                            it: 'Se connesso al broker MQTT',
                            es: 'Si está conectado al broker MQTT',
                            pl: 'Jeśli połączony z brokerem MQTT',
                            uk: 'Якщо підключений до MQTT брокера',
                            'zh-cn': '是否连接到MQTT代理',
                        },
                        type: 'boolean',
                        read: true,
                        write: false,
                        def: false,
                    },
                    native: {},
                };

                this.adapter.extendObject('info.connection', obj, () =>
                    this.adapter.setState('info.connection', this.connected, true),
                );
            }
        });

        // create last Session object and state to store previous
        // topics in case of persisted sessions
        if (this.config.persistent) {
            this.adapter.getObject('info.lastSession', (_err, obj) => {
                if (!obj || !obj.common || obj.common.type !== 'string') {
                    obj = {
                        _id: 'info.lastSession',
                        type: 'state',
                        common: {
                            role: 'json',
                            name: {
                                en: "Last session's topics",
                                de: 'Topics der letzten Session',
                                ru: 'Топики предыдущей сессии',
                                pt: 'Tópicos da última sessão',
                                nl: 'Onderwerpen van de laatste sessie',
                                fr: 'Sujets de la dernière session',
                                it: "Argomenti dell'ultima sessione",
                                es: 'Temas de la última sesión',
                                pl: 'Tematy poprzedniej sesji',
                                uk: 'Топіки попередньої сесії',
                                'zh-cn': '上一个会话的主题',
                            },
                            type: 'string',
                            read: true,
                            write: false,
                            def: '',
                        },
                        native: {},
                    };

                    this.adapter.extendObject('info.lastSession', obj, () =>
                        this.adapter.setState('info.lastSession', '', true),
                    );
                }
            });
        }

        // topic from MQTT broker received
        const onMessage = async (topic: MqttTopic, message: Buffer): Promise<void> => {
            if (!topic) {
                return;
            }
            const receivedTopic = topic;

            let isAck = true;

            if (this.config.extraSet) {
                if (topic.match(/\/set$/)) {
                    isAck = false;
                    topic = topic.substring(0, topic.length - 4);
                }
            }

            // try to convert a topic to ID
            let id =
                this.topic2id[topic]?.id ||
                convertTopic2id(topic, false, this.config.prefix, this.adapter.namespace, this.config.dotToUnderscore);

            if (id.length > this.config.maxTopicLength) {
                // once per topic, a device repeats its topics with every value
                const text = `[${this.client ? this.config.clientId : 'disconnected'}] Topic name is too long (${id.length} > ${this.config.maxTopicLength} characters, see "Maximum topic name length" in the instance settings) and is ignored: ${id.substring(0, 100)}...`;
                if (!this.tooLongTopics[topic]) {
                    this.tooLongTopics[topic] = true;
                    this.adapter.log.warn(text);
                } else {
                    this.adapter.log.debug(text);
                }
                return;
            }
            if (id.match(invalidChars)) {
                this.adapter.log.warn(
                    `[${this.client ? this.config.clientId : 'disconnected'}] Topic name contains invalid characters: ${id} ... ignoring`,
                );
                return;
            }

            if (isIgnoredTopic(id, this.ignoredTopicsRegexes)) {
                return;
            }

            // Binary payload: store the raw bytes as a file instead of a (lossy) string state
            if (isBinaryTopic(id, this.binaryTopicsRegexes)) {
                await this.storeBinaryMessage(topic, id, message, isAck);
                return;
            }

            // Topic of a state we publish ourselves whose ID cannot be restored from it
            // ("+"/"#"/whitespace became "_") — resolve it back to the original state.
            id = this.resolveTopicId(topic, id);

            // if no cache for this topic found
            if (!this.topic2id[topic]) {
                // null indicates that it is processing now
                this.topic2id[topic] = { id: '', isAck, obj: null, processing: true };

                try {
                    // Create an object if not exists
                    let obj: ioBroker.Object | undefined | null = null;
                    try {
                        obj = await this.adapter.getObjectAsync(id);
                    } catch {
                        // ignore
                    }

                    if (
                        obj &&
                        obj._id?.startsWith(`${this.adapter.namespace}.`) &&
                        obj.type === 'folder' &&
                        obj.native?.autocreated === 'by automatic ensure logic'
                    ) {
                        // ignore a default created object because we now have a more defined one
                        obj = null;
                    }
                    let typeWasUndefined = false;

                    if (!obj) {
                        try {
                            obj = await this.adapter.getForeignObjectAsync(id);
                        } catch {
                            // ignore
                        }

                        if (
                            obj &&
                            obj._id?.startsWith(`${this.adapter.namespace}.`) &&
                            obj.type === 'folder' &&
                            obj.native?.autocreated === 'by automatic ensure logic'
                        ) {
                            // ignore a default created object because we now have a more defined one
                            obj = null;
                        }

                        if (!obj) {
                            id = `${this.adapter.namespace}.${id}`;

                            if (this.config.ignoreNewObjects) {
                                this.adapter.log.info(`Object ${id} ignored and not created`);
                                this.ignoreTopic(topic);
                                return;
                            }

                            // create state
                            obj = {
                                _id: id,
                                common: {
                                    name: topic,
                                    write: true,
                                    read: true,
                                    role: 'state',
                                    desc: 'mqtt client variable',
                                    type: 'mixed',
                                },
                                native: {
                                    topic: topic,
                                },
                                type: 'state',
                            };
                            typeWasUndefined = true;
                        }
                    }
                    const stateObj: ioBroker.StateObject = obj as ioBroker.StateObject;

                    if (stateObj._id === `${this.adapter.namespace}.info.connection`) {
                        this.adapter.log.debug(
                            `Ignore State update for ${stateObj._id} because this.adapter internal state.`,
                        );
                        this.ignoreTopic(topic);
                        return;
                    }

                    // expand an old version of objects
                    if (stateObj.common?.type && this.namespaceRegEx.test(stateObj._id) && !stateObj.native?.topic) {
                        stateObj.native ||= {};
                        stateObj.native.topic = topic;
                        await this.adapter.setForeignObject(stateObj._id, stateObj);
                    }

                    stateObj.common ||= {} as ioBroker.StateCommon;

                    // @ts-expect-error file is deprecated but could happen
                    if (stateObj.common.type === 'file') {
                        this.adapter.log.warn('"file" type is deprecated. Please use "mixed" or "string" instead.');
                        this.ignoreTopic(topic);
                        return;
                    }
                    const parsedMessage = convertMessage(
                        topic,
                        message,
                        this.adapter,
                        this.config.parseCharCodes,
                        this.config.payloadParsing,
                        undefined,
                        this.config.jsonValueAttribute,
                    );

                    this.topic2id[topic].message = parsedMessage;

                    // Derive the datapoint type. For an ioBroker state object use the type of
                    // its `val` (a `val` of null is indeterminate → 'mixed'); a JSON string that
                    // is not a valid ioBroker state object → 'mixed'.
                    let messageType = typeof parsedMessage.message;
                    let stateType: ioBroker.CommonType = Array.isArray(parsedMessage.message)
                        ? 'array'
                        : messageType === 'string' ||
                            messageType === 'number' ||
                            messageType === 'boolean' ||
                            messageType === 'object'
                          ? messageType
                          : 'mixed';
                    if (parsedMessage.isStateObject) {
                        if (parsedMessage.message.val === null) {
                            // val is null: type cannot be determined, use 'mixed'
                            stateType = 'mixed';
                        } else {
                            messageType = typeof parsedMessage.message.val;
                            stateType = Array.isArray(parsedMessage.message.val)
                                ? 'array'
                                : messageType === 'string' ||
                                    messageType === 'number' ||
                                    messageType === 'boolean' ||
                                    messageType === 'object'
                                  ? messageType
                                  : 'mixed';
                        }
                    } else if (typeof parsedMessage.message === 'string' && parsedMessage.message[0] === '{') {
                        // JSON payload that is not a valid ioBroker state object (non-state properties)
                        stateType = 'mixed';
                    }

                    if (typeWasUndefined) {
                        stateObj.common.type = stateType;
                        this.adapter.log.debug(`Create object for topic: ${topic}[ID: ${stateObj._id}]`);
                        await this.adapter.setForeignObject(stateObj._id, stateObj);
                    } else {
                        // expand an old version of objects
                        if (
                            this.namespaceRegEx.test(stateObj._id) &&
                            (!stateObj.native?.topic ||
                                (stateObj.common &&
                                    stateObj.common.type !== 'mixed' &&
                                    stateObj.common.type !== messageType))
                        ) {
                            if (
                                stateObj.common &&
                                stateObj.common.type !== 'mixed' &&
                                stateObj.common.type !== stateType
                            ) {
                                // mqtt topics could change types, but log it to communicate to the user if a type is frequently fluctuating
                                this.adapter.log.info(
                                    `Client: Changed type of "${stateObj._id}" from "${stateObj.common.type}"(${message.toString()}) to "${stateType}"(${JSON.stringify(parsedMessage.message)})`,
                                );
                                stateObj.common.type = stateType;
                            }
                            stateObj.native ||= {};
                            stateObj.native.topic = topic;
                            try {
                                await this.adapter.setForeignObject(stateObj._id, stateObj);
                            } catch (err) {
                                this.adapter.log.error(`Could not update object "${id}": ${(err as Error).message}`);
                            }
                        }
                    }

                    // this is a topic from this adapter
                    // Overwrite null with the real ID
                    this.topic2id[topic].id = stateObj._id;
                    this.topic2id[topic].obj = stateObj;
                    this.id2topic[stateObj._id] = topic;

                    if (this.config.debug) {
                        this.adapter.log.debug(
                            `Client received "${topic}" (${typeof this.topic2id[topic].message?.message}): ${JSON.stringify(this.topic2id[topic].message)}`,
                        );
                    }

                    // Remember the received value so it is not published straight back (loop protection, #414).
                    // This must happen before the state is written, the state change may arrive before the write resolved.
                    const received = this.rememberReceived(
                        stateObj._id,
                        parsedMessage.isStateObject
                            ? parsedMessage.message.val
                            : typeof parsedMessage.message === 'object'
                              ? JSON.stringify(parsedMessage.message)
                              : parsedMessage.message,
                    );

                    try {
                        if (typeof parsedMessage.message === 'object') {
                            // If there are forbidden properties, we save the message as JSON
                            if (!parsedMessage.isStateObject) {
                                await this.adapter.setForeignStateAsync(stateObj._id, {
                                    val: JSON.stringify(parsedMessage.message),
                                    ack: this.topic2id[topic].isAck,
                                });
                            } else {
                                await this.adapter.setForeignStateAsync(
                                    stateObj._id,
                                    JSON.stringify(parsedMessage.message),
                                );
                            }
                        } else {
                            await this.adapter.setForeignStateAsync(stateObj._id, {
                                val: parsedMessage.message,
                                ack: this.topic2id[topic].isAck,
                            });
                        }
                    } catch (err) {
                        this.forgetReceived(stateObj._id, received);
                        this.adapter.log.warn(
                            `Error while setting state "${this.topic2id[topic].id}" for Client: ${err as Error}`,
                        );
                    }

                    // we do not need these values anymore
                    if (!this.config.onchange) {
                        delete this.topic2id[topic].message;
                        delete this.topic2id[topic].isAck;
                    }

                    delete this.topic2id[topic].processing;
                    const queued = this.topic2id[topic].queued;
                    delete this.topic2id[topic].queued;

                    // do not wait for the end of this function
                    ensureObjectStructure(this.adapter, stateObj._id, this.verifiedObjects).catch(e =>
                        this.adapter.log.error(`Cannot ensure object structure: ${e}`),
                    );

                    // The messages that arrived meanwhile, in their order. Not awaited one by one: each call
                    // runs up to its state write before the next starts, so a message arriving now cannot
                    // overtake them.
                    for (const entry of queued || []) {
                        onMessage(entry.topic, entry.message).catch(err =>
                            this.adapter.log.error(`Cannot process the message of "${entry.topic}": ${err as Error}`),
                        );
                    }
                } catch (err) {
                    // e.g. the object could not be written: forget the topic, so the next message tries
                    // again, and drop the messages that waited for it instead of keeping them for ever
                    this.adapter.log.error(`Cannot create the object for topic "${topic}": ${err as Error}`);
                    delete this.topic2id[topic];
                }
            } else if (this.topic2id[topic].processing) {
                // The object of this topic is still being created. The message is handled afterwards,
                // so the messages of a topic are written in the order they came (MQTT-4.6.0-6). Before,
                // only the last one was kept and none of them was written.
                if (!this.topic2id[topic].ignored) {
                    if (this.config.debug) {
                        this.adapter.log.debug(`Client received (but in process) "${topic}"`);
                    }
                    const queued = (this.topic2id[topic].queued ||= []);
                    if (queued.length >= MAX_QUEUED_PER_TOPIC) {
                        // safety net, only reached if creating the object hangs: keep the newest ones
                        queued.shift();
                        if (!this.queueFullLogged[topic]) {
                            this.queueFullLogged[topic] = true;
                            this.adapter.log.warn(
                                `Topic "${topic}": more than ${MAX_QUEUED_PER_TOPIC} messages wait for its object, the oldest are dropped`,
                            );
                        }
                    }
                    queued.push({ topic: receivedTopic, message });
                }
            } else {
                if (!this.config.onchange) {
                    if (this.topic2id[topic].message) {
                        delete this.topic2id[topic].message;
                    }
                    if (this.topic2id[topic].isAck !== undefined) {
                        delete this.topic2id[topic].isAck;
                    }
                }

                let value: undefined | string | number | boolean | Record<string, any>;
                const parsedMessage = convertMessage(
                    topic,
                    message,
                    this.adapter,
                    this.config.parseCharCodes,
                    this.config.payloadParsing,
                    undefined,
                    this.config.jsonValueAttribute,
                );
                if (typeof parsedMessage.message === 'object') {
                    if (
                        !this.config.onchange ||
                        JSON.stringify(this.topic2id[topic].message?.message) !== JSON.stringify(parsedMessage.message)
                    ) {
                        if (this.config.debug) {
                            this.adapter.log.debug(
                                `Client received "${topic}" (${typeof parsedMessage.message}): ${JSON.stringify(parsedMessage.message)}`,
                            );
                        }
                        value = parsedMessage.message;
                    } else if (this.config.debug) {
                        this.adapter.log.debug(
                            `Client received (but ignored) "${topic}" (${typeof parsedMessage.message}): ${JSON.stringify(parsedMessage.message)}`,
                        );
                    }
                } else {
                    const storedMessage = parsedMessage as {
                        message: string | number | boolean;
                        isStateObject: false;
                    };
                    if (
                        !this.config.onchange ||
                        this.topic2id[topic].message?.message !== parsedMessage.message ||
                        this.topic2id[topic].isAck !== isAck
                    ) {
                        if (this.config.onchange) {
                            this.topic2id[topic].message = parsedMessage;
                            this.topic2id[topic].isAck = isAck;
                        }
                        if (this.config.debug) {
                            this.adapter.log.debug(
                                `Client received "${topic}" (${typeof parsedMessage.message}): ${parsedMessage.message}`,
                            );
                        }
                        value = { val: parsedMessage.message, ack: isAck };
                    } else if (this.config.debug) {
                        this.adapter.log.debug(
                            `Client received (but ignored) "${topic}" (${typeof this.topic2id[topic].message?.message}): ${
                                storedMessage.message
                            }`,
                        );
                    }
                }
                const stateObj = this.topic2id[topic].obj!;
                // Derive the type from the value's `val` when it is an ioBroker state object,
                // otherwise from the value itself. Comparing against the wrapped object type
                // ('object') would otherwise demote every typed datapoint to 'mixed' on each
                // subsequent state-object publication.
                const valueForType =
                    value != null && typeof value === 'object' && value.val !== undefined ? value.val : value;
                const messageType = typeof valueForType;
                const stateType: ioBroker.CommonType =
                    valueForType === null
                        ? 'mixed'
                        : Array.isArray(valueForType)
                          ? 'array'
                          : messageType === 'string' ||
                              messageType === 'number' ||
                              messageType === 'boolean' ||
                              messageType === 'object'
                            ? messageType
                            : 'mixed';

                if (
                    value !== undefined &&
                    typeof value === 'object' &&
                    value.val !== undefined &&
                    value.val !== null &&
                    this.namespaceRegEx.test(this.topic2id[topic].id) &&
                    stateObj.common &&
                    stateObj.common.type !== 'mixed' &&
                    stateObj.common.type !== stateType
                ) {
                    this.adapter.log.info(
                        `Client: Changed type of "${this.topic2id[topic].id}" from "${stateObj.common.type}" to "mixed"`,
                    );
                    // Not awaited: the state must be written now, or the next message of the topic, which
                    // still sees the old type, writes its state first and is overwritten by this older one
                    // (e.g. the messages queued while the object was created). The object is changed first,
                    // so the type check of the state write sees "mixed".
                    const objId = this.topic2id[topic].id;
                    stateObj.common.type = 'mixed';
                    this.adapter
                        .extendForeignObjectAsync(objId, { common: { type: 'mixed' } })
                        .catch(err =>
                            this.adapter.log.warn(`Error while updating object "${objId}" for Client: ${err as Error}`),
                        );
                }

                if (this.topic2id[topic].id === `${this.adapter.namespace}.info.connection`) {
                    this.adapter.log.debug(
                        `Ignore State update for ${this.topic2id[topic].id} because this.adapter internal state.`,
                    );
                } else if (value !== undefined && typeof value === 'object' && value.val !== undefined) {
                    const stateId = this.topic2id[topic].id;
                    // Remember the received value so it is not published straight back (loop protection, #414).
                    // This must happen before the state is written, the state change may arrive before the write resolved.
                    const received = this.rememberReceived(stateId, value.val);
                    try {
                        await this.adapter.setForeignStateAsync(stateId, value as ioBroker.SettableState);
                    } catch (err) {
                        this.forgetReceived(stateId, received);
                        this.adapter.log.warn(
                            `Error while setting state "${this.topic2id[topic].id}" for Client: ${err as Error}`,
                        );
                    }
                }
            }
        };
        this.client.on('message', (topic: MqttTopic, message: Buffer): void => {
            onMessage(topic, message).catch(err =>
                this.adapter.log.error(`Cannot process the message of "${topic}": ${err as Error}`),
            );
        });

        this.client.on('connect', () => {
            if (!this.client) {
                return;
            }
            this.adapter.log.info(`Connected to ${this.config.url}`);
            this.lastLoggedError = '';
            this.brokerProblem = null;
            // back to the configured period, it may be raised after a refused login
            this.client.options.reconnectPeriod = (this.config.reconnectPeriod || 10) * 1000;
            this.connected = true;
            void this.adapter.setState('info.connection', this.connected, true);

            // unsubscribe old topics in persisted session
            if (this.config.persistent) {
                this.adapter.getState('info.lastSession', (_err, state) => {
                    const patternsPrevious: string[] = state?.val ? JSON.parse(state.val as string) || [] : [];

                    const patternsDiff = patternsPrevious.filter(x => !this.patterns.includes(x));

                    for (let i = 0; i < patternsDiff.length; i++) {
                        patternsDiff[i] = patternsDiff[i].trim();
                        this.adapter.log.debug(`Unsubscribed Topic: "${patternsDiff[i]}"`);
                        this.client?.unsubscribe(patternsDiff[i]);
                    }

                    void this.adapter.setState('info.lastSession', JSON.stringify(this.patterns), true);
                });
            }

            // subscribe current topics
            // Subscribe with the configured default QoS: the subscription QoS is the highest QoS the
            // broker uses towards us, so with QoS 0 a value sent with QoS 1/2 could be lost (MQTT-3.8.4-6)
            const qos = this.subscribeQos();
            for (let i = 0; i < this.patterns.length; i++) {
                this.adapter.log.info(`Subscribe on "${this.patterns[i]}"`);
                this.client.subscribe(this.patterns[i], { qos }, (err, granted) => {
                    if (err) {
                        this.adapter.log.warn(`Subscribe on "${this.patterns[i]}" failed: ${err.message}`);
                    } else if (granted?.some(g => g.qos === 128)) {
                        // 0x80: the broker refused the subscription (e.g. not allowed for this user)
                        this.adapter.log.warn(`Broker refused the subscription on "${this.patterns[i]}"`);
                    }
                });
            }

            if (this.config.publishAllOnStart) {
                this.publishAll(0);
            }
        });

        // Emitted when a reconnect attempt starts, not when it succeeded: "connect" reports that
        this.client.on('reconnect', () => {
            if (!this.client) {
                return;
            }
            this.adapter.log.debug(`Reconnecting to ${this.config.url}`);
        });

        this.client.on('error', err => {
            // A broker that does not know the requested protocol level answers with CONNACK
            // "unacceptable protocol version" (MQTT 3.1.1) resp. "unsupported protocol version"
            // (MQTT 5). Retry with MQTT 3.1.1 instead of reconnecting forever.
            if (this.protocolVersion !== 4 && !this.protocolVersionRejected && isUnsupportedVersionError(err)) {
                this.protocolVersionRejected = true;
                this.adapter.log.warn(
                    `The broker does not support MQTT ${this.protocolVersion === 5 ? '5.0' : '3.1'}. Falling back to MQTT 3.1.1.`,
                );
                this.protocolVersion = 4;
                this.reconnect();
                return;
            }

            // A refused login is retried as well, but not faster than once a minute,
            // so the broker is not flooded with wrong credentials (#703)
            if (this.client && isAuthError(err)) {
                this.client.options.reconnectPeriod = Math.max(
                    (this.config.reconnectPeriod || 10) * 1000,
                    this.authErrorReconnectPeriod,
                );
            }
            // other errors (e.g. the broker is not reachable) say nothing about the login: the last result stays
            const code = String((err as Error & { code?: string | number }).code);
            if (isAuthError(err)) {
                this.brokerProblem = 'login';
            } else if (CERTIFICATE_ERRORS.includes(code)) {
                this.brokerProblem = 'certificate';
            } else if (CLIENT_CERTIFICATE_ERRORS.includes(code)) {
                this.brokerProblem = 'clientCertificate';
            }

            this.logConnectionError(err);

            if (this.connected) {
                this.adapter.log.info(`Disconnected from ${this.config.url}`);
                this.connected = false;
                void this.adapter.setState('info.connection', this.connected, true);
            }
        });

        this.client.on('close', (): void => {
            if (this.connected) {
                this.adapter.log.info(`Disconnected from ${this.config.url}`);
                this.connected = false;
                void this.adapter.setState('info.connection', this.connected, true);
            }
        });
    }
}

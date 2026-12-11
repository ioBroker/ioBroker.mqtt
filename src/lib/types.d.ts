export type MqttPattern = string;
export type MqttTopic = string;
export type MqttClientID = string;

/**
 * How incoming MQTT payloads are interpreted:
 * - `full`           – (default) numbers/booleans are converted and a JSON payload that consists only of
 *                      ioBroker state properties is taken over as an ioBroker state object
 * - `noStateObjects` – numbers/booleans are still converted, but a JSON payload is always stored as string
 * - `none`           – the payload is always stored as received (string)
 */
export type PayloadParsing = 'full' | 'noStateObjects' | 'none';

export interface MqttAdapterConfig {
    type: 'client' | 'server';
    clientId: string;
    bind: string;
    port: number | string;
    ssl: boolean;
    selfSigned?: boolean;
    rootCertificatePath?: string;
    rejectUnauthorized: boolean;
    user: string;
    pass: string;
    /** ID of credentials in the central storage (`system.credentials.*`). If set, they replace `user` and `pass` */
    credentialId?: string;
    url: string;
    patterns: string;
    /** Client mode: subscribe to no topic at all, only publish (#319) */
    noSubscriptions?: boolean;
    onchange: boolean;
    publishAllOnStart: boolean;
    /** Publish all states again every this many seconds, 0 = off (#371) */
    republishInterval: number;
    debug: boolean;
    publish: string;
    /** Set on the first start: the default "publish" mask was checked for this instance (#702) */
    publishDefaultChecked?: boolean;
    certPublic: string;
    certPrivate: string;
    certChained: string;
    prefix: string;
    forceCleanSession: 'no' | 'clean' | 'keep';
    sendAckToo: boolean;
    sendStateObject: boolean;
    webSocket: boolean;
    maxTopicLength: number;
    /**
     * What a client gets on SUBSCRIBE (server mode, #314): `all` known values, only `retained` ones
     * (MQTT standard) or `none`. Up to 9.3.0 a checkbox: `true` = `all`, `false` = `none`.
     */
    publishOnSubscribe: 'all' | 'retained' | 'none' | boolean;
    extraSet: boolean;
    sendOnStartInterval: number;
    sendInterval: number;
    /** MQTT protocol level used in client mode: 3 = MQTT 3.1, 4 = MQTT 3.1.1, 5 = MQTT 5.0 */
    protocolVersion: 3 | 4 | 5;
    keepalive: number;
    reconnectPeriod: number;
    connectTimeout: number;
    persistent: boolean;
    defaultQoS: 0 | 1 | 2;
    retain: boolean;
    retransmitInterval: number;
    retransmitCount: number;
    storeClientsTime: number;
    removePrefix: string;
    ignoreNewObjects: boolean;
    noRetain: boolean;
    doNotCheckPublicIP: boolean;
    ignoredTopics: string;
    /** Topics whose stored value is not replayed on subscribe or on connect (server mode, #709) */
    noReplayTopics: string;
    binaryTopics: string;
    doNotCreateClientObjects: boolean;
    /** Days without connection after which a client object is removed, 0 = never (#518) */
    removeClientsAfterDays: number;
    parseCharCodes: boolean;
    payloadParsing: PayloadParsing;
    /** Take the value of this attribute from a JSON payload, e.g. "value" (#458); empty = off */
    jsonValueAttribute?: string;
    dotToUnderscore: boolean;
    doNotSubscribeOwnStates: boolean;
    noEchoInterval: number;
    /** Topics whose states are created at start (#402) */
    createTopics?: { topic?: string; type?: string }[];
    certificates?: ioBroker.Certificates;
}

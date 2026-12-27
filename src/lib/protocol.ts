import type { MqttTopic } from './types';

/** Why a packet is not allowed */
export interface ProtocolError {
    /** MQTT 5 reason code for the CONNACK or DISCONNECT */
    reasonCode: number;
    /** For the log */
    reason: string;
}

/** A packet of a client as `mqtt-packet` reads it, as far as it can break the protocol */
export interface ReceivedPacket {
    cmd?: string;
    topic?: MqttTopic;
    qos?: number;
    messageId?: number;
    subscriptions?: { topic: MqttTopic }[];
    unsubscriptions?: MqttTopic[];
    clientId?: string;
    username?: string;
    will?: { topic: MqttTopic; qos: number; properties?: Record<string, unknown> };
    properties?: Record<string, unknown>;
}

const MALFORMED = 0x81;
const PROTOCOL_ERROR = 0x82;
const TOPIC_NAME_INVALID = 0x90;

/** What a publisher tells the receivers; it is forwarded unaltered, like the user properties */
const FORWARDED_PROPERTIES = ['payloadFormatIndicator', 'contentType', 'responseTopic', 'correlationData'];
const MESSAGE_PROPERTIES = ['messageExpiryInterval', ...FORWARDED_PROPERTIES];
const ACK_PROPERTIES = ['reasonString'];

/** Which properties a client may send in which packet (MQTT-5.0 2.2.2.2), "userProperties" always */
const ALLOWED_PROPERTIES: Record<string, string[]> = {
    connect: [
        'sessionExpiryInterval',
        'receiveMaximum',
        'maximumPacketSize',
        'topicAliasMaximum',
        'requestResponseInformation',
        'requestProblemInformation',
        'authenticationMethod',
        'authenticationData',
    ],
    will: ['willDelayInterval', ...MESSAGE_PROPERTIES],
    // no subscription identifier, only the server sends it (MQTT-3.3.4-6)
    publish: ['topicAlias', ...MESSAGE_PROPERTIES],
    puback: ACK_PROPERTIES,
    pubrec: ACK_PROPERTIES,
    pubrel: ACK_PROPERTIES,
    pubcomp: ACK_PROPERTIES,
    subscribe: ['subscriptionIdentifier'],
    unsubscribe: [],
    disconnect: ['sessionExpiryInterval', 'reasonString'],
    auth: ['authenticationMethod', 'authenticationData', 'reasonString'],
};

const NEEDS_MESSAGE_ID = ['puback', 'pubrec', 'pubrel', 'pubcomp', 'subscribe', 'unsubscribe'];
const ONLY_FROM_SERVER = ['connack', 'suback', 'unsuback', 'pingresp'];

const malformed = (reason: string): ProtocolError => ({ reasonCode: MALFORMED, reason });
const protocolError = (reason: string): ProtocolError => ({ reasonCode: PROTOCOL_ERROR, reason });

/**
 * Whether a topic name contains what only a topic filter may contain (MQTT-3.3.2-2).
 *
 * @param topic The topic name
 */
export function hasWildcard(topic: MqttTopic): boolean {
    return topic.includes('#') || topic.includes('+');
}

/**
 * Picks the properties of a PUBLISH or will that belong to the message and have to reach every
 * MQTT 5 subscriber (MQTT-3.3.2-4, -15, -16, -17 and -20). The others only concern the connection.
 *
 * @param properties The received properties
 * @returns The properties to forward, or undefined if there are none
 */
export function forwardedProperties(
    properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
    const names = properties
        ? [...FORWARDED_PROPERTIES, 'userProperties'].filter(name => properties[name] != null)
        : [];
    return names.length ? Object.fromEntries(names.map(name => [name, properties![name]])) : undefined;
}

/**
 * Checks the properties of a packet or a will.
 *
 * @param properties The properties, undefined if there are none
 * @param type The packet type, or "will"
 */
function findPropertyError(properties: Record<string, unknown> | undefined, type: string): ProtocolError | null {
    if (!properties) {
        return null;
    }
    for (const [name, value] of Object.entries(properties)) {
        if (name === 'userProperties') {
            // a name that was sent more than once has an array of values
            const texts = Object.entries(value as Record<string, string | string[]>).flat(2);
            if (texts.some(text => text === null || text.includes('\u0000'))) {
                return malformed('an invalid user property');
            }
            continue;
        }
        // `mqtt-packet` returns null for a value that is longer than the packet
        if (value === null) {
            return malformed(`the property "${name}" with a wrong length`);
        }
        if (!ALLOWED_PROPERTIES[type]?.includes(name)) {
            return malformed(`the property "${name}", which is not allowed there`);
        }
        // `mqtt-packet` makes an array of a property that was sent more than once
        if (Array.isArray(value)) {
            return protocolError(`the property "${name}" twice`);
        }
        // MQTT-1.5.4-2
        if (typeof value === 'string' && value.includes('\u0000')) {
            return malformed(`a null character in the property "${name}"`);
        }
    }
    const responseTopic = properties.responseTopic;
    if (typeof responseTopic === 'string' && hasWildcard(responseTopic)) {
        return protocolError(`the invalid response topic "${responseTopic}"`);
    }
    return null;
}

/**
 * Looks for what makes a CONNECT invalid although `mqtt-packet` could read it. A MQTT 3.1.1 client is
 * only refused if the broker cannot work with the packet, because such devices are in use.
 *
 * @param packet The CONNECT packet
 * @param protocolVersion 3 = MQTT 3.1, 4 = MQTT 3.1.1, 5 = MQTT 5
 * @returns The error, or null if the packet is fine
 */
export function findConnectError(packet: ReceivedPacket, protocolVersion: number): ProtocolError | null {
    const { will, properties } = packet;

    if (will && will.qos > 2) {
        return malformed('will QoS 3');
    }
    if (protocolVersion !== 5) {
        return null;
    }
    if (packet.clientId?.includes('\u0000') || packet.username?.includes('\u0000')) {
        return malformed('a null character in the client ID or user name');
    }
    if (will && (!will.topic || hasWildcard(will.topic) || will.topic.includes('\u0000'))) {
        return { reasonCode: TOPIC_NAME_INVALID, reason: `the invalid will topic "${will.topic}"` };
    }
    if (properties?.receiveMaximum === 0 || properties?.maximumPacketSize === 0) {
        return protocolError('receive maximum or maximum packet size 0');
    }
    if (properties?.authenticationData && !properties.authenticationMethod) {
        return protocolError('authentication data, but without method');
    }
    return findPropertyError(properties, 'connect') ?? findPropertyError(will?.properties, 'will');
}

/**
 * Looks for what makes a packet after the CONNECT invalid although `mqtt-packet` could read it. Only for
 * MQTT 5, where the client is told the reason. MQTT 3.1.1 can only close the connection without a word,
 * and a device that works today would connect again and again.
 *
 * @param packet The packet
 * @returns The error, or null if the packet is fine
 */
export function findPacketError(packet: ReceivedPacket): ProtocolError | null {
    const type = packet.cmd ?? '';

    if (ONLY_FROM_SERVER.includes(type)) {
        return protocolError(`${type}, which only a server sends`);
    }
    // -1 if there is none (MQTT-2.2.1-3)
    if ((NEEDS_MESSAGE_ID.includes(type) || (type === 'publish' && packet.qos)) && !(packet.messageId! > 0)) {
        return protocolError(`${type} without packet identifier`);
    }
    if (type === 'publish') {
        const topic = packet.topic ?? '';
        if (hasWildcard(topic)) {
            return protocolError(`the topic name "${topic}" with a wildcard`);
        }
        if (topic.includes('\u0000')) {
            return malformed('a null character in the topic name');
        }
        if (!topic && packet.properties?.topicAlias === undefined) {
            return protocolError('publish without topic');
        }
    } else if (type === 'subscribe' || type === 'unsubscribe') {
        // MQTT-3.8.3-2, MQTT-3.10.3-2
        if (!(packet.subscriptions ?? packet.unsubscriptions)?.length) {
            return protocolError(`${type} without topic filter`);
        }
        if (packet.properties?.subscriptionIdentifier === 0) {
            return protocolError('subscription identifier 0');
        }
    }
    return findPropertyError(packet.properties, type);
}

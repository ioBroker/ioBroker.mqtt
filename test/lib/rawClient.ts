import { createConnection } from 'node:net';
import Adapter from './adapterSim';

// The compiled adapter (build/) ships no type declarations, so load it untyped.
const Connection = require('../../build/lib/MqttConnection').default;
const Server = require('../../build/lib/MQTTServer').default;

export interface RawClientOptions {
    clientId: string;
    protocolVersion?: 4 | 5;
    clean?: boolean;
    keepalive?: number;
    /** MQTT 5 properties of the CONNECT */
    properties?: Record<string, any>;
    will?: Record<string, any>;
    /** false: nothing is acknowledged, the test decides what goes back */
    ack?: boolean;
    /** Called right after the CONNECT was written, to send more in the same moment */
    afterConnect?: (connection: any) => void;
}

/** A client on the wire level: it records every packet and sends only what the test asks for */
export interface RawClient {
    /** Sends packets: publish(), subscribe(), puback(), ... */
    connection: any;
    /** Everything the broker sent, in this order */
    received: any[];
    /** The packets of one type */
    of: (cmd: string) => any[];
    /** The received messages as "topic=payload" */
    messages: () => string[];
    /** Subscribes and waits for the SUBACK */
    subscribe: (topic: string, qos?: 0 | 1 | 2, options?: Record<string, any>, properties?: any) => Promise<any>;
    isClosed: () => boolean;
    /** Drops the connection without DISCONNECT */
    close: () => void;
}

export const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Connects a client to a local broker. Resolves when the CONNACK arrived or the broker closed the
 * connection.
 *
 * @param port The port of the broker
 * @param options Who connects and how
 * @returns The client
 */
export function connectRaw(port: number, options: RawClientOptions): Promise<RawClient> {
    return new Promise(resolve => {
        const stream = createConnection(port, '127.0.0.1');
        const connection = new Connection(stream);
        const received: any[] = [];
        let closed = false;
        let messageId = 1000;
        const of = (cmd: string): any[] => received.filter(packet => packet.cmd === cmd);
        const client: RawClient = {
            connection,
            received,
            of,
            messages: () => of('publish').map(packet => `${packet.topic}=${packet.payload.toString()}`),
            subscribe: async (topic, qos = 0, subscription = {}, properties = undefined) => {
                const id = messageId++;
                connection.subscribe({ messageId: id, subscriptions: [{ topic, qos, ...subscription }], properties });
                for (let i = 0; i < 100 && !closed; i++) {
                    const suback = of('suback').find(packet => packet.messageId === id);
                    if (suback) {
                        return suback;
                    }
                    await wait(10);
                }
                return undefined;
            },
            isClosed: () => closed,
            close: () => stream.destroy(),
        };
        for (const cmd of [
            'connack',
            'suback',
            'unsuback',
            'publish',
            'puback',
            'pubrec',
            'pubrel',
            'pubcomp',
            'disconnect',
            'auth',
        ]) {
            connection.on(cmd, (packet: any) => {
                received.push(packet);
                if (cmd === 'connack') {
                    resolve(client);
                } else if (options.ack === false) {
                    return;
                } else if (cmd === 'publish' && packet.qos) {
                    connection[packet.qos === 1 ? 'puback' : 'pubrec']({ messageId: packet.messageId });
                } else if (cmd === 'pubrec') {
                    connection.pubrel({ messageId: packet.messageId });
                } else if (cmd === 'pubrel') {
                    connection.pubcomp({ messageId: packet.messageId });
                }
            });
        }
        connection.on('error', () => {});
        connection.on('close', () => {
            closed = true;
            resolve(client);
        });
        stream.on('connect', () => {
            connection.connect({
                protocolId: 'MQTT',
                protocolVersion: options.protocolVersion ?? 4,
                clientId: options.clientId,
                clean: options.clean ?? true,
                keepalive: options.keepalive ?? 60,
                properties: options.properties,
                will: options.will,
            });
            options.afterConnect?.(connection);
        });
    });
}

/** A broker with raw clients */
export interface Broker {
    adapter: any;
    server: any;
    /** Connects a client; stop() closes it if it is still open */
    connect: (options: RawClientOptions) => Promise<RawClient>;
    stop: () => Promise<void>;
}

/**
 * Starts the broker of the adapter with a simulated js-controller.
 *
 * @param port The port to listen on
 * @param config What differs from the defaults of the instance
 * @returns The running broker
 */
export async function startBroker(port: number, config?: Record<string, any>): Promise<Broker> {
    const adapter = new Adapter({ port, defaultQoS: 0, onchange: true, ...config });
    const server = new Server(adapter, {});
    const clients: RawClient[] = [];
    await wait(200);
    return {
        adapter,
        server,
        connect: async options => {
            const client = await connectRaw(port, options);
            clients.push(client);
            return client;
        },
        stop: () => {
            clients.forEach(client => client.close());
            return new Promise(resolve => server.destroy(() => resolve()));
        },
    };
}

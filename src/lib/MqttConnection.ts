import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import { generate, parser as createParser, writeToStream, type Packet, type Parser } from 'mqtt-packet';
import { findPacketError, type ProtocolError } from './protocol';

/** MQTT protocol levels: 3 = MQTT 3.1, 4 = MQTT 3.1.1, 5 = MQTT 5.0 */
export type MqttProtocolVersion = 3 | 4 | 5;

/**
 * MQTT 3.1.1 CONNACK return codes mapped to their MQTT 5.0 CONNACK reason codes.
 * The adapter keeps using the 3.1.1 codes internally; this table translates them
 * when the peer speaks MQTT 5 (see MQTT-5.0 3.2.2.2).
 */
const CONNACK_RETURN_CODE_TO_REASON_CODE: Record<number, number> = {
    0: 0x00, // accepted / success
    1: 0x84, // unacceptable protocol version → unsupported protocol version
    2: 0x85, // identifier rejected → client identifier not valid
    3: 0x88, // server unavailable
    4: 0x86, // bad user name or password
    5: 0x87, // not authorized
};

/** The packets a broker (or the test broker emulator) can send. */
type OutgoingPacket = Record<string, any>;

/** A CONNACK in the MQTT 3.1.1 shape; `reasonCode` is filled in for MQTT 5 peers. */
export interface ConnackPacket {
    returnCode?: number;
    reasonCode?: number;
    sessionPresent?: boolean;
    properties?: Record<string, any>;
}

/** A SUBACK. `granted` holds the accepted QoS per topic, or 0x80 for a rejected subscription. */
export interface SubackPacket {
    messageId: number;
    granted: number[];
    properties?: Record<string, any>;
}

/** An UNSUBACK. `count` is the number of unsubscribed topics, needed for the MQTT 5 reason codes. */
export interface UnsubackPacket {
    messageId: number;
    granted?: number[];
    count?: number;
}

/** A broker side DISCONNECT, which only MQTT 5 allows. */
export interface DisconnectPacket {
    reasonCode?: number;
    properties?: Record<string, any>;
}

/**
 * A single MQTT connection on top of a TCP/TLS socket or a WebSocket duplex.
 *
 * This replaces the unmaintained `mqtt-connection` package, which pinned an old `mqtt-packet@6`
 * next to the `mqtt-packet@9` that `mqtt` (client mode) uses. It is API-compatible with the parts
 * of `mqtt-connection` the adapter used — incoming packets are emitted as events named after their
 * `cmd`, and every outgoing packet has a method of the same name — with two additions:
 *
 * - `protocolVersion` is taken from the CONNECT packet, so every connection can speak its own
 *   protocol level. A MQTT 5 client and a MQTT 3.1.1 client can be served at the same time.
 * - The MQTT 5 spelling of the acknowledgements is applied here, so the callers can keep passing
 *   the MQTT 3.1.1 shape (`returnCode`, no reason codes). Getting this wrong does not produce a
 *   nice error but a desynchronised byte stream, so it belongs in exactly one place.
 */
export default class MqttConnection extends EventEmitter {
    /** The underlying socket. `remoteAddress` / `remotePort` are read from it for the client objects. */
    public readonly stream: any;

    /** Protocol level of this connection, taken from its CONNECT packet. Defaults to MQTT 3.1.1. */
    public protocolVersion: MqttProtocolVersion = 4;

    /**
     * Largest packet the peer accepts (MQTT 5 "Maximum Packet Size", MQTT-5.0 3.1.2.11.4).
     * `undefined` means no limit was announced.
     */
    public maximumPacketSize: number | undefined;

    /** When the connection was opened (ms), to close connections that never send a CONNECT */
    public readonly openedAt = Date.now();

    /**
     * When the last packet came in from the peer (ms). Only incoming packets count for the keep alive
     * (MQTT-3.1.2-24): our own writes must not keep a silent client alive.
     */
    public lastIncoming = Date.now();

    private readonly parser: Parser;
    private destroyed = false;
    private closeEmitted = false;

    /** A CONNECT was received; every connection has to start with exactly one (MQTT-3.1.0-1/-2). */
    private connectReceived = false;

    /** This side sent the CONNECT, i.e. it is the client (test broker emulator, connection tests). */
    private actsAsClient = false;

    /** The CONNACK with success was sent; a DISCONNECT is only allowed after it (MQTT-3.14.0-1) */
    private accepted = false;

    /** The peer broke the protocol; everything it still sends is ignored. */
    private violated = false;

    /** When close() was called (ms). The stream ends once the last packet is sent. */
    public closingSince: number | undefined;

    constructor(stream: Duplex) {
        // An async packet handler that fails rejects its promise. Captured, the rejection becomes an
        // 'error' of this connection (see below) instead of an unhandled rejection that stops the
        // whole instance, so a client cannot restart the broker with one malformed packet.
        super({ captureRejections: true });
        this.stream = stream;
        // The parser adopts the CONNECT packet as its settings, so everything that follows is
        // parsed with the protocol level the client announced.
        this.parser = createParser({ protocolVersion: 4 });

        this.parser.on('packet', (packet: Packet): void => {
            this.lastIncoming = Date.now();
            // A chunk can hold several packets; after a protocol violation the rest is dropped. Packets
            // that arrive with a regular close (e.g. the last PUBCOMP) are still processed.
            if (this.violated) {
                return;
            }
            if (!this.actsAsClient && this.violatesProtocol(packet)) {
                return;
            }
            if (packet.cmd === 'connect') {
                const connect = packet as {
                    protocolVersion?: number;
                    properties?: { maximumPacketSize?: number };
                };
                this.setProtocolVersion(connect.protocolVersion);
                this.maximumPacketSize = connect.properties?.maximumPacketSize || undefined;
            }
            try {
                this.emit(packet.cmd, packet);
            } catch (error) {
                // A handler that throws would otherwise propagate out of the stream's 'data' event
                this.emit('error', new Error(`Cannot process ${packet.cmd}: ${(error as Error)?.message ?? error}`));
            }
        });

        this.parser.on('error', (error: Error): void => {
            // A CONNECT with a protocol level the broker does not support is answered with return
            // code 0x01 before the connection is closed (MQTT-3.1.2-2). mqtt-packet cannot parse it,
            // so the MQTT 3.1.1 form of the CONNACK is used, as MQTT 5 allows too (MQTT-5.0 3.1.2.2).
            if (!this.actsAsClient && !this.connectReceived && /Invalid protocol version/i.test(error.message)) {
                this.connack({ returnCode: 1 });
                this.close();
            } else if (this.accepted && !this.destroyed) {
                // a MQTT 5 client is told that its packet was malformed (MQTT-5.0 4.13.1)
                this.violated = true;
                this.disconnect({ reasonCode: 0x81 });
                this.close();
            }
            this.emit('error', error);
        });

        stream.on('error', (error: Error): void => {
            this.emit('error', error);
        });
        stream.on('close', (hadError?: boolean): void => this.onClose(hadError));
        stream.on('end', (): void => this.onClose(false));

        // A stream without a "data" listener stays paused, so nothing is lost by deferring:
        // the caller gets the chance to attach its listeners before the first packet is emitted.
        process.nextTick((): void => {
            if (!this.destroyed) {
                stream.on('data', (chunk: Buffer): void => {
                    this.parser.parse(chunk);
                });
            }
        });
    }

    /**
     * Receives the rejection of an async packet handler (EventEmitter `captureRejections`) and turns
     * it into an 'error' of this connection, which closes only this client.
     *
     * @param error What the handler threw
     * @param event The packet type that was handled
     */
    [EventEmitter.captureRejectionSymbol](error: Error, event: string | symbol): void {
        this.emit('error', new Error(`Cannot process ${String(event)}: ${error?.message ?? error}`));
    }

    /**
     * Enforces that a connection starts with exactly one CONNECT, and that a MQTT 5 client only sends
     * what the standard allows. Otherwise the connection is closed (MQTT-3.1.0-1, MQTT-3.1.0-2,
     * MQTT-4.13.1-1). A MQTT 5 client is told why with a DISCONNECT.
     *
     * @param packet The received packet
     * @returns true if the packet violates the protocol and the connection was closed
     */
    private violatesProtocol(packet: Packet): boolean {
        let error: ProtocolError | null = null;
        if (packet.cmd === 'connect') {
            if (!this.connectReceived) {
                // the CONNECT itself is checked by the server, it is answered with a CONNACK
                this.connectReceived = true;
                return false;
            }
            error = { reasonCode: 0x82, reason: 'second CONNECT' };
        } else if (!this.connectReceived) {
            error = { reasonCode: 0x82, reason: `${packet.cmd} before CONNECT` };
        } else if (this.protocolVersion === 5) {
            error = findPacketError(packet);
        }
        if (!error) {
            return false;
        }

        this.violated = true;
        this.disconnect({ reasonCode: error.reasonCode });
        this.close();
        this.emit('error', new Error(`Protocol violation: ${error.reason}`));
        return true;
    }

    /**
     * Applies the protocol level of this connection to the parser as well, so incoming packets are
     * read with the same version they are written with.
     *
     * @param version The protocol level from a CONNECT packet
     */
    private setProtocolVersion(version: number | undefined): void {
        if (version !== 3 && version !== 4 && version !== 5) {
            return;
        }
        this.protocolVersion = version;
        const settings = (this.parser as unknown as { settings?: { protocolVersion?: number } }).settings;
        if (settings) {
            settings.protocolVersion = version;
        }
    }

    private onClose(hadError?: boolean): void {
        this.destroyed = true;
        if (!this.closeEmitted) {
            this.closeEmitted = true;
            this.emit('close', hadError);
        }
    }

    /** Whether packets can still be sent on this connection */
    get isOpen(): boolean {
        return !this.destroyed && this.stream.writable !== false;
    }

    /**
     * Serializes one packet onto the socket.
     *
     * `cmd` is written into the passed object instead of a copy, because the adapter stores the
     * message objects it hands over here and later reads `cmd` back from them to decide whether a
     * pending message has to be retransmitted as PUBLISH or as PUBREL.
     *
     * @param cmd The packet type
     * @param packet The packet to send
     * @returns false if the packet was dropped, because the peer does not accept one of this size
     */
    private send(cmd: string, packet: OutgoingPacket): boolean {
        if (!this.isOpen) {
            return true;
        }
        packet.cmd = cmd;

        try {
            if (this.exceedsMaximumPacketSize(packet)) {
                // The peer announced a limit and told us to drop messages above it, so this is not an
                // error but the agreed behaviour (MQTT-5.0 3.1.2.11.4). Any other packet cannot be
                // left out, so the connection ends.
                this.emit('packetTooLarge', packet);
                if (cmd !== 'publish') {
                    if (cmd !== 'disconnect') {
                        this.disconnect({ reasonCode: 0x95 }); // packet too large
                    }
                    this.close();
                }
                return false;
            }

            writeToStream(packet as Packet, this.stream, {
                protocolVersion: this.protocolVersion,
                // mqtt-packet uses this to drop optional properties that would not fit
                properties: this.maximumPacketSize ? { maximumPacketSize: this.maximumPacketSize } : undefined,
            });
        } catch (error) {
            this.emit('error', error);
        }
        return true;
    }

    /**
     * Checks whether a packet is larger than what the peer announced it accepts. `mqtt-packet` only
     * drops optional properties to stay below the limit and ignores the rest.
     *
     * @param packet The packet that is about to be written
     * @returns Whether it must not be sent
     */
    private exceedsMaximumPacketSize(packet: OutgoingPacket): boolean {
        return (
            !!this.maximumPacketSize &&
            generate(packet as Packet, { protocolVersion: this.protocolVersion }).length > this.maximumPacketSize
        );
    }

    // --- broker → client -------------------------------------------------------------------

    /**
     * Sends a CONNACK. Callers pass the MQTT 3.1.1 `returnCode`; for a MQTT 5 peer it is
     * translated into the corresponding reason code.
     *
     * @param packet The CONNACK to send
     */
    connack(packet: ConnackPacket): void {
        const code = packet.reasonCode ?? packet.returnCode ?? 0;
        let sent: boolean;

        if (this.protocolVersion === 5) {
            const { returnCode, ...rest } = packet;
            sent = this.send('connack', {
                ...rest,
                reasonCode: packet.reasonCode ?? CONNACK_RETURN_CODE_TO_REASON_CODE[code] ?? 0x80,
            });
        } else {
            const { reasonCode, properties, ...rest } = packet;
            sent = this.send('connack', { ...rest, returnCode: code });
        }
        this.accepted = sent && !code;
    }

    /**
     * Sends a PUBLISH.
     *
     * @param packet The message to send
     * @returns false if the message is above the maximum packet size of the peer. It is dropped then
     * and will never be acknowledged
     */
    publish(packet: OutgoingPacket): boolean {
        return this.send('publish', packet);
    }

    puback(packet: OutgoingPacket): void {
        this.send('puback', this.withReasonCode(packet));
    }

    pubrec(packet: OutgoingPacket): void {
        this.send('pubrec', this.withReasonCode(packet));
    }

    pubrel(packet: OutgoingPacket): void {
        this.send('pubrel', this.withReasonCode(packet));
    }

    pubcomp(packet: OutgoingPacket): void {
        this.send('pubcomp', this.withReasonCode(packet));
    }

    suback(packet: SubackPacket): void {
        this.send('suback', packet);
    }

    /**
     * Sends an UNSUBACK. MQTT 5 requires one reason code per unsubscribed topic, MQTT 3.1.1 has
     * no payload at all, so the codes are filled in here when the caller did not provide them.
     *
     * @param packet The UNSUBACK to send; `count` is the number of unsubscribed topics
     */
    unsuback(packet: UnsubackPacket): void {
        const { count, ...rest } = packet;

        if (this.protocolVersion === 5) {
            this.send('unsuback', {
                ...rest,
                granted: packet.granted ?? new Array<number>(Math.max(count ?? 1, 1)).fill(0x00),
            });
        } else {
            this.send('unsuback', { messageId: packet.messageId });
        }
    }

    pingresp(): void {
        this.send('pingresp', {});
    }

    /**
     * Sends a DISCONNECT. Only MQTT 5 allows a broker to send one, and only after the CONNACK; in
     * the other cases the caller has to fall back to simply closing the socket.
     *
     * @param packet The reason the connection is closed
     */
    disconnect(packet: DisconnectPacket = {}): void {
        if (this.protocolVersion !== 5 || !(this.accepted || this.actsAsClient)) {
            return;
        }
        this.send('disconnect', { reasonCode: packet.reasonCode ?? 0x00, ...packet });
    }

    auth(packet: OutgoingPacket): void {
        this.send('auth', packet);
    }

    // --- client → broker (used by the test broker emulator and the connection tests) ---------

    /**
     * Sends a CONNECT. Used when this class acts as a client — the test broker emulator and the
     * protocol level tests do. The protocol level of a connection normally comes from the CONNECT
     * that is *received*, so when we send one it has to be adopted from there instead, otherwise
     * everything that follows would be parsed and written as MQTT 3.1.1.
     *
     * @param packet The CONNECT to send
     */
    connect(packet: OutgoingPacket): void {
        this.actsAsClient = true;
        this.setProtocolVersion(packet.protocolVersion as number | undefined);
        this.send('connect', packet);
    }

    subscribe(packet: OutgoingPacket): void {
        this.send('subscribe', packet);
    }

    unsubscribe(packet: OutgoingPacket): void {
        this.send('unsubscribe', packet);
    }

    pingreq(): void {
        this.send('pingreq', {});
    }

    /**
     * Closes the connection after everything that was written has left the socket.
     *
     * `destroy()` tears the socket down immediately and throws away whatever is still buffered, so
     * a rejection that was just written would never reach the peer. Whenever a last packet has to
     * arrive — a CONNACK with an error, a DISCONNECT with a reason code — this is the way to close.
     */
    close(): void {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.closingSince = Date.now();

        if (typeof this.stream.end === 'function') {
            this.stream.end(() => this.stream.destroy?.());
        } else {
            this.stream.destroy?.();
        }
    }

    /** Closes the connection immediately, dropping anything that is still buffered. */
    destroy(): void {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        if (typeof this.stream.destroy === 'function') {
            this.stream.destroy();
        } else {
            this.stream.end();
        }
    }

    /**
     * MQTT 5 acknowledgements carry a reason code. `mqtt-packet` writes a wrong packet length when
     * it is missing, which desynchronises the stream, so a successful (0x00) code is filled in.
     *
     * @param packet The acknowledgement to send
     * @returns The acknowledgement, with a reason code when the peer speaks MQTT 5
     */
    private withReasonCode(packet: OutgoingPacket): OutgoingPacket {
        if (this.protocolVersion === 5 && typeof packet.reasonCode !== 'number') {
            packet.reasonCode = 0x00;
        }
        return packet;
    }
}

import assert from 'node:assert';
import { startBroker, wait, type Broker, type RawClient, type RawClientOptions } from './lib/rawClient';

// How the broker behaves on the wire, compared with the MQTT 3.1.1 and MQTT 5.0 standards. The
// clauses are named like in the standards, for example MQTT-4.4.0-1.

let port = 1960;

// What a client missed comes after the reconnect completely, once and in the order it was published
// (MQTT-4.4.0-1, MQTT-4.5.0-1, MQTT-4.6.0-6)
describe('MQTT server: messages of a resumed session', function () {
    let broker: Broker;
    let server: any;
    this.timeout(10000);
    let publisher: RawClient;
    let messageId = 1;

    function persistent(clientId: string, protocolVersion: 4 | 5, options?: Partial<RawClientOptions>): Promise<any> {
        return broker.connect({
            clientId,
            protocolVersion,
            clean: false,
            properties: protocolVersion === 5 ? { sessionExpiryInterval: 60, ...options?.properties } : undefined,
            ack: options?.ack,
        });
    }

    function publish(topic: string, payload: string, options?: Record<string, any>): void {
        publisher.connection.publish({ topic, payload, qos: 1, messageId: messageId++, retain: false, ...options });
    }

    before(async () => {
        broker = await startBroker(++port, { sendInterval: 5 });
        server = broker.server;
        publisher = await broker.connect({ clientId: 'resumePublisher', protocolVersion: 5 });
    });

    after(() => broker.stop());

    for (const version of [4, 5] as const) {
        const name = version === 5 ? 'MQTT 5' : 'MQTT 3.1.1';
        const root = `resume${version}`;

        it(`${name}: everything arrives, also when the client acknowledges at once and new messages come`, async () => {
            let client = await persistent(`${root}All`, version);
            await client.subscribe(`${root}/all/#`, 1);
            client.close();
            await wait(50);
            const topics = Array.from({ length: 10 }, (_, i) => `${root}/all/${i}`);
            topics.forEach(topic => publish(topic, 'old'));
            await wait(100);

            client = await persistent(`${root}All`, version);
            publish(topics[0], 'new');
            publish(topics[9], 'new', { qos: 0, messageId: undefined });
            await wait(400);
            assert.deepStrictEqual(client.messages(), [
                ...topics.map(topic => `${topic}=old`),
                `${topics[0]}=new`,
                `${topics[9]}=new`,
            ]);
            assert.deepStrictEqual(
                client.of('publish').map((p: any) => p.dup),
                new Array(12).fill(false),
            );
            assert.strictEqual(server.clients[`${root}All`]._messages.length, 0);
        });

        it(`${name}: DUP only for what was sent on the connection that broke`, async () => {
            let client = await persistent(`${root}Dup`, version, { ack: false });
            await client.subscribe(`${root}/dup/#`, 1);
            client.close();
            await wait(50);
            const topics = Array.from({ length: 20 }, (_, i) => `${root}/dup/${i}`);
            topics.forEach(topic => publish(topic, 'v'));
            await wait(100);

            client = await persistent(`${root}Dup`, version, { ack: false });
            await wait(130); // the first few of them, one per 5 ms
            client.close();
            await wait(200);
            const sent = client.of('publish').length;
            assert.ok(sent > 0 && sent < topics.length, `${sent} messages sent`);

            client = await persistent(`${root}Dup`, version);
            await wait(400);
            const second = client.of('publish');
            assert.deepStrictEqual(
                second.map((p: any) => p.topic),
                topics,
            );
            const repeated = second.filter((p: any) => p.dup).length;
            // the last one can have been on its way when the connection broke
            assert.ok(repeated === sent || repeated === sent + 1, `${sent} sent, ${repeated} repeated with DUP`);
        });

        it(`${name}: an unfinished QoS 2 exchange survives a new message of the topic`, async () => {
            const topic = `${root}/exchange`;
            const watcher = await broker.connect({ clientId: `${root}Watcher` });
            await watcher.subscribe(topic, 0);
            let client = await persistent(`${root}Qos2`, version, { ack: false });
            await client.subscribe(topic, 2);
            publish(topic, 'to the client', { qos: 2 });
            await wait(100);
            const out = client.of('publish')[0];
            client.connection.pubrec({ messageId: out.messageId });
            client.connection.publish({ topic, payload: 'from the client', qos: 2, messageId: 7, retain: false });
            await wait(100);
            client.close();
            await wait(50);
            publish(topic, 'while offline');
            await wait(100);

            client = await persistent(`${root}Qos2`, version, { ack: false });
            client.connection.pubrel({ messageId: 7 });
            await wait(300);
            assert.strictEqual(client.of('pubcomp')[0]?.messageId, 7);
            assert.deepStrictEqual(
                client.of('pubrel').map((p: any) => p.messageId),
                [out.messageId],
            );
            assert.deepStrictEqual(client.messages(), [`${topic}=while offline`]);
            assert.ok(watcher.messages().includes(`${topic}=from the client`), 'the message of the client is not lost');
        });
    }

    it('MQTT 5: the receive maximum applies to the messages of the session too', async () => {
        const options = { ack: false, properties: { receiveMaximum: 2 } };
        let client = await persistent('resumeSlots', 5, options);
        await client.subscribe('resumeSlots/#', 1);
        client.close();
        await wait(50);
        for (let i = 0; i < 5; i++) {
            publish(`resumeSlots/${i}`, 'v');
        }
        await wait(100);
        client = await persistent('resumeSlots', 5, options);
        await wait(300);
        assert.strictEqual(client.of('publish').length, 2);
        client.connection.puback({ messageId: client.of('publish')[0].messageId });
        await wait(100);
        assert.strictEqual(client.of('publish').length, 3);
    });

    it('MQTT 5: a message for an offline client keeps its lifetime, RETAIN and subscription identifier', async () => {
        let client = await persistent('resumeMeta', 5);
        await client.subscribe('resumeMeta/#', 1, {}, { subscriptionIdentifier: 7 });
        client.close();
        await wait(50);
        publish('resumeMeta/short', 'v', { properties: { messageExpiryInterval: 1 } });
        publish('resumeMeta/long', 'v', { properties: { messageExpiryInterval: 60 }, retain: true });
        await wait(1100);
        client = await persistent('resumeMeta', 5);
        await wait(300);
        assert.deepStrictEqual(client.messages(), ['resumeMeta/long=v'], 'the other one expired');
        const [message] = client.of('publish');
        assert.strictEqual(message.retain, false, 'only a subscription with "Retain As Published" gets RETAIN 1');
        assert.strictEqual(message.properties.subscriptionIdentifier, 7);
        assert.strictEqual(message.properties.messageExpiryInterval, 59);
    });

    it('MQTT 5: a message that was sent does not expire', async () => {
        let client = await persistent('resumeSent', 5, { ack: false });
        await client.subscribe('resumeSent', 1);
        publish('resumeSent', 'v', { properties: { messageExpiryInterval: 1 } });
        await wait(1300);
        client.close();
        await wait(50);
        client = await persistent('resumeSent', 5);
        await wait(300);
        assert.strictEqual(client.of('publish')[0]?.dup, true);
    });

    it('MQTT 5: an expired value stays expired, one from ioBroker does not inherit the lifetime', async () => {
        const id = 'mqtt.0.lifetime';
        publish('lifetime', '5', { retain: true, properties: { messageExpiryInterval: 1 } });
        await wait(1100);
        const values = async (clientId: string): Promise<string[]> => {
            const client = await broker.connect({ clientId, protocolVersion: 5 });
            await client.subscribe('lifetime');
            await wait(300);
            return client.messages();
        };
        const replayMode = server.replayMode;
        server.replayMode = 'all';
        try {
            assert.deepStrictEqual(await values('lifetime1'), []);
            assert.deepStrictEqual(await values('lifetime2'), [], 'also not for the second subscriber');
            server.states[id] = { val: 6, ack: false, from: 'system.adapter.admin.0' };
            server.onStateChange(id, server.states[id]);
            assert.deepStrictEqual(await values('lifetime3'), ['lifetime=6']);
        } finally {
            server.replayMode = replayMode;
        }
    });
});

describe('MQTT server protocol: will, login and end of a connection', function () {
    this.timeout(10000);
    let broker: Broker;
    let watcher: RawClient;

    const will = (topic: string, options?: Record<string, any>): Record<string, any> => ({
        topic,
        payload: 'offline',
        qos: 0,
        retain: false,
        ...options,
    });

    before(async () => {
        broker = await startBroker(++port);
        watcher = await broker.connect({ clientId: 'endWatcher', protocolVersion: 5 });
        await watcher.subscribe('end/#');
    });

    after(() => broker.stop());

    it('MQTT 5: the will is not delayed longer than the broker keeps the session', async () => {
        const { config } = broker.server;
        const { storeClientsTime } = config;
        config.storeClientsTime = 0;
        const client = await broker.connect({
            clientId: 'endDelay',
            protocolVersion: 5,
            properties: { sessionExpiryInterval: 60 },
            will: will('end/delay', { properties: { willDelayInterval: 60 } }),
        });
        config.storeClientsTime = storeClientsTime;
        client.close();
        await wait(200);
        assert.deepStrictEqual(watcher.messages(), ['end/delay=offline']);
    });

    it('MQTT 5: a very long will delay does not disturb the end of the connection', async () => {
        const maximum = 0xffffffff;
        const client = await broker.connect({
            clientId: 'endLongDelay',
            protocolVersion: 5,
            properties: { sessionExpiryInterval: maximum },
            will: will('end/longDelay', { properties: { willDelayInterval: maximum } }),
        });
        client.close();
        await wait(200);
        assert.ok(broker.server.delayedWills.endLongDelay, 'the will waits');
        assert.ok(!watcher.messages().includes('end/longDelay=offline'));
        assert.strictEqual(broker.server.clients.endLongDelay, undefined);
    });

    it('the will is complete when the connection breaks right after the CONNECT', async () => {
        const { checkObject } = broker.server;
        broker.server.checkObject = async (...args: any[]) => {
            await wait(100);
            return checkObject.apply(broker.server, args);
        };
        const client = await broker.connect({ clientId: 'endEarly', will: will('end/early') });
        client.close();
        await wait(300);
        broker.server.checkObject = checkObject;
        assert.ok(watcher.messages().includes('end/early=offline'), watcher.messages().join());
    });

    for (const [name, options] of [
        ['receive maximum 0', { properties: { receiveMaximum: 0 } }],
        ['maximum packet size 0', { properties: { maximumPacketSize: 0 } }],
        ['authentication data without method', { properties: { authenticationData: Buffer.from('x') } }],
        ['a will topic with a wildcard', { will: will('end/#') }],
    ] as [string, Partial<RawClientOptions>][]) {
        it(`MQTT 5: a CONNECT with ${name} is rejected`, async () => {
            const client = await broker.connect({ clientId: 'endInvalid', protocolVersion: 5, ...options });
            await wait(100);
            assert.deepStrictEqual(
                client.received.map(packet => [packet.cmd, packet.reasonCode]),
                [['connack', options.will ? 0x90 : 0x82]],
            );
            assert.strictEqual(client.isClosed(), true);
        });
    }

    it('nothing of a client is processed after its CONNECT was rejected', async () => {
        const client = await broker.connect({
            clientId: 'endRejected',
            protocolVersion: 5,
            properties: { receiveMaximum: 0 },
            afterConnect: connection =>
                connection.publish({ topic: 'end/rejected', payload: 'v', qos: 0, retain: false }),
        });
        await wait(100);
        assert.strictEqual(client.of('connack')[0].reasonCode, 0x82);
        assert.ok(!watcher.messages().includes('end/rejected=v'));
    });

    it('a client may publish without waiting for the CONNACK', async () => {
        await broker.connect({
            clientId: 'endFast',
            afterConnect: connection => connection.publish({ topic: 'end/fast', payload: 'v', qos: 0, retain: false }),
        });
        await wait(100);
        assert.ok(watcher.messages().includes('end/fast=v'));
    });

    it('MQTT 5: a wrong AUTH of a connected client ends with a DISCONNECT, not with a second CONNACK', async () => {
        const client = await broker.connect({ clientId: 'endAuth', protocolVersion: 5 });
        client.connection.auth({ reasonCode: 0x19, properties: { authenticationMethod: 'PLAIN' } });
        await wait(100);
        assert.deepStrictEqual(
            client.received.map(packet => packet.cmd),
            ['connack', 'disconnect'],
        );
        assert.strictEqual(client.isClosed(), true);
    });

    it('MQTT 5: no packet above the maximum packet size, whatever type it has', async () => {
        const small = await broker.connect({
            clientId: 'endSmall',
            protocolVersion: 5,
            properties: { maximumPacketSize: 4 },
        });
        await wait(100);
        assert.deepStrictEqual(small.received, [], 'not even the CONNACK fits');
        assert.strictEqual(small.isClosed(), true);
        assert.strictEqual(broker.server.clients.endSmall, undefined);

        const client = await broker.connect({
            clientId: 'endSuback',
            protocolVersion: 5,
            properties: { maximumPacketSize: 20 },
        });
        client.connection.subscribe({
            messageId: 1,
            subscriptions: Array.from({ length: 20 }, (_, i) => ({ topic: `s/${i}`, qos: 0 })),
        });
        await wait(100);
        assert.deepStrictEqual(
            client.received.map(packet => packet.cmd),
            ['connack', 'disconnect'],
        );
        assert.strictEqual(client.of('disconnect')[0].reasonCode, 0x95);
        assert.strictEqual(client.isClosed(), true);
    });

    for (const version of [4, 5] as const) {
        it(`MQTT ${version === 5 ? '5' : '3.1.1'}: a malformed packet ends the connection`, async () => {
            const client = await broker.connect({ clientId: `endMalformed${version}`, protocolVersion: version });
            client.connection.stream.write(Buffer.from([0xf7, 0x00, 0x10, 0x00]));
            await wait(100);
            assert.deepStrictEqual(
                client.of('disconnect').map(packet => packet.reasonCode),
                version === 5 ? [0x81] : [],
            );
            assert.strictEqual(client.isClosed(), true);
        });
    }

    it('a connection that was taken over is cut off when its last packet cannot be sent', async () => {
        const client = await broker.connect({ clientId: 'endStuck' });
        await client.subscribe('stuck');
        client.connection.stream.pause();
        const connection = broker.server.clients.endStuck;
        for (let i = 0; i < 100; i++) {
            connection.publish({ topic: 'stuck', payload: 'x'.repeat(200000), qos: 0, retain: false });
        }
        await broker.connect({ clientId: 'endStuck' });
        await wait(100);
        assert.strictEqual(connection.stream.destroyed, false, 'the last packet still waits');
        connection.closingSince -= 6000;
        broker.server.checkIdle();
        assert.strictEqual(connection.stream.destroyed, true);
    });
});

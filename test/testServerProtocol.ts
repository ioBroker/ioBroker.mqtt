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

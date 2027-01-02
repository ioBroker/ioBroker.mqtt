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
            assert.deepStrictEqual(client.messages(), [
                `${topic}=while offline`,
                // MQTT 5: the own message too
                ...(version === 5 ? [`${topic}=from the client`] : []),
            ]);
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

    for (const clean of [true, false]) {
        const name = clean ? 'a new session publishes the will' : 'the resumed session drops the will';
        it(`MQTT 5: ${name} that still waits`, async () => {
            const options = { clientId: `endWaiting${clean}`, protocolVersion: 5 as const, clean };
            const properties = { sessionExpiryInterval: 60 };
            const topic = `end/waiting${clean}`;
            const client = await broker.connect({
                ...options,
                properties,
                will: will(topic, { properties: { willDelayInterval: 30 } }),
            });
            client.close();
            await wait(100);
            assert.ok(broker.server.delayedWills[options.clientId], 'the will waits');
            await broker.connect({ ...options, properties });
            await wait(100);
            assert.deepStrictEqual(
                watcher.messages().filter(m => m.startsWith(topic)),
                clean ? [`${topic}=offline`] : [],
            );
            assert.strictEqual(broker.server.delayedWills[options.clientId], undefined);
        });
    }

    for (const version of [4, 5] as const) {
        for (const name of ['constructor', 'toString']) {
            it(`MQTT ${version === 5 ? '5' : '3.1.1'}: "${name}" is an ordinary client id and topic`, async () => {
                const options = {
                    clientId: name,
                    protocolVersion: version,
                    clean: false,
                    properties: version === 5 ? { sessionExpiryInterval: 60 } : undefined,
                };
                const client = await broker.connect({ ...options, will: will(name) });
                await client.subscribe(name, 1);
                const publisher = await broker.connect({ clientId: `endName${version}`, protocolVersion: version });
                publisher.connection.publish({ topic: name, payload: `v${version}`, qos: 1, messageId: 1 });
                await wait(100);
                assert.ok(client.messages().includes(`${name}=v${version}`));
                client.close();
                await wait(50);
                const again = await broker.connect(options);
                assert.strictEqual(again.of('connack')[0].sessionPresent, true);
                const fresh = await broker.connect({ clientId: `endFresh${version}${name}`, protocolVersion: 5 });
                assert.strictEqual(fresh.of('connack')[0]?.reasonCode, 0);
                again.connection.disconnect({ reasonCode: 0 });
            });
        }
    }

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

describe('MQTT server protocol: shared subscriptions', function () {
    this.timeout(10000);
    let broker: Broker;
    let publisher: RawClient;
    let messageId = 1;

    const connect = (clientId: string, options?: Partial<RawClientOptions>): Promise<RawClient> =>
        broker.connect({ clientId, protocolVersion: 5, ...options });

    const persistent = (clientId: string): Promise<RawClient> =>
        connect(clientId, { clean: false, properties: { sessionExpiryInterval: 60 } });

    async function publish(...topics: string[]): Promise<void> {
        for (const topic of topics) {
            publisher.connection.publish({ topic, payload: 'v', qos: 1, messageId: messageId++, retain: false });
            await wait(20);
        }
        await wait(100);
    }

    before(async () => {
        broker = await startBroker(++port);
        publisher = await connect('sharedPublisher');
    });

    after(() => broker.stop());

    it('a resumed session is still a member of its group', async () => {
        let client = await persistent('sharedResumed');
        await client.subscribe('$share/g/resumed/#', 1);
        client.close();
        await wait(50);
        client = await persistent('sharedResumed');
        assert.strictEqual(client.of('connack')[0].sessionPresent, true);
        await publish('resumed/1');
        assert.deepStrictEqual(client.messages(), ['resumed/1=v']);
    });

    it('a message goes to one offline member, and only if no member is connected', async () => {
        const online = await connect('sharedOnline');
        await online.subscribe('$share/g/offline/#', 1);
        for (const clientId of ['sharedOffline1', 'sharedOffline2']) {
            const client = await persistent(clientId);
            await client.subscribe('$share/g/offline/#', 1);
            client.close();
        }
        await wait(50);
        await publish('offline/1');
        assert.deepStrictEqual(online.messages(), ['offline/1=v']);
        online.close();
        await wait(50);
        await publish('offline/2', 'offline/3');

        const received = [];
        for (const clientId of ['sharedOffline1', 'sharedOffline2']) {
            const client = await persistent(clientId);
            await wait(300);
            received.push(client.messages());
        }
        assert.deepStrictEqual(received.sort(), [['offline/2=v'], ['offline/3=v']]);
    });

    it('a session that is expired gets nothing any more', async () => {
        for (const name of ['sharedExpired', 'sharedValid']) {
            const client = await persistent(name);
            await client.subscribe('$share/expired/x/#', 1);
            client.close();
        }
        await wait(50);
        const { sharedExpired, sharedValid } = broker.server.persistentSessions;
        sharedExpired.lastSeen -= 61000;
        await publish('x/1', 'x/2', 'x/3', 'x/4');
        assert.strictEqual(sharedValid._messages.length, 4);
    });

    it('the same filter as normal subscription and in two groups are three subscriptions', async () => {
        const client = await connect('sharedThree');
        await client.subscribe('three/#', 1, {}, { subscriptionIdentifier: 1 });
        await client.subscribe('$share/g1/three/#', 1, {}, { subscriptionIdentifier: 2 });
        await client.subscribe('$share/g2/three/#', 1, {}, { subscriptionIdentifier: 3 });
        const identifiers = async (topic: string): Promise<number[]> => {
            await publish(topic);
            return client
                .of('publish')
                .filter(packet => packet.topic === topic)
                .map(packet => packet.properties.subscriptionIdentifier)
                .sort();
        };
        assert.deepStrictEqual(await identifiers('three/1'), [1, 2, 3]);

        client.connection.unsubscribe({ messageId: 1, unsubscriptions: ['three/#', '$share/g1/three/#'] });
        assert.deepStrictEqual(await identifiers('three/2'), [3]);
        assert.deepStrictEqual(client.of('unsuback')[0].granted, [0, 0]);
    });

    it('a refused subscription does not join the group', async () => {
        const client = await connect('sharedRefused');
        for (const topic of ['$share/g', '$share/g/', '$share//a', '$share/g+/a', '$share/g//']) {
            const suback = await client.subscribe(topic, 1);
            assert.deepStrictEqual(suback.granted, [0x8f], topic);
        }
        assert.ok(
            Object.values<any>(broker.server.sharedGroups).every(group => !group.members.includes('sharedRefused')),
        );
    });
});

for (const version of [4, 5] as const) {
    const name = version === 5 ? 'MQTT 5' : 'MQTT 3.1.1';

    describe(`MQTT server protocol: subscriptions, ${name}`, function () {
        this.timeout(10000);
        let broker: Broker;
        let publisher: RawClient;
        let count = 0;

        const connect = (): Promise<RawClient> =>
            broker.connect({ clientId: `filter${version}-${++count}`, protocolVersion: version });

        async function publish(...topics: string[]): Promise<void> {
            for (const topic of topics) {
                publisher.connection.publish({ topic, payload: 'v', qos: 0, retain: false });
            }
            await wait(150);
        }

        before(async () => {
            broker = await startBroker(++port);
            publisher = await connect();
        });

        after(() => broker.stop());

        it('"+" matches exactly one level of the topic', async () => {
            const client = await connect();
            await client.subscribe('+/+/+');
            await publish('p1', 'p1/a', 'p1/a/b', 'p1/a/b/c');
            assert.deepStrictEqual(client.messages(), ['p1/a/b=v']);
        });

        it('a level with a dot is one level', async () => {
            const client = await connect();
            await client.subscribe('ip/+/temp');
            await publish('ip/192.168.1.5/temp', 'ip/a/b/temp');
            assert.deepStrictEqual(client.messages(), ['ip/192.168.1.5/temp=v']);

            // after a restart the topic is only known from the object
            const id = 'mqtt.0.ip.10.0.0.1.temp';
            await broker.adapter.setForeignObjectAsync(id, {
                type: 'state',
                common: {},
                native: { topic: 'ip/10.0.0.1/temp' },
            });
            broker.server.topicsLoaded = undefined;
            const second = await connect();
            await second.subscribe('ip/+/temp');
            broker.server.states[id] = { val: 7, ack: true, from: 'system.adapter.admin.0' };
            broker.server.onStateChange(id, broker.server.states[id]);
            await wait(100);
            assert.ok(second.messages().includes('ip/10.0.0.1/temp=7'));
        });

        it('a filter that splits a level at a dot does not match', async () => {
            const client = await connect();
            await client.subscribe('split/1/#');
            await client.subscribe('split/+/+');
            await publish('split/1.2', 'split/1');
            assert.deepStrictEqual(client.messages(), ['split/1=v']);
        });

        it('a topic can name the levels of the namespace itself', async () => {
            const client = await connect();
            await client.subscribe('+/+/named');
            await client.subscribe('+/+/other');
            await publish('mqtt/0/named', 'other');
            assert.deepStrictEqual(client.messages(), ['mqtt/0/named=v']);
        });

        it('"*" is an ordinary character', async () => {
            const client = await connect();
            await client.subscribe('star/*');
            await client.subscribe('+/s*r');
            await publish('star/a', 'star/*', 'star/star', 'star/s*r');
            assert.deepStrictEqual(client.messages(), ['star/*=v', 'star/s*r=v']);
        });

        it('a state whose ID has other characters than its topic', async () => {
            const id = 'shelly.0.SHPLG#12 AB#1.Relay';
            const topic = 'shelly/0/SHPLG_12 AB_1/Relay';
            await broker.adapter.setForeignObjectAsync(id, { type: 'state', common: {}, native: {} });
            broker.server.states[id] = { val: 1, ack: true };
            for (const filter of [topic, topic, 'shelly/0/SHPLG_12 AB_1/#', 'shelly/+/SHPLG_12 AB_1/+']) {
                const client = await connect();
                await client.subscribe(filter);
                broker.server.onStateChange(id, { val: 2, ack: true, from: 'system.adapter.shelly.0' });
                await wait(50);
                assert.deepStrictEqual(client.messages(), [`${topic}=2`], filter);
                client.close();
            }
            if (version === 5) {
                const client = await connect();
                await client.subscribe(`$share/g/${topic}`);
                broker.server.onStateChange(id, { val: 3, ack: true, from: 'system.adapter.shelly.0' });
                await wait(50);
                assert.deepStrictEqual(client.messages(), [`${topic}=3`]);
            }
        });

        it('a state of another adapter with its own "native.topic"', async () => {
            const all = await connect();
            await all.subscribe('#');
            for (const [id, topic] of [
                ['mqtt.1.foreign.a', 'foreign/a'],
                ['other.0.number', 5],
                ['other.0.object', { a: 1 }],
            ] as [string, any][]) {
                await broker.adapter.setForeignObjectAsync(id, { type: 'state', common: {}, native: { topic } });
                broker.server.onStateChange(id, { val: 1, ack: true, from: 'system.adapter.other.0' });
            }
            await wait(50);
            assert.deepStrictEqual(all.messages(), ['foreign/a=1', 'other/0/number=1', 'other/0/object=1']);
            const client = await connect();
            await client.subscribe('foreign/+');
            broker.server.onStateChange('mqtt.1.foreign.a', { val: 2, ack: true, from: 'system.adapter.mqtt.1' });
            await wait(50);
            assert.deepStrictEqual(client.messages(), ['foreign/a=2']);
        });

        it('a leftover object with the same topic does not get the values', async () => {
            const id = `mqtt.0.left${version}.1_2.t`;
            const topic = `left${version}/1.2/t`;
            await broker.adapter.setForeignObjectAsync(id, { type: 'state', common: {}, native: { topic } });
            broker.server.topicsLoaded = undefined;
            const client = await connect();
            await client.subscribe('+/x');
            await publish(topic);
            assert.ok(broker.server.states[`mqtt.0.left${version}.1.2.t`]);
            assert.strictEqual(broker.server.states[id], undefined);
        });

        it('a leading wildcard does not match topics that start with "$"', async () => {
            const all = await connect();
            await all.subscribe('#');
            const first = await connect();
            await first.subscribe('+/uptime');
            const system = await connect();
            await system.subscribe('$SYS/#');
            await publish('$SYS/uptime', 'a/uptime');
            assert.ok(!all.messages().includes('$SYS/uptime=v'));
            assert.deepStrictEqual(first.messages(), ['a/uptime=v']);
            assert.deepStrictEqual(system.messages(), ['$SYS/uptime=v']);
        });

        it('the levels of the own namespace can still be named', async () => {
            const client = await connect();
            await client.subscribe('mqtt/0/own/+');
            await publish('own/a');
            assert.deepStrictEqual(client.messages(), ['own/a=v']);
        });

        it('"/" is refused, it has no state', async () => {
            const client = await connect();
            assert.deepStrictEqual((await client.subscribe('/')).granted, [version === 5 ? 0x8f : 0x80]);
        });

        it('SUBSCRIBE and UNSUBSCRIBE take effect in their order', async () => {
            const client = await connect();
            client.connection.subscribe({ messageId: 1, subscriptions: [{ topic: 'order/new', qos: 0 }] });
            client.connection.unsubscribe({ messageId: 2, unsubscriptions: ['order/new', 'order/unknown'] });
            await wait(100);
            assert.deepStrictEqual(
                client.received.map(packet => packet.cmd),
                ['connack', 'suback', 'unsuback'],
            );
            if (version === 5) {
                assert.deepStrictEqual(client.of('unsuback')[0].granted, [0x00, 0x11]);
            }
            await publish('order/new');
            assert.deepStrictEqual(client.messages(), []);
        });

        it('UNSUBSCRIBE works after the object was deleted', async () => {
            const client = await connect();
            await client.subscribe('deleted/a');
            broker.server.onObjectDeleted('mqtt.0.deleted.a');
            client.connection.unsubscribe({ messageId: 2, unsubscriptions: ['deleted/a'] });
            await wait(50);
            await publish('deleted/a');
            assert.deepStrictEqual(client.messages(), []);
        });

        it('a state without value is not sent on subscribe', async () => {
            const { server } = broker;
            const { replayMode } = server;
            server.replayMode = 'all';
            server.states['mqtt.0.empty.null'] = { val: null, ack: true };
            server.states['mqtt.0.empty.text'] = { val: '', ack: true };
            const client = await connect();
            await client.subscribe('empty/null');
            await client.subscribe('empty/text');
            await client.subscribe('empty/new');
            await wait(300);
            server.replayMode = replayMode;
            assert.deepStrictEqual(client.messages(), []);
        });
    });
}

describe('MQTT server protocol: the stored value for a new subscription', function () {
    this.timeout(10000);
    let broker: Broker;

    before(async () => {
        broker = await startBroker(++port, { publishOnSubscribe: true });
    });

    after(() => broker.stop());

    for (const version of [4, 5] as const) {
        it(`MQTT ${version === 5 ? '5' : '3.1.1'}: has the QoS and the options of this subscription`, async () => {
            const identifier = (subscriptionIdentifier: number): any =>
                version === 5 ? { subscriptionIdentifier } : undefined;
            const client = await broker.connect({ clientId: `stored${version}`, protocolVersion: version });
            const topic = `stored/${version}`;
            client.connection.publish({ topic, payload: 'v', qos: 1, messageId: 9, retain: true });
            await wait(100);
            await client.subscribe('stored/#', 1, { rh: 2 }, identifier(1));
            await wait(250);
            client.received.length = 0;
            await client.subscribe(topic, 0, {}, identifier(2));
            await wait(250);
            assert.deepStrictEqual(
                client.of('publish').map(packet => [packet.qos, packet.properties?.subscriptionIdentifier]),
                [[0, version === 5 ? 2 : undefined]],
            );
        });
    }

    it('arrives after the reconnect when the connection breaks right after the SUBSCRIBE', async () => {
        for (const version of [4, 5] as const) {
            const session = (): Promise<RawClient> =>
                broker.connect({
                    clientId: `storedLater${version}`,
                    protocolVersion: version,
                    clean: false,
                    properties: version === 5 ? { sessionExpiryInterval: 60 } : undefined,
                });
            let client = await session();
            client.connection.publish({ topic: 'stored/later', payload: 'v', qos: 1, messageId: 1, retain: true });
            await wait(100);
            await client.subscribe('stored/later', 1);
            client.close();
            await wait(250);
            client = await session();
            await wait(250);
            assert.deepStrictEqual(client.messages(), ['stored/later=v']);
        }
    });

    it('is not sent after an UNSUBSCRIBE', async () => {
        const client = await broker.connect({ clientId: 'storedNot' });
        client.connection.publish({ topic: 'stored/not', payload: 'v', qos: 0, retain: true });
        await wait(100);
        await client.subscribe('stored/#');
        client.connection.unsubscribe({ messageId: 1, unsubscriptions: ['stored/#'] });
        await wait(250);
        assert.deepStrictEqual(client.messages(), []);
    });
});

describe('MQTT server protocol: prefix for all topics', function () {
    this.timeout(10000);
    let broker: Broker;
    let count = 0;

    const messagesOf = async (filter: string, ...topics: string[]): Promise<string[]> => {
        const client = await broker.connect({ clientId: `prefix${++count}`, protocolVersion: count % 2 ? 4 : 5 });
        await client.subscribe(filter);
        for (const topic of topics) {
            const publisher = await broker.connect({ clientId: 'prefixPublisher' });
            publisher.connection.publish({ topic, payload: 'v', qos: 0, retain: false });
        }
        await wait(100);
        client.close();
        return client.messages();
    };

    before(async () => {
        broker = await startBroker(++port, { prefix: 'iob/', publishOnSubscribe: false });
    });

    after(() => broker.stop());

    it('a filter is compared with the whole topic', async () => {
        const topics = ['iob/a', 'iob/a/b', 'iob/$dev/a'];
        for (const [filter, expected] of [
            ['+/a', ['iob/a']],
            ['+/+', ['iob/a']],
            ['+/a/b', ['iob/a/b']],
            ['iob/+/+/+', []],
            ['/+/+/+', []],
            ['#', topics],
            ['iob/a/#', ['iob/a', 'iob/a/b']],
            // without the prefix, which the broker accepts too
            ['a/#', ['iob/a', 'iob/a/b']],
        ] as [string, string[]][]) {
            for (const round of [1, 2]) {
                assert.deepStrictEqual(
                    await messagesOf(filter, ...topics),
                    expected.map(topic => `${topic}=v`),
                    `${filter}, ${round}`,
                );
            }
        }
    });

    it('a SUBSCRIBE without the prefix does not change the topic for the others', async () => {
        const id = 'mqtt.0.lamp';
        await broker.adapter.setForeignObjectAsync(id, { type: 'state', common: {}, native: {} });
        const all = await broker.connect({ clientId: 'prefixAll' });
        await all.subscribe('iob/#');
        await messagesOf('lamp');
        broker.server.onStateChange(id, { val: 1, ack: true, from: 'system.adapter.admin.0' });
        await wait(50);
        assert.deepStrictEqual(all.messages(), ['iob/lamp=1']);
    });
});

describe('MQTT server protocol: different topics for set and get', function () {
    this.timeout(10000);
    let broker: Broker;

    before(async () => {
        broker = await startBroker(++port, { extraSet: true });
    });

    after(() => broker.stop());

    it('a MQTT 5 client gets a command only if its filter matches the "/set" topic', async () => {
        const publisher = await broker.connect({ clientId: 'setPublisher' });
        for (const [filter, topic, mqtt5, mqtt3] of [
            ['set/lamp', 'set/lamp/set', [], ['set/lamp/set=v']],
            ['set/+', 'set/lamp/set', [], ['set/lamp/set=v']],
            ['set/lamp/set', 'set/lamp/set', ['set/lamp/set=v'], ['set/lamp/set=v']],
            ['set/+/x/set', 'set/1.2/x/set', ['set/1.2/x/set=v'], ['set/1.2/x/set=v']],
            ['set/+', 'set/lamp', ['set/lamp=v'], ['set/lamp=v']],
        ] as [string, string, string[], string[]][]) {
            for (const [name, version, subscribed, expected] of [
                ['normal5', 5, filter, mqtt5],
                ['shared5', 5, `$share/g/${filter}`, mqtt5],
                ['normal4', 4, filter, mqtt3],
            ] as [string, 4 | 5, string, string[]][]) {
                const client = await broker.connect({ clientId: `set${name}`, protocolVersion: version });
                await client.subscribe(subscribed, 0, { rh: 2 });
                await wait(210);
                client.received.length = 0;
                publisher.connection.publish({ topic, payload: 'v', qos: 0, retain: false });
                await wait(50);
                assert.deepStrictEqual(client.messages(), expected, `${name} ${filter}`);
                client.close();
            }
        }
    });
});

describe('MQTT server protocol: No Local', function () {
    this.timeout(10000);
    let broker: Broker;

    before(async () => {
        broker = await startBroker(++port);
    });

    after(() => broker.stop());

    it('only the own messages are held back, not what ioBroker writes right after them', async () => {
        const client = await broker.connect({ clientId: 'noLocal', protocolVersion: 5 });
        await client.subscribe('noLocal/#', 0, { nl: true });
        client.connection.publish({ topic: 'noLocal/a', payload: '1', qos: 0, retain: false });
        await wait(100);
        assert.deepStrictEqual(client.messages(), []);

        const id = 'mqtt.0.noLocal.a';
        broker.server.onStateChange(id, { val: 1, ack: true, from: 'system.adapter.mqtt.0' });
        await wait(50);
        assert.deepStrictEqual(client.messages(), [], 'the own message as state change');
        broker.server.onStateChange(id, { val: 2, ack: false, from: 'system.adapter.admin.0' });
        await wait(50);
        assert.deepStrictEqual(client.messages(), ['noLocal/a=2']);
    });
});

describe('MQTT server protocol: packets that are not allowed', function () {
    this.timeout(10000);
    let broker: Broker;
    let watcher: RawClient;
    let count = 0;

    const connect = (protocolVersion: 4 | 5): Promise<RawClient> =>
        broker.connect({ clientId: `invalid${++count}`, protocolVersion });

    before(async () => {
        broker = await startBroker(++port, { ignoredTopics: 'ignored/#', maxTopicLength: 60 });
        watcher = await connect(4);
        await watcher.subscribe('#');
    });

    after(() => broker.stop());

    const publish = (options: Record<string, any>) => (connection: any) =>
        connection.publish({ topic: 'invalid/a', payload: 'v', qos: 0, retain: false, ...options });

    for (const [name, reasonCode, send] of [
        ['PUBLISH with a wildcard in the topic', 0x82, publish({ topic: 'invalid/#' })],
        ['PUBLISH without topic', 0x82, publish({ topic: '' })],
        ['PUBLISH with an unknown topic alias', 0x82, publish({ topic: '', properties: { topicAlias: 3 } })],
        ['PUBLISH with a null character in the topic', 0x81, publish({ topic: 'invalid/\u0000' })],
        ['PUBLISH with QoS 1 and packet identifier 0', 0x82, publish({ qos: 1, messageId: 0 })],
        ['PUBLISH with a subscription identifier', 0x81, publish({ properties: { subscriptionIdentifier: 1 } })],
        ['PUBLISH with two content types', 0x82, publish({ properties: { contentType: ['a', 'b'] } })],
        ['PUBLISH with a wildcard in the response topic', 0x82, publish({ properties: { responseTopic: 'a/+' } })],
        [
            'PUBLISH with a null character in a user property',
            0x81,
            publish({ properties: { userProperties: { a: 'b\u0000' } } }),
        ],
        [
            // the broker passed it on as null, which ended the connections of the subscribers
            'PUBLISH with a content type longer than the packet',
            0x81,
            (connection: any) => connection.stream.write(Buffer.from([0x30, 7, 0, 1, 0x61, 3, 0x03, 0, 9])),
        ],
        [
            'PUBLISH with a user property longer than the packet',
            0x81,
            (connection: any) =>
                connection.stream.write(Buffer.from([0x30, 10, 0, 1, 0x61, 6, 0x26, 0, 1, 0x78, 0, 9])),
        ],
        [
            'SUBSCRIBE with a property of another packet',
            0x81,
            (connection: any) => connection.stream.write(Buffer.from([0x82, 9, 0, 1, 2, 0x01, 1, 0, 1, 0x61, 0])),
        ],
        [
            'UNSUBSCRIBE without topic filter',
            0x82,
            (connection: any) => connection.stream.write(Buffer.from([0xa2, 3, 0, 1, 0])),
        ],
        ['SUBACK', 0x82, (connection: any) => connection.suback({ messageId: 1, granted: [0] })],
    ] as [string, number, (connection: any) => void][]) {
        it(`MQTT 5: ${name} ends the connection with 0x${reasonCode.toString(16)}`, async () => {
            const client = await connect(5);
            send(client.connection);
            await wait(100);
            assert.deepStrictEqual(
                client.received.map(packet => [packet.cmd, packet.reasonCode]),
                [
                    ['connack', 0],
                    ['disconnect', reasonCode],
                ],
            );
            assert.strictEqual(client.isClosed(), true);
        });
    }

    it('MQTT 5: a message that is dropped is not confirmed as a success', async () => {
        const client = await connect(5);
        const topics = ['invalid/ok', 'ignored/a', `invalid/${'x'.repeat(80)}`, '/'];
        topics.forEach((topic, i) => {
            publish({ topic, qos: 1, messageId: 10 + i })(client.connection);
            publish({ topic, qos: 2, messageId: 20 + i })(client.connection);
        });
        await wait(200);
        for (const cmd of ['puback', 'pubrec']) {
            assert.deepStrictEqual(
                client.of(cmd).map(packet => packet.reasonCode),
                [0x00, 0x90, 0x90, 0x90],
                cmd,
            );
        }
        assert.strictEqual(client.isClosed(), false);
        assert.strictEqual(broker.server.clients[`invalid${count}`]._messages.length, 0);
    });

    it('every message of a topic with the maximum length is accepted, not only the first', async () => {
        const client = await connect(5);
        const topic = `invalid/${'x'.repeat(60 - 'mqtt.0.invalid.'.length)}`;
        for (let i = 1; i <= 3; i++) {
            publish({ topic, qos: 1, messageId: i })(client.connection);
            await wait(50);
        }
        publish({ topic: `${topic}x`, qos: 1, messageId: 4 })(client.connection);
        await wait(50);
        assert.deepStrictEqual(
            client.of('puback').map(packet => packet.reasonCode),
            [0, 0, 0, 0x90],
        );
    });

    it('MQTT 3.1.1: the device stays connected, but the broker does not send an invalid topic', async () => {
        const client = await connect(4);
        publish({ topic: 'invalid/a#1', payload: 'old device', qos: 1, messageId: 1 })(client.connection);
        await wait(200);
        assert.strictEqual(client.isClosed(), false);
        assert.strictEqual(client.of('puback').length, 1);
        assert.ok(watcher.messages().includes('invalid/a_1=old device'), watcher.messages().join());
    });

    it('sendMessage2Client does not send a topic with a wildcard', async () => {
        const before = watcher.messages().length;
        broker.server.onMessage('invalid/+', 'v', false);
        broker.server.onMessage('invalid/send', 'v', false);
        await wait(100);
        assert.deepStrictEqual(watcher.messages().slice(before), ['invalid/send=v']);
    });

    it('MQTT 5: overlapping subscriptions with the same identifier give it once for each of them', async () => {
        const client = await connect(5);
        await client.subscribe('invalid/#', 0, {}, { subscriptionIdentifier: 5 });
        await client.subscribe('invalid/+', 0, {}, { subscriptionIdentifier: 5 });
        publish({ topic: 'invalid/twice' })(client.connection);
        broker.server.onMessage('invalid/twice', 'v', false);
        await wait(100);
        broker.server.onMessage('invalid/twice', 'v', true);
        await wait(100);
        const messages = client.of('publish');
        assert.ok(messages.length >= 2);
        for (const message of messages) {
            assert.deepStrictEqual(message.properties.subscriptionIdentifier, [5, 5]);
            assert.strictEqual(message.retain, false, 'a message that is forwarded is not a retained one');
        }
    });
});

describe('MQTT server protocol: WebSocket', function () {
    this.timeout(10000);
    const WebSocket = require('ws');
    let broker: Broker;

    before(async () => {
        broker = await startBroker(++port, { webSocket: true });
    });

    after(() => broker.stop());

    for (const [offered, expected] of [
        [['chat', 'mqtt'], 'mqtt'],
        [['mqttv3.1', 'mqtt'], 'mqtt'],
        [['mqttv3.1'], 'mqttv3.1'],
        [[], ''],
    ] as [string[], string][]) {
        it(`"${offered.join()}" is answered with "${expected}" (MQTT-6.0.0-4)`, async () => {
            const socket = new WebSocket(`ws://127.0.0.1:${port + 1}`, offered);
            await new Promise((resolve, reject) => {
                socket.on('open', resolve);
                socket.on('error', reject);
            });
            assert.strictEqual(socket.protocol, expected);
            socket.terminate();
        });
    }
});

describe('MQTT server protocol: properties of a message', function () {
    this.timeout(10000);
    let broker: Broker;
    let publisher: RawClient;

    const properties = {
        payloadFormatIndicator: true,
        contentType: 'application/json',
        responseTopic: 'answer/1',
        correlationData: Buffer.from([0, 255, 16]),
        userProperties: { unit: 'W', tag: ['a', 'b'] },
    };
    // the user properties of a received packet have no prototype
    const received = (packet: any): Record<string, any> => ({
        ...packet.properties,
        userProperties: { ...packet.properties?.userProperties },
    });

    const connect = (clientId: string, options?: Partial<RawClientOptions>): Promise<RawClient> =>
        broker.connect({ clientId, protocolVersion: 5, ...options });

    function publish(topic: string, options?: Record<string, any>): void {
        publisher.connection.publish({
            topic,
            payload: '{"a":1}',
            qos: 1,
            messageId: 5,
            retain: false,
            properties: { ...properties, topicAlias: 1 },
            ...options,
        });
    }

    before(async () => {
        broker = await startBroker(++port, { binaryTopics: 'properties/image' });
        publisher = await connect('propertiesPublisher');
    });

    after(() => broker.stop());

    it('reach a subscriber unaltered', async () => {
        const client = await connect('propertiesLive');
        const old = await broker.connect({ clientId: 'propertiesOld' });
        await client.subscribe('properties/#');
        await old.subscribe('properties/#');
        publish('properties/live');
        publish('properties/image', { payload: Buffer.from([1, 2, 255]) });
        await wait(200);
        assert.deepStrictEqual(client.of('publish').map(received), [properties, properties]);
        assert.deepStrictEqual(old.messages().length, 2);
        assert.strictEqual(old.of('publish')[0].properties, undefined, 'MQTT 3.1.1 has none');
    });

    it('reach a new subscriber and an offline client', async () => {
        const options = { clean: false, properties: { sessionExpiryInterval: 60 } };
        const offline = await connect('propertiesOffline', options);
        await offline.subscribe('properties/stored', 1);
        offline.close();
        await wait(50);
        publish('properties/stored', { retain: true });
        await wait(100);
        const resumed = await connect('propertiesOffline', options);
        const { replayMode } = broker.server;
        broker.server.replayMode = 'retained';
        const client = await connect('propertiesNew');
        await client.subscribe('properties/stored');
        await wait(300);
        broker.server.replayMode = replayMode;
        assert.deepStrictEqual(resumed.of('publish').map(received), [properties]);
        assert.deepStrictEqual(client.of('publish').map(received), [properties]);
    });

    it('a file reaches a new subscriber and an offline client too', async () => {
        const options = { clean: false, properties: { sessionExpiryInterval: 60 } };
        const offline = await connect('propertiesFile', options);
        await offline.subscribe('properties/image', 1);
        offline.close();
        await wait(50);
        const payload = Buffer.from([0, 200, 255]);
        publish('properties/image', { payload, retain: true });
        await wait(100);
        const resumed = await connect('propertiesFile', options);
        const { replayMode } = broker.server;
        broker.server.replayMode = 'retained';
        const client = await connect('propertiesNewFile');
        await client.subscribe('properties/image');
        await wait(300);
        broker.server.replayMode = replayMode;
        for (const receiver of [resumed, client]) {
            assert.deepStrictEqual(receiver.of('publish').map(received), [properties]);
            assert.deepStrictEqual(receiver.of('publish')[0].payload, payload);
        }
    });

    it('of a will are published with it', async () => {
        const client = await connect('propertiesWatcher');
        await client.subscribe('properties/will');
        const other = await connect('propertiesWill', {
            will: { topic: 'properties/will', payload: 'gone', qos: 0, retain: false, properties },
        });
        other.close();
        await wait(200);
        assert.deepStrictEqual(client.of('publish').map(received), [properties]);
    });

    it('do not belong to a later value from ioBroker', async () => {
        const client = await connect('propertiesChange');
        await client.subscribe('properties/change');
        publish('properties/change');
        await wait(100);
        const state = { val: 'x', ack: false, from: 'system.adapter.admin.0' };
        broker.server.onStateChange('mqtt.0.properties.change', state);
        await wait(100);
        assert.deepStrictEqual(
            client.of('publish').map(packet => packet.properties?.contentType),
            ['application/json', undefined],
        );
    });
});

describe('MQTT server protocol: what only MQTT 5 clients get', function () {
    this.timeout(10000);
    let broker: Broker;
    let watcher: RawClient;
    let messageId = 1;

    const connect = (
        clientId: string,
        protocolVersion: 4 | 5,
        options?: Partial<RawClientOptions>,
    ): Promise<RawClient> => broker.connect({ clientId, protocolVersion, ...options });

    const publish = (client: RawClient, topic: string, payload: string): void =>
        client.connection.publish({ topic, payload, qos: 1, messageId: messageId++, retain: false });

    before(async () => {
        broker = await startBroker(++port, { binaryTopics: 'only5/image' });
        watcher = await connect('only5Watcher', 4);
        await watcher.subscribe('will/#');
    });

    after(() => broker.stop());

    it('the own message, unless subscribed with "No Local"', async () => {
        const received: string[][] = [];
        for (const [version, options] of [
            [4, {}],
            [5, {}],
            [5, { nl: true }],
        ] as [4 | 5, any][]) {
            const client = await connect(`own${received.length}`, version);
            await client.subscribe('only5/own', 0, options);
            publish(client, 'only5/own', 'v');
            await wait(150);
            received.push(client.messages());
        }
        assert.deepStrictEqual(received, [[], ['only5/own=v'], []]);
    });

    it('the will of a connection that is taken over is published', async () => {
        const will = { topic: '', payload: 'offline', qos: 0, retain: false };
        const takeOver = async (
            name: string,
            version: 4 | 5,
            clean: boolean,
            willDelayInterval?: number,
        ): Promise<void> => {
            const properties = version === 5 ? { sessionExpiryInterval: 60 } : undefined;
            for (let i = 0; i < 2; i++) {
                const client = await connect(name, version, {
                    clean: i ? clean : false,
                    properties,
                    will: i
                        ? undefined
                        : {
                              ...will,
                              topic: `will/${name}`,
                              properties: version === 5 ? { willDelayInterval } : undefined,
                          },
                });
                await wait(20);
                publish(client, `will/${name}`, `online${i}`);
                await wait(100);
            }
        };
        await takeOver('old', 4, false);
        await takeOver('noDelay', 5, false, 0);
        await takeOver('delayResumed', 5, false, 30);
        await takeOver('delayClean', 5, true, 30);
        assert.deepStrictEqual(
            watcher.messages().filter(m => m.endsWith('=offline')),
            ['will/noDelay=offline', 'will/delayClean=offline'],
        );
        const noDelay = watcher.messages().filter(m => m.startsWith('will/noDelay'));
        assert.strictEqual(noDelay[noDelay.length - 1], 'will/noDelay=online1');
    });

    it('all messages that were published while the client was offline', async () => {
        const session = (version: 4 | 5): Promise<RawClient> =>
            connect(`only5Queue${version}`, version, {
                clean: false,
                properties: version === 5 ? { sessionExpiryInterval: 60 } : undefined,
            });
        for (const version of [4, 5] as const) {
            const client = await session(version);
            await client.subscribe('only5/queue', 1);
            await client.subscribe('only5/image', 1);
            client.close();
        }
        await wait(50);
        const change = (val: string): void =>
            broker.server.onStateChange('mqtt.0.only5.queue', {
                val,
                ack: false,
                from: 'system.adapter.admin.0',
            });
        publish(watcher, 'only5/queue', '1');
        await wait(50);
        change('io1');
        await wait(50);
        publish(watcher, 'only5/queue', '2');
        await wait(50);
        change('io2');
        publish(watcher, 'only5/image', 'image1');
        await wait(50);
        publish(watcher, 'only5/image', 'image2');
        await wait(50);
        const received: Record<number, string[]> = {};
        for (const version of [4, 5] as const) {
            const client = await session(version);
            await wait(900);
            received[version] = client.messages();
        }
        // a state of ioBroker and a file only have one current value
        assert.deepStrictEqual(received, {
            4: ['only5/queue=io2', 'only5/image=image2'],
            5: ['only5/queue=1', 'only5/queue=2', 'only5/queue=io2', 'only5/image=image2'],
        });
    });

    it('not more than 1000 stored messages, the oldest ones are dropped', async () => {
        const options = { clean: false, properties: { sessionExpiryInterval: 60 } };
        const client = await connect('only5Limit', 5, options);
        await client.subscribe('only5/limit', 1);
        client.close();
        await wait(50);
        const session = broker.server.persistentSessions.only5Limit;
        const store = (payload: string, qos = 1): void =>
            broker.server.queueForSession(session, {
                cmd: 'publish',
                published: true,
                topic: 'only5/limit',
                qos,
                ts: Date.now(),
                payload,
            });
        for (let i = 0; i < 1000; i++) {
            store(`${i}`);
        }
        const warnings: string[] = [];
        const { warn } = broker.adapter.log;
        broker.adapter.log.warn = (text: string) => warnings.push(text);
        publish(watcher, 'only5/limit', 'a');
        publish(watcher, 'only5/limit', 'b');
        await wait(100);
        assert.strictEqual(session._messages.length, 1000);
        assert.strictEqual(session._messages[0].payload, '2');

        // QoS 0 does not push out the others, only the newest one is kept
        store('zero1', 0);
        store('zero2', 0);
        assert.strictEqual(session._messages.length, 1001);
        assert.strictEqual(session._messages[0].payload, '2');

        // at most 10 MB
        const large = 'x'.repeat(3 * 1024 * 1024);
        for (let i = 0; i < 5; i++) {
            store(`${i}${large}`);
        }
        broker.adapter.log.warn = warn;
        assert.deepStrictEqual(
            session._messages.map((m: any) => m.payload.substring(0, 5)),
            ['zero2', '2xxxx', '3xxxx', '4xxxx'],
        );
        assert.strictEqual(warnings.length, 1);
    });

    it('the payload exactly as it was published', async () => {
        for (const version of [4, 5] as const) {
            const client = await connect(`only5Payload${version}`, version);
            await client.subscribe('only5/payload/#');
            publish(watcher, `only5/payload/${version}`, '1.0');
            publish(watcher, `only5/payload/${version}`, '{"val": 5, "ack": true}');
            await wait(100);
            assert.deepStrictEqual(
                client.of('publish').map(packet => packet.payload.toString()),
                version === 5 ? ['1.0', '{"val": 5, "ack": true}'] : ['1', '5'],
            );
            client.close();
        }
    });
});

// The database needs a moment, and a client can come or go just then (MQTT-4.5.0-1)
describe('MQTT server protocol: a connection ends or begins while a message is processed', function () {
    this.timeout(20000);
    let broker: Broker;
    let publisher: RawClient;
    let messageId = 1;

    const session = (clientId: string, version: 4 | 5, options?: Partial<RawClientOptions>): Promise<RawClient> =>
        broker.connect({
            clientId,
            protocolVersion: version,
            clean: false,
            properties: version === 5 ? { sessionExpiryInterval: 60 } : undefined,
            ...options,
        });

    const publish = (topic: string, payload: string, options?: Record<string, any>): void =>
        publisher.connection.publish({ topic, payload, qos: 1, messageId: messageId++, retain: false, ...options });

    /** Lets a function of the adapter take some time */
    function slow(name: string, ms: number): void {
        const original = broker.adapter[name].bind(broker.adapter);
        broker.adapter[name] = async (...args: any[]) => {
            await wait(ms);
            return original(...args);
        };
    }

    before(async () => {
        broker = await startBroker(++port, { sendInterval: 5, binaryTopics: 'meanwhile/file' });
        publisher = await broker.connect({ clientId: 'meanwhilePublisher', protocolVersion: 5 });
        slow('setForeignStateAsync', 40);
        slow('getForeignObject', 40);
        slow('getObjectAsync', 10);
    });

    after(() => broker.stop());

    for (const version of [4, 5] as const) {
        const name = version === 5 ? 'MQTT 5' : 'MQTT 3.1.1';

        for (const qos of [1, 2] as const) {
            it(`${name}, QoS ${qos}: the message arrives once`, async () => {
                const id = `meanwhile${version}${qos}`;
                const topic = `meanwhile/${version}/${qos}`;
                let client = await session(id, version);
                await client.subscribe(topic, qos);
                publish(topic, 'known', { qos: 0, messageId: undefined });
                await wait(300);
                publish(topic, 'client goes');
                await wait(20);
                client.close();
                await wait(100);
                client = await session(id, version);
                await wait(250);
                assert.deepStrictEqual(client.messages(), [`${topic}=client goes`]);

                client.close();
                await wait(50);
                publish(topic, 'client comes');
                await wait(20);
                client = await session(id, version);
                await wait(250);
                assert.deepStrictEqual(client.messages(), [`${topic}=client comes`]);
            });
        }

        it(`${name}: a value whose topic is looked up meanwhile arrives once`, async () => {
            for (const online of [false, true]) {
                const id = `meanwhile.0.lookup${version}${online}`;
                await broker.adapter.setForeignObjectAsync(id, { type: 'state', common: {}, native: {} });
                const old = await session(`lookup${version}${online}`, version);
                await old.subscribe('meanwhile/0/#', 1);
                if (!online) {
                    old.close();
                    await wait(50);
                }
                broker.server.onStateChange(id, { val: 1, ack: true, from: 'system.adapter.admin.0' });
                await wait(20);
                const client = await session(`lookup${version}${online}`, version);
                await wait(200);
                broker.server.onStateChange(id, { val: 2, ack: true, from: 'system.adapter.admin.0' });
                await wait(50);
                const topic = `meanwhile/0/lookup${version}${online}`;
                assert.deepStrictEqual(client.messages(), [`${topic}=1`, `${topic}=2`]);
                assert.deepStrictEqual(old.messages(), []);
            }
        });

        it(`${name}: an acknowledgement that comes before the repetition ends the exchange`, async () => {
            for (const qos of [1, 2] as const) {
                const topic = `meanwhile/${version}/ack${qos}`;
                let client = await session(`ack${version}${qos}`, version, { ack: false });
                await client.subscribe(topic, qos);
                publish(topic, 'v', { qos });
                publisher.connection.pubrel({ messageId: messageId - 1 });
                await wait(150);
                const { messageId: sent } = client.of('publish')[0];
                client.close();
                await wait(50);
                client = await session(`ack${version}${qos}`, version, {
                    ack: false,
                    afterConnect: connection => connection[qos === 1 ? 'puback' : 'pubrec']({ messageId: sent }),
                });
                await wait(20);
                if (qos === 2) {
                    client.connection.pubcomp({ messageId: sent });
                }
                await wait(200);
                assert.deepStrictEqual(
                    client.received.map(packet => packet.cmd),
                    qos === 1 ? ['connack'] : ['connack', 'pubrel'],
                );
                assert.strictEqual(broker.server.clients[`ack${version}${qos}`]._messages.length, 0);
            }
        });

        it(`${name}: a SUBSCRIBE of the old connection does not undo the UNSUBSCRIBE of the new one`, async () => {
            const topic = `meanwhile/${version}/undo`;
            const old = await session(`undo${version}`, version);
            void old.subscribe(topic, 1);
            await wait(5);
            const client = await session(`undo${version}`, version);
            client.connection.unsubscribe({ messageId: 1, unsubscriptions: [topic] });
            await wait(100);
            publish(topic, 'v');
            await wait(150);
            assert.deepStrictEqual(client.messages(), []);
        });
    }

    it('MQTT 5: an own message is stored when the client says goodbye right after it', async () => {
        let client = await session('goodbye', 5);
        await client.subscribe('meanwhile/goodbye', 1);
        const own = { topic: 'meanwhile/goodbye', payload: 'v', qos: 1, messageId: 1, retain: false };
        client.connection.publish(own);
        client.connection.disconnect({ reasonCode: 0 });
        await wait(200);
        client = await session('goodbye', 5);
        await wait(200);
        assert.deepStrictEqual(client.messages(), ['meanwhile/goodbye=v']);
    });

    it('MQTT 3.1.1: a device with a bad connection does not get all old values of a topic', async () => {
        const root = 'meanwhile/bad';
        let client = await session('bad', 4);
        await client.subscribe(`${root}/#`, 1);
        client.close();
        await wait(50);
        for (let i = 0; i < 30; i++) {
            publish(`${root}/${i}`, 'v');
        }
        await wait(300);
        client = await session('bad', 4);
        for (const val of ['1', '2', '3']) {
            publish(`${root}/cmd`, val);
        }
        await wait(150);
        client.close();
        assert.ok(!client.messages().some(m => m.startsWith(`${root}/cmd`)), 'the stored messages come first');
        await wait(50);
        client = await session('bad', 4);
        await wait(400);
        assert.deepStrictEqual(
            client.messages().filter(m => m.startsWith(`${root}/cmd`)),
            [`${root}/cmd=3`],
        );
    });

    it('files of one topic that follow each other quickly all arrive', async () => {
        const client = await session('files', 5);
        await client.subscribe('meanwhile/file', 1);
        publish('meanwhile/file', 'first');
        await wait(200);
        for (const content of ['a', 'b', 'c']) {
            publish('meanwhile/file', content);
        }
        await wait(200);
        assert.deepStrictEqual(
            client.messages(),
            ['first', 'a', 'b', 'c'].map(content => `meanwhile/file=${content}`),
        );
    });
});

describe('MQTT server protocol: a state change that comes back from the database', function () {
    this.timeout(10000);

    for (const config of [
        { onchange: true },
        { onchange: true, extraSet: true },
        { onchange: false },
        { onchange: false, sendAckToo: true },
    ]) {
        it(`does not change or repeat a message (${JSON.stringify(config)})`, async () => {
            const broker = await startBroker(++port, config);
            const { adapter, server } = broker;
            // like main.ts and js-controller do it
            const write = adapter.setForeignStateAsync.bind(adapter);
            adapter.setForeignStateAsync = async (id: string, state: ioBroker.State) => {
                await write(id, state);
                setTimeout(() => {
                    if (!('sendAckToo' in config) && state.ack) {
                        return;
                    }
                    const before = server.states[id];
                    server.states[id] = { ...state, from: 'system.adapter.mqtt.0' };
                    if (!config.onchange || before?.val !== state.val || before?.ack !== state.ack) {
                        server.onStateChange(id, server.states[id]);
                    }
                }, 10);
            };
            const topic = config.extraSet ? 'back/a/set' : 'back/a';
            const [a, b] = await Promise.all(
                ['backA', 'backB'].map(clientId => broker.connect({ clientId, protocolVersion: 5 })),
            );
            await a.subscribe(topic, 1, { nl: true, rap: true });
            await b.subscribe(topic, 1, { nl: true, rap: true });
            const publish = (client: RawClient, payload: string, qos: 0 | 1, retain: boolean): void =>
                client.connection.publish({
                    topic,
                    payload,
                    qos,
                    retain,
                    messageId: qos ? Number(payload) : undefined,
                    properties: { correlationData: Buffer.from(payload) },
                });
            publish(a, '1', 1, false);
            publish(a, '2', 0, true);
            publish(b, '3', 1, false);
            await wait(150);
            const received = (client: RawClient): any[] =>
                client
                    .of('publish')
                    .map(p => [p.payload.toString(), p.properties.correlationData.toString(), p.qos, p.retain]);
            assert.deepStrictEqual(received(b), [
                ['1', '1', 1, false],
                ['2', '2', 0, true],
            ]);
            assert.deepStrictEqual(received(a), [['3', '3', 1, false]]);
            await broker.stop();
        });
    }
});

// Devices and apps in use can rely on it, so it stays although a MQTT 3.1.1 client else gets no own messages
describe('MQTT server protocol: own messages of a MQTT 3.1.1 client', function () {
    this.timeout(10000);

    for (const { config, expected } of [
        { config: { onchange: true, sendAckToo: true }, expected: [] },
        { config: { onchange: false, sendAckToo: false }, expected: [] },
        // every published state, but not the excluded one
        { config: { onchange: false, sendAckToo: true }, expected: ['own/a=1', 'own/a=1'] },
    ]) {
        it(`${JSON.stringify(config)}: ${expected.length ? 'come back once' : 'do not come back'}`, async () => {
            const broker = await startBroker(++port, { ...config, publish: 'mqtt.0.*, !mqtt.0.own.hidden' });
            const [a, b] = await Promise.all(['ownA', 'ownB'].map(clientId => broker.connect({ clientId })));
            await a.subscribe('own/#', 1);
            await b.subscribe('own/#', 1);
            for (const [index, topic] of ['own/a', 'own/a', 'own/hidden'].entries()) {
                a.connection.publish({ topic, payload: '1', qos: 1, messageId: index + 1, retain: false });
            }
            await wait(100);
            assert.deepStrictEqual(a.messages(), expected);
            assert.deepStrictEqual(b.messages(), ['own/a=1', 'own/a=1', 'own/hidden=1']);
            await broker.stop();
        });
    }

    it('an offline client gets every published state, also with QoS 0 and with the value of ioBroker', async () => {
        for (const sendAckToo of [false, true]) {
            const broker = await startBroker(++port, {
                onchange: false,
                sendAckToo,
                publish: 'mqtt.0.*',
                binaryTopics: 'own/file',
                sendInterval: 5,
            });
            const publisher = await broker.connect({ clientId: 'ownPublisher' });
            const client = await broker.connect({ clientId: 'ownOffline', clean: false });
            await client.subscribe('own/#', 1);
            client.close();
            await wait(50);
            publisher.connection.publish({ topic: 'own/a', payload: '1.0', qos: 0, retain: false });
            publisher.connection.publish({ topic: 'own/b', payload: '1.0', qos: 1, messageId: 1, retain: false });
            publisher.connection.publish({ topic: 'own/file', payload: 'f', qos: 1, messageId: 2, retain: false });
            await wait(50);
            const again = await broker.connect({ clientId: 'ownOffline', clean: false });
            await wait(150);
            assert.deepStrictEqual(
                again.messages().sort(),
                sendAckToo ? ['own/a=1', 'own/b=1', 'own/file=f'] : ['own/b=1.0', 'own/file=f'],
            );
            await broker.stop();
        }
    });

    it('a state sent with "sendState2Client" arrives, also one that a client published', async () => {
        const broker = await startBroker(++port);
        const client = await broker.connect({ clientId: 'ownSent' });
        await client.subscribe('own/#', 1);
        client.connection.publish({ topic: 'own/sent', payload: '5', qos: 0, retain: false });
        await wait(100);
        broker.server.sendState('mqtt.0.own.sent', { val: 5, ack: true, from: 'system.adapter.mqtt.0' });
        await wait(100);
        assert.deepStrictEqual(client.messages(), ['own/sent=5']);
        await broker.stop();
    });
});

describe('MQTT server protocol: the instance stops', function () {
    this.timeout(10000);

    it('a delayed will is not published, and no connection stays open', async () => {
        const broker = await startBroker(++port);
        const { server } = broker;
        const will = { topic: 'stop/will', payload: 'offline', qos: 0, retain: false };
        await broker.connect({
            clientId: 'stopWill',
            protocolVersion: 5,
            properties: { sessionExpiryInterval: 60 },
            will: { ...will, properties: { willDelayInterval: 30 } },
        });
        await broker.connect({
            clientId: 'stopWillNow',
            protocolVersion: 5,
            will: { ...will, topic: 'stop/now', properties: { willDelayInterval: 30 } },
        });
        // this one does not read any more and was taken over
        const stuck = await broker.connect({ clientId: 'stopStuck' });
        stuck.connection.stream.pause();
        const connection = server.clients.stopStuck;
        for (let i = 0; i < 100; i++) {
            connection.publish({ topic: 'stuck', payload: 'x'.repeat(200000), qos: 0, retain: false });
        }
        await broker.connect({ clientId: 'stopStuck' });
        await wait(50);
        assert.strictEqual(connection.stream.destroyed, false);

        await new Promise<void>(resolve => server.destroy(() => resolve()));
        assert.strictEqual(connection.stream.destroyed, true);
        await wait(100);
        assert.strictEqual(server.states['mqtt.0.stop.will']?.val, undefined);
        // its session ended with the connection, so the will is due (MQTT-5.0 3.1.3.2.2)
        assert.strictEqual(server.states['mqtt.0.stop.now']?.val, 'offline');
    });
});

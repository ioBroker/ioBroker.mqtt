import assert from 'node:assert';
import Adapter from './lib/adapterSim';
import SimulatedServer from './lib/mqttServer';
import ClientEmitter from './lib/mqttClient';

// The compiled adapter under test (build/) ships no type declarations, so load it untyped.
const Client = require('../build/lib/MQTTClient').default;

let port = 1883;

describe('MQTT client', function () {
    let adapter: Adapter;
    let simulatedServer: SimulatedServer;
    let client: any;
    const states: Record<string, ioBroker.State> = {};
    this.timeout(3000);

    before('MQTT client: Start MQTT simulatedServer', done => {
        adapter = new Adapter({
            port: ++port,
            url: '127.0.0.1',
            onchange: true,
            clientId: 'testAdapter',
            binaryTopics: 'binimg',
        });
        simulatedServer = new SimulatedServer({ port, dontSend: true });
        client = new Client(adapter, states);
        done();
    });

    it('MQTT client: Check if connected to MQTT broker', done => {
        setTimeout(async () => {
            const data = await adapter.getStateAsync('info.connection');
            assert.ok(data);
            assert.strictEqual(data.val, true);
            done();
        }, 200);
    });

    it('MQTT client: New topic with {val:null} payload should get type "mixed"', done => {
        const topic = 'clientTypetestNull';
        // A separate MQTT client publishes to the simulated broker;
        // the broker forwards it to the ioBroker client adapter under test.
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, JSON.stringify({ val: null }));
                    setTimeout(async () => {
                        const obj = await adapter.getForeignObjectAsync(`mqtt.0.${topic}`);
                        assert.ok(obj);
                        assert.strictEqual((obj as ioBroker.StateObject).common.type, 'mixed');
                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'clientTypeTestPublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: Existing numeric topic should keep type "number" after repeated JSON state publish', done => {
        const topic = 'clientTypetestNumber';
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    // First publish: creates topic with type 'number'
                    publisher.publish(topic, JSON.stringify({ val: 42 }));
                    setTimeout(() => {
                        // Second publish: must not flip type to 'object'/'mixed'
                        publisher.publish(topic, JSON.stringify({ val: 7 }));
                        setTimeout(async () => {
                            const obj = await adapter.getForeignObjectAsync(`mqtt.0.${topic}`);
                            assert.ok(obj);
                            assert.strictEqual((obj as ioBroker.StateObject).common.type, 'number');
                            // "variable" is not an ioBroker state role; "state" is the generic one
                            assert.strictEqual((obj as ioBroker.StateObject).common.role, 'state');
                            publisher.destroy();
                            done();
                        }, 500);
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'clientTypeTestNumberPublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: onchange=true processes multiple primitive changes on same topic', done => {
        const topic = 'clientOnchangePrimitive';
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, 'true');
                    setTimeout(async () => {
                        const firstState = await adapter.getForeignStateAsync(`mqtt.0.${topic}`);
                        assert.ok(firstState);
                        assert.strictEqual(firstState.val, true);

                        publisher.publish(topic, 'false');
                        setTimeout(async () => {
                            const secondState = await adapter.getForeignStateAsync(`mqtt.0.${topic}`);
                            assert.ok(secondState);
                            assert.strictEqual(secondState.val, false);

                            publisher.destroy();
                            done();
                        }, 500);
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'clientOnchangePrimitivePublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: a topic of a published state with "#" in the ID is written back to that state', done => {
        // The Shelly adapter creates IDs like "shelly.0.SHCB-1#3494546B9BEC#1"; "#" is a wildcard
        // in MQTT, so it is published as "_" and cannot be restored from the topic.
        const shellyId = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
        const topic = 'shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch';
        const wrongId = 'mqtt.0.shelly.0.SHCB-1_3494546B9BEC_1.lights.Switch';

        // this state is published by the adapter (main.ts pre-loads the "publish" pattern into `states`)
        states[shellyId] = { val: false, ack: true } as ioBroker.State;
        void adapter.setForeignObjectAsync(shellyId, {
            type: 'state',
            common: { name: 'Switch', type: 'boolean', read: true, write: true, role: 'switch' },
            native: {},
        });

        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, 'true');
                    setTimeout(async () => {
                        const st = await adapter.getForeignStateAsync(shellyId);
                        assert.ok(st, 'the value must be written back to the original state');
                        assert.strictEqual(st.val, true);

                        const created = await adapter.getForeignObjectAsync(wrongId);
                        assert.strictEqual(created, undefined, 'no state may be created in the own namespace');

                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyIdPublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: Binary topic payload is stored as a file and the state holds the URL', done => {
        const topic = 'binimg';
        // raw bytes that are NOT valid UTF-8 text (would be corrupted by a normal string state)
        const payload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x10, 0x89, 0x50]);
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, payload);
                    setTimeout(async () => {
                        // the exact raw bytes are stored as a file
                        const stored = (adapter as any).getStoredFile('mqtt.0', topic) as Buffer | undefined;
                        assert.ok(stored, 'binary payload should be stored as a file');
                        assert.strictEqual(Buffer.compare(stored, payload), 0, 'stored bytes must match the payload');

                        // the object is a url string state marked as binary
                        const obj = (await adapter.getForeignObjectAsync(`mqtt.0.${topic}`)) as ioBroker.StateObject;
                        assert.ok(obj);
                        assert.strictEqual(obj.common.type, 'string');
                        assert.strictEqual(obj.common.role, 'text.url');
                        assert.strictEqual((obj.native as any).binary, true);
                        assert.strictEqual((obj.native as any).file, topic);

                        // the state value points to the stored file
                        const st = await adapter.getForeignStateAsync(`mqtt.0.${topic}`);
                        assert.ok(st);
                        assert.strictEqual(st.val, `/files/mqtt.0/${topic}`);

                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'binaryTestPublisher', subscribe: false },
        );
    }).timeout(3000);

    after('MQTT simulatedServer: Stop MQTT simulatedServer', done => {
        simulatedServer.stop(done);
        client.destroy();
    });
});

// Commands are the main use case of the client mode: the remote side publishes "<topic>/set"
// (extraSet) and the value must arrive at the original state with ack=false, so the device
// adapter (here: Shelly) acts on it.
describe('MQTT client with extraSet (commands)', function () {
    let adapter: Adapter;
    let simulatedServer: SimulatedServer;
    let client: any;
    const states: Record<string, ioBroker.State> = {};
    this.timeout(5000);

    const shellyId = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
    const topic = 'shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch';
    const wrongId = 'mqtt.0.shelly.0.SHCB-1_3494546B9BEC_1.lights.Switch';

    before('MQTT client (extraSet): Start MQTT simulatedServer', done => {
        adapter = new Adapter({
            port: ++port,
            url: '127.0.0.1',
            onchange: true,
            extraSet: true,
            clientId: 'testAdapterExtraSet',
        });
        simulatedServer = new SimulatedServer({ port, dontSend: true });

        // this state is published by the adapter (main.ts pre-loads the "publish" pattern into `states`)
        states[shellyId] = { val: false, ack: true } as ioBroker.State;
        void adapter.setForeignObjectAsync(shellyId, {
            type: 'state',
            common: { name: 'Switch', type: 'boolean', read: true, write: true, role: 'switch' },
            native: {},
        });

        client = new Client(adapter, states);
        done();
    });

    it('MQTT client: a command for a state with "#" in the ID reaches that state with ack=false', done => {
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(`${topic}/set`, 'true');
                    setTimeout(async () => {
                        const st = await adapter.getForeignStateAsync(shellyId);
                        assert.ok(st, 'the command must reach the original state');
                        assert.strictEqual(st.val, true);
                        assert.strictEqual(st.ack, false, 'a command must not be acknowledged');

                        const created = await adapter.getForeignObjectAsync(wrongId);
                        assert.strictEqual(created, undefined, 'no state may be created in the own namespace');

                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyCommandPublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: a second command on the same topic is processed again (onchange=true)', done => {
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(`${topic}/set`, 'false');
                    setTimeout(async () => {
                        const st = await adapter.getForeignStateAsync(shellyId);
                        assert.ok(st);
                        assert.strictEqual(st.val, false);
                        assert.strictEqual(st.ack, false);

                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyCommandPublisher2', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: an acknowledged value on the plain topic keeps ack=true', done => {
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, 'true');
                    setTimeout(async () => {
                        const st = await adapter.getForeignStateAsync(shellyId);
                        assert.ok(st);
                        assert.strictEqual(st.val, true);
                        assert.strictEqual(st.ack, true, 'a value without "/set" is a status, not a command');

                        publisher.destroy();
                        done();
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyStatusPublisher', subscribe: false },
        );
    }).timeout(3000);

    it('MQTT client: a deleted state and a value of null go out as an empty payload (#499)', () => {
        const sent: string[] = [];
        const publish = client.client.publish;
        client.client.publish = (_topic: string, message: string, _options: any, cb?: () => void): void => {
            sent.push(message);
            cb?.();
        };
        try {
            client.publishMessage(topic, null);
            client.publishMessage(topic, { val: null, ack: true });
            client.publishMessage(topic, { val: 0, ack: true });
        } finally {
            client.client.publish = publish;
        }
        assert.deepStrictEqual(sent, ['', '', '0']);
    });

    after('MQTT client (extraSet): Stop MQTT simulatedServer', done => {
        simulatedServer.stop(done);
        client.destroy();
    });
});

// An installation that already ran a version with the ID → topic → ID bug carries a leftover
// state in the adapter's own namespace ("mqtt.0.shelly.0.SHCB-1_3494546B9BEC_1.lights.Switch").
// That leftover is published on start as well and would claim the topic in the `topic2id` cache
// before any message arrives (the cache is filled first-wins), so the fallback resolution has to
// correct an already cached mapping, not only fill an empty one.
describe('MQTT client with a leftover state from the old ID conversion', function () {
    let adapter: Adapter;
    let simulatedServer: SimulatedServer;
    let client: any;
    const states: Record<string, ioBroker.State> = {};
    this.timeout(10000);

    const shellyId = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
    const topic = 'shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch';
    const leftoverId = 'mqtt.0.shelly.0.SHCB-1_3494546B9BEC_1.lights.Switch';

    before('MQTT client (leftover): Start MQTT simulatedServer', async () => {
        adapter = new Adapter({
            port: ++port,
            url: '127.0.0.1',
            onchange: false,
            clientId: 'testAdapterLeftover',
            publishAllOnStart: true,
        });
        simulatedServer = new SimulatedServer({ port, dontSend: true });

        // the leftover object as the buggy version created it, including its stored topic
        await adapter.setForeignObjectAsync(leftoverId, {
            type: 'state',
            common: { name: topic, type: 'mixed', read: true, write: true, role: 'variable' },
            native: { topic },
        });
        await adapter.setForeignObjectAsync(shellyId, {
            type: 'state',
            common: { name: 'Switch', type: 'boolean', read: true, write: true, role: 'switch' },
            native: {},
        });

        // main.ts reads the own namespace first and the "publish" pattern afterwards, so the
        // leftover is published before the real state
        states[leftoverId] = { val: false, ack: true } as ioBroker.State;
        states[shellyId] = { val: false, ack: true } as ioBroker.State;

        client = new Client(adapter, states);

        // let the client connect, subscribe and run publishAllStates
        await new Promise<void>(resolve => setTimeout(resolve, 1500));
    });

    it('MQTT client: the leftover state must not win the topic over the real one', done => {
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, 'true');
                    setTimeout(async () => {
                        const real = await adapter.getForeignStateAsync(shellyId);
                        const leftover = await adapter.getForeignStateAsync(leftoverId);
                        // destroy before asserting, so a failure does not leave the publisher
                        // reconnecting into the following suites
                        publisher.destroy();
                        try {
                            assert.ok(real, 'the value must be written back to the original state');
                            assert.strictEqual(real.val, true);
                            assert.notStrictEqual(
                                leftover?.val,
                                true,
                                'the value must not be written into the leftover state',
                            );
                            done();
                        } catch (e) {
                            done(e);
                        }
                    }, 600);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'leftoverPublisher', subscribe: false },
        );
    }).timeout(4000);

    after('MQTT client (leftover): Stop MQTT simulatedServer', done => {
        simulatedServer.stop(done);
        client.destroy();
    });
});

// The adapter as a MQTT 5 client. The protocol level is configurable; everything the adapter does
// (subscribe, store, publish back) has to keep working on it.
describe('MQTT client speaking MQTT 5', function () {
    let adapter: Adapter;
    let simulatedServer: SimulatedServer;
    let client: any;
    const states: Record<string, ioBroker.State> = {};
    this.timeout(10000);

    before('MQTT client (v5): Start MQTT simulatedServer', done => {
        adapter = new Adapter({
            port: ++port,
            url: '127.0.0.1',
            onchange: true,
            clientId: 'testAdapterV5',
            protocolVersion: 5,
        });
        simulatedServer = new SimulatedServer({ port, dontSend: true });
        client = new Client(adapter, states);
        done();
    });

    it('MQTT client: connects to the broker with MQTT 5', done => {
        setTimeout(async () => {
            const data = await adapter.getStateAsync('info.connection');
            assert.ok(data, 'the connection state must exist');
            assert.strictEqual(data.val, true, 'the adapter must be connected using MQTT 5');
            done();
        }, 400);
    }).timeout(3000);

    it('MQTT client: a message received over MQTT 5 is stored', done => {
        const topic = 'v5client/value';
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish(topic, '42');
                    setTimeout(async () => {
                        const state = await adapter.getForeignStateAsync('mqtt.0.v5client.value');
                        publisher.destroy();
                        try {
                            assert.ok(state, 'the value must be stored');
                            assert.strictEqual(state.val, 42);
                            assert.strictEqual(state.ack, true);
                            done();
                        } catch (e) {
                            done(e);
                        }
                    }, 600);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'v5Publisher', subscribe: false },
        );
    }).timeout(4000);

    after('MQTT client (v5): Stop MQTT simulatedServer', done => {
        simulatedServer.stop(done);
        client.destroy();
    });
});

// A broker that refuses the login once (CONNACK "Not authorized"), e.g. while it is still starting:
// the client has to retry after a longer pause and stay connected afterwards (#703)
describe('MQTT client: login refused once', function () {
    let adapter: Adapter;
    let simulatedServer: SimulatedServer;
    let client: any;
    const errors: string[] = [];
    this.timeout(10000);

    before('MQTT client (refused): Start MQTT simulatedServer', done => {
        adapter = new Adapter({
            port: ++port,
            url: '127.0.0.1',
            clientId: 'testAdapterRefused',
            reconnectPeriod: 1,
        });
        adapter.log.error = (text: string): void => {
            errors.push(text);
        };
        simulatedServer = new SimulatedServer({ port, dontSend: true, refuseConnects: 1 });
        client = new Client(adapter, {});
        // 60 seconds in real life, shortened for the test
        client.authErrorReconnectPeriod = 1500;
        done();
    });

    it('MQTT client: waits longer before the next attempt after a refused login', done => {
        setTimeout(async () => {
            const data = await adapter.getStateAsync('info.connection');
            try {
                assert.notStrictEqual(data?.val, true, 'the first login was refused');
                assert.ok(
                    errors.some(text => /Not authorized/i.test(text)),
                    `the refused login must be logged: ${JSON.stringify(errors)}`,
                );
                assert.strictEqual(client.client.options.reconnectPeriod, 1500);
                done();
            } catch (e) {
                done(e);
            }
        }, 500);
    });

    it('MQTT client: is connected after the broker accepts the login', done => {
        setTimeout(async () => {
            const data = await adapter.getStateAsync('info.connection');
            try {
                assert.ok(data, 'the connection state must exist');
                assert.strictEqual(data.val, true, 'the client must reconnect after the refused login');
                assert.strictEqual(client.client.options.reconnectPeriod, 1000, 'back to the configured period');
                done();
            } catch (e) {
                done(e);
            }
        }, 2500);
    });

    after('MQTT client (refused): Stop MQTT simulatedServer', done => {
        simulatedServer.stop(done);
        client.destroy();
    });
});

// A broker that cannot be reached: the client retries every second, but the error is logged once
// as error (then at debug level), and closing the instance is not reported as an error (#341).
describe('MQTT client: connection errors', function () {
    let adapter: Adapter;
    let client: any;
    const errors: string[] = [];
    const debugs: string[] = [];
    this.timeout(10000);

    before('MQTT client (errors): start a client without broker', done => {
        adapter = new Adapter({
            port: ++port, // nothing listens on this port
            url: '127.0.0.1',
            clientId: 'testAdapterNoBroker',
            reconnectPeriod: 1,
        });
        adapter.log.error = (text: string): void => {
            errors.push(text);
        };
        adapter.log.debug = (text: string): void => {
            debugs.push(text);
        };
        client = new Client(adapter, {});
        setTimeout(done, 3500);
    });

    it('logs the same connection error only once as error', () => {
        const connectionErrors = errors.filter(text => text.startsWith('Client error'));
        assert.strictEqual(connectionErrors.length, 1, JSON.stringify(errors));
        assert.match(connectionErrors[0], /ECONNREFUSED/);
        assert.ok(
            debugs.filter(text => text.startsWith('Client error')).length >= 1,
            'the repeated errors are logged at debug level',
        );
    });

    it('does not log errors while the instance stops', done => {
        errors.length = 0;
        client.destroy();
        setTimeout(() => {
            assert.deepStrictEqual(errors, []);
            done();
        }, 1500);
    });
});

// "Do not subscribe" (#319): the client only publishes and receives nothing of the broker. The broker is
// the adapter in server mode, because the simulated broker forwards every message to every client.
describe('MQTT client: do not subscribe', function () {
    const Server = require('../build/lib/MQTTServer').default;
    let brokerAdapter: Adapter;
    let broker: any;
    let adapter: Adapter;
    let client: any;
    this.timeout(5000);

    before('MQTT client (no subscriptions): start broker and client', done => {
        brokerAdapter = new Adapter({ port: ++port, defaultQoS: 0, onchange: true });
        broker = new Server(brokerAdapter, {});
        adapter = new Adapter({
            port,
            url: '127.0.0.1',
            clientId: 'testAdapterNoSubscriptions',
            noSubscriptions: true,
        });
        client = new Client(adapter, {});
        setTimeout(done, 800);
    });

    after(done => {
        client.destroy();
        broker.destroy(done);
    });

    it('receives nothing although the pattern field is empty (= all topics)', done => {
        const publisher = new ClientEmitter(
            isConnected => {
                if (isConnected) {
                    publisher.publish('nosub/value', '42');
                    setTimeout(async () => {
                        // the broker got it ...
                        assert.strictEqual((await brokerAdapter.getStateAsync('nosub.value'))?.val, 42);
                        // ... the client adapter did not
                        assert.strictEqual(await adapter.getForeignObjectAsync('mqtt.0.nosub.value'), undefined);
                        assert.strictEqual((await adapter.getStateAsync('info.connection'))?.val, true);
                        publisher.destroy();
                        done();
                    }, 700);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'noSubscriptionsPublisher', subscribe: false },
        );
    });
});

// Client mode details: subscription QoS, "publish all states on start" with a state without object,
// persistent session with MQTT 5, no process-wide error handler. The broker is the adapter in server
// mode, so the test can look at what it received.
describe('MQTT client: subscription QoS, publish on start, MQTT 5 session', function () {
    const Server = require('../build/lib/MQTTServer').default;
    let brokerAdapter: Adapter;
    let broker: any;
    let brokerPort: number;
    this.timeout(8000);

    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    before('MQTT client (details): start broker', done => {
        brokerPort = ++port;
        brokerAdapter = new Adapter({ port: brokerPort, defaultQoS: 0, onchange: true });
        broker = new Server(brokerAdapter, {});
        setTimeout(done, 300);
    });

    after(done => {
        broker.destroy(done);
    });

    it('subscribes with the configured default QoS', async () => {
        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'clientQos1',
            patterns: 'qos/#',
            defaultQoS: 1,
        });
        const client = new Client(adapter, {});
        await delay(800);
        // the broker keeps one entry per filter and one for the same filter with its own namespace
        const subs: { qos: number }[] = Object.values(broker.clients.clientQos1._subs);
        client.destroy();
        assert.ok(subs.length > 0, 'the client must have subscribed');
        assert.deepStrictEqual(
            subs.map(sub => sub.qos),
            subs.map(() => 1),
            'before, every subscription was made with QoS 0',
        );
    });

    it('"publish all states on start" goes on after a state without object', async () => {
        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'clientAllOnStart',
            patterns: 'nothing/here',
            publishAllOnStart: true,
        });
        await adapter.setForeignObjectAsync('mqtt.0.allstart.present', {
            _id: 'mqtt.0.allstart.present',
            type: 'state',
            common: { name: 'present', type: 'number', role: 'value', read: true, write: true },
            native: {},
        });
        // the first state has no object, so its topic cannot be resolved
        const states: Record<string, ioBroker.State> = {
            'mqtt.0.allstart.missing': { val: 1, ack: true, ts: Date.now(), lc: Date.now(), from: 'test', q: 0 },
            'mqtt.0.allstart.present': { val: 7, ack: true, ts: Date.now(), lc: Date.now(), from: 'test', q: 0 },
        };
        const client = new Client(adapter, states);
        await delay(1200);
        client.destroy();
        assert.strictEqual((await brokerAdapter.getStateAsync('allstart.present'))?.val, 7);
    });

    it('MQTT 5: a persistent session asks the broker to keep it', async () => {
        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'clientV5Persistent',
            patterns: 'v5p/#',
            protocolVersion: 5,
            persistent: true,
        });
        const client = new Client(adapter, {});
        await delay(800);
        const interval = broker.clients.clientV5Persistent?._sessionExpiryInterval;
        client.destroy();
        assert.strictEqual(interval, 0xffffffff, 'without the interval MQTT 5 ends the session with the connection');
    });

    it('does not install a process-wide "uncaughtException" handler', async () => {
        const before = process.listenerCount('uncaughtException');
        const adapter = new Adapter({ port: brokerPort, url: '127.0.0.1', clientId: 'clientNoHandler' });
        const client = new Client(adapter, {});
        await delay(300);
        const after = process.listenerCount('uncaughtException');
        client.destroy();
        assert.strictEqual(after, before);
    });
});

// A broker that requires a client certificate (mosquitto "require_certificate true"): the client
// presents the certificate selected in the instance settings, and without one the broker refuses it
// and the log says which setting helps (#202)
describe('MQTT client: client certificate (#202)', function () {
    const tls = require('node:tls');
    const { execFileSync } = require('node:child_process');
    const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');
    const Connection = require('../build/lib/MqttConnection').default;
    this.timeout(15000);

    let certDir = '';
    let broker: any;
    let brokerPort: number;
    let clientCert = '';
    let clientKey = '';
    const peers: string[] = [];
    let client: any;

    /**
     * Creates a self-signed certificate with openssl.
     *
     * @param name file name and common name
     * @returns certificate and key in PEM
     */
    function selfSigned(name: string): { cert: string; key: string } {
        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-days',
                '1',
                '-subj',
                `/CN=${name}`,
                '-keyout',
                join(certDir, `${name}.key`),
                '-out',
                join(certDir, `${name}.pem`),
            ],
            { stdio: 'ignore' },
        );
        return {
            cert: readFileSync(join(certDir, `${name}.pem`), 'utf8'),
            key: readFileSync(join(certDir, `${name}.key`), 'utf8'),
        };
    }

    before(function (done) {
        let server: { cert: string; key: string };
        try {
            certDir = mkdtempSync(join(tmpdir(), 'mqtt-client-cert-'));
            server = selfSigned('localhost');
            ({ cert: clientCert, key: clientKey } = selfSigned('iobroker-client'));
        } catch {
            this.skip();
        }
        brokerPort = ++port;
        // trusts only the certificate of the client and refuses connections without one
        broker = tls.createServer(
            { cert: server!.cert, key: server!.key, ca: [clientCert], requestCert: true, rejectUnauthorized: true },
            (socket: any) => {
                peers.push(socket.getPeerCertificate()?.subject?.CN);
                socket.on('error', () => {});
                const connection = new Connection(socket);
                connection.on('error', () => {});
                connection.on('connect', () => connection.connack({ returnCode: 0 }));
                connection.on('subscribe', (packet: any) =>
                    connection.suback({ messageId: packet.messageId, granted: packet.subscriptions.map(() => 0) }),
                );
                connection.on('pingreq', () => connection.pingresp());
            },
        );
        broker.on('tlsClientError', () => {});
        broker.listen(brokerPort, '127.0.0.1', () => done());
    });

    afterEach(() => {
        client?.destroy();
        client = null;
    });

    after(done => {
        if (certDir) {
            rmSync(certDir, { recursive: true, force: true });
        }
        broker ? broker.close(() => done()) : done();
    });

    it('presents the selected client certificate to the broker', async () => {
        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'certClient',
            ssl: true,
            // the broker has a self-signed certificate
            rejectUnauthorized: false,
            certPublic: 'iobroker-client',
            certificates: { cert: clientCert, key: clientKey },
        });
        client = new Client(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 1000));
        assert.strictEqual((await adapter.getStateAsync('info.connection'))?.val, true);
        assert.ok(
            peers.includes('iobroker-client'),
            `the broker must see the client certificate: ${JSON.stringify(peers)}`,
        );
    });

    it('without client certificate the broker refuses it and the log names the setting', async () => {
        const errors: string[] = [];
        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'noCertClient',
            ssl: true,
            rejectUnauthorized: false,
            reconnectPeriod: 60,
        });
        adapter.log.error = (text: string): void => {
            errors.push(text);
        };
        client = new Client(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 1000));
        assert.notStrictEqual((await adapter.getStateAsync('info.connection'))?.val, true);
        assert.ok(
            errors.some(text => text.includes('client certificate')),
            `the error must name the client certificate: ${JSON.stringify(errors)}`,
        );
    });
});

// "Send all states again every (s)": the states go to the broker again although they did not change (#371)
describe('MQTT client: send all states again periodically (#371)', function () {
    let simulatedServer: SimulatedServer | null = null;
    let client: any;
    let observer: any;
    this.timeout(10000);

    afterEach(done => {
        observer?.destroy();
        client?.destroy();
        observer = client = null;
        simulatedServer ? simulatedServer.stop(done) : done();
        simulatedServer = null;
    });

    /**
     * Starts a broker, an observer that records the payloads of "periodic/value" and the client.
     *
     * @param defaultQoS QoS of the published states; the simulated broker never confirms QoS 1
     * @returns the received payloads (growing)
     */
    async function start(defaultQoS: 0 | 1): Promise<string[]> {
        const config: Record<string, any> = {
            port: ++port,
            url: '127.0.0.1',
            clientId: `republishClient${defaultQoS}`,
            defaultQoS,
            republishInterval: 1,
        };
        const adapter = new Adapter(config);
        await adapter.setForeignObjectAsync('mqtt.0.periodic.value', {
            _id: 'mqtt.0.periodic.value',
            type: 'state',
            common: { name: 'value', type: 'number', role: 'value', read: true, write: true },
            native: {},
        });
        simulatedServer = new SimulatedServer({ port, dontSend: true });
        const seen: string[] = [];
        await new Promise<void>(resolve => {
            observer = new ClientEmitter(
                isConnected => isConnected && resolve(),
                (topic, message) => topic.endsWith('periodic/value') && seen.push(message.toString()),
                { url: `127.0.0.1:${port}`, clientId: `republishObserver${defaultQoS}` },
            );
        });
        client = new Client(adapter, { 'mqtt.0.periodic.value': { val: 5, ack: true } });
        return seen;
    }

    it('publishes the states again every interval', async () => {
        const seen = await start(0);
        await new Promise(resolve => setTimeout(resolve, 2600));
        assert.ok(seen.length >= 2, `the state must be published again every second: ${JSON.stringify(seen)}`);
        assert.ok(
            seen.every(value => value === '5'),
            `always the stored value: ${JSON.stringify(seen)}`,
        );
    });

    it('a run the broker never confirms does not stop the next ones', async () => {
        const seen = await start(1);
        await new Promise(resolve => setTimeout(resolve, 3600));
        assert.ok(seen.length >= 2, `a hanging run must be replaced: ${JSON.stringify(seen)}`);
    });
});

describe('MQTT client: messages to a new topic', function () {
    const Server = require('../build/lib/MQTTServer').default;
    const mqtt = require('mqtt');
    this.timeout(10000);

    it('are all written in the order they came while the object is created', async () => {
        const brokerPort = ++port;
        const brokerAdapter = new Adapter({ port: brokerPort, defaultQoS: 0, onchange: true });
        const broker = new Server(brokerAdapter, {});
        await new Promise(resolve => setTimeout(resolve, 300));

        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'clientOrder',
            patterns: 'corder/#',
            onchange: true,
        });
        const written: unknown[] = [];
        const setState = adapter.setForeignStateAsync.bind(adapter);
        adapter.setForeignStateAsync = ((id: string, state: any, ...rest: any[]) => {
            if (id === 'mqtt.0.corder.new') {
                written.push(typeof state === 'object' && state !== null ? state.val : state);
            }
            return (setState as any)(id, state, ...rest);
        }) as typeof adapter.setForeignStateAsync;
        const client = new Client(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 800));

        const publisher = mqtt.connect(`mqtt://127.0.0.1:${brokerPort}`, {
            clientId: 'clientOrderPub',
            reconnectPeriod: 0,
        });
        await new Promise(resolve => publisher.on('connect', resolve));
        // no await between them: all four reach the client while it creates the object of the topic
        for (const value of ['a', 'b', 'c', 'd']) {
            publisher.publish('corder/new', value, { qos: 0 });
        }
        await new Promise(resolve => setTimeout(resolve, 1000));

        publisher.end(true);
        client.destroy();
        await new Promise(resolve => broker.destroy(resolve));
        assert.deepStrictEqual(written, ['a', 'b', 'c', 'd'], 'before, only "a" was written');
    });

    it('a topic whose object could not be created is tried again with the next message', async () => {
        const brokerPort = ++port;
        const brokerAdapter = new Adapter({ port: brokerPort, defaultQoS: 0, onchange: true });
        const broker = new Server(brokerAdapter, {});
        await new Promise(resolve => setTimeout(resolve, 300));

        const adapter = new Adapter({
            port: brokerPort,
            url: '127.0.0.1',
            clientId: 'clientObjFail',
            patterns: 'cfail/#',
            onchange: true,
        });
        // the first attempt to write the object fails
        let failures = 1;
        const setObject = adapter.setForeignObject.bind(adapter);
        adapter.setForeignObject = ((id: string, obj: any, cb?: any) => {
            if (id === 'mqtt.0.cfail.new' && failures > 0) {
                failures--;
                throw new Error('object DB not reachable');
            }
            return setObject(id, obj, cb);
        }) as typeof adapter.setForeignObject;
        const client = new Client(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 800));

        const publisher = mqtt.connect(`mqtt://127.0.0.1:${brokerPort}`, {
            clientId: 'clientObjFailPub',
            reconnectPeriod: 0,
        });
        await new Promise(resolve => publisher.on('connect', resolve));
        publisher.publish('cfail/new', 'a', { qos: 0 });
        publisher.publish('cfail/new', 'b', { qos: 0 });
        await new Promise(resolve => setTimeout(resolve, 500));
        publisher.publish('cfail/new', 'c', { qos: 0 });
        await new Promise(resolve => setTimeout(resolve, 500));

        const state = await adapter.getForeignStateAsync('mqtt.0.cfail.new');
        publisher.end(true);
        client.destroy();
        await new Promise(resolve => broker.destroy(resolve));
        assert.strictEqual(state?.val, 'c', 'before, the topic stayed blocked until the instance restarted');
    });

    for (const onchange of [true, false]) {
        it(`a value that changes the type does not overtake the next one (onchange ${onchange})`, async () => {
            // A broker that forwards every message at once and in order, so only the order of the client is tested
            const brokerPort = ++port;
            const broker = new SimulatedServer({ port: brokerPort, dontSend: true });
            const adapter = new Adapter({
                port: brokerPort,
                url: '127.0.0.1',
                clientId: `clientType${brokerPort}`,
                patterns: 'ctype/#',
                onchange,
            });
            const written: unknown[] = [];
            const setState = adapter.setForeignStateAsync.bind(adapter);
            adapter.setForeignStateAsync = ((id: string, state: any, ...rest: any[]) => {
                if (id === 'mqtt.0.ctype.new') {
                    written.push(typeof state === 'object' && state !== null ? state.val : state);
                }
                return (setState as any)(id, state, ...rest);
            }) as typeof adapter.setForeignStateAsync;
            let publisher: any;
            await new Promise<void>(resolve => {
                publisher = new ClientEmitter(
                    isConnected => isConnected && resolve(),
                    () => {},
                    {
                        url: `127.0.0.1:${brokerPort}`,
                        clientId: `clientTypePub${brokerPort}`,
                    },
                );
            });
            const client = new Client(adapter, {});
            await new Promise(resolve => setTimeout(resolve, 800));

            // "1" creates the object with type number, "x" changes it to mixed while "2" waits behind it
            for (const value of ['1', 'x', '2']) {
                publisher.publish('ctype/new', value);
            }
            await new Promise(resolve => setTimeout(resolve, 1000));

            const state = await adapter.getForeignStateAsync('mqtt.0.ctype.new');
            const obj = await adapter.getForeignObjectAsync('mqtt.0.ctype.new');
            publisher.destroy();
            client.destroy();
            await new Promise<void>(resolve => broker.stop(() => resolve()));
            assert.deepStrictEqual(written, [1, 'x', 2], 'before, "2" was written before "x"');
            assert.strictEqual(state?.val, 2);
            assert.strictEqual(obj?.common.type, 'mixed');
        });
    }
});

describe('MQTT client: loop protection when the state change comes early (#732)', function () {
    let simulatedServer: SimulatedServer | null = null;
    let client: any;
    let device: any;
    this.timeout(10000);

    afterEach(done => {
        device?.destroy();
        client?.destroy();
        device = client = null;
        simulatedServer ? simulatedServer.stop(done) : done();
        simulatedServer = null;
    });

    /**
     * Starts a broker, the client with "Send states (ack=true) too" as main.ts would call it, and a
     * device that publishes values and records what it gets back. The simulated broker sends every
     * message to every client, so the device sees its own values and every echo of the client.
     *
     * @param deliverChange How the state change of a write reaches the client
     * @returns the adapter and the payloads the device got back (growing)
     */
    async function start(
        deliverChange: (id: string, state: ioBroker.State) => void,
    ): Promise<{ adapter: Adapter; seen: string[] }> {
        const config: Record<string, any> = {
            port: ++port,
            url: '127.0.0.1',
            clientId: `echoClient${port}`,
            patterns: 'echo/#',
            noEchoInterval: 2000,
            onchange: false,
        };
        const adapter = new Adapter(config);
        const setState = adapter.setForeignStateAsync.bind(adapter);
        adapter.setForeignStateAsync = ((id: string, state: any, ...rest: any[]) => {
            if (id.startsWith('mqtt.0.echo.')) {
                const now = Date.now();
                deliverChange(id, {
                    val: typeof state === 'object' && state !== null ? state.val : state,
                    ack: typeof state === 'object' && state !== null ? !!state.ack : false,
                    ts: now,
                    lc: now,
                    from: 'system.adapter.mqtt.0',
                    q: 0,
                });
            }
            return (setState as any)(id, state, ...rest);
        }) as typeof adapter.setForeignStateAsync;

        simulatedServer = new SimulatedServer({ port, dontSend: true });
        const seen: string[] = [];
        await new Promise<void>(resolve => {
            device = new ClientEmitter(
                isConnected => isConnected && resolve(),
                (topic, message) => topic.startsWith('echo/') && seen.push(message.toString()),
                { url: `127.0.0.1:${port}`, clientId: `echoDevice${port}` },
            );
        });
        client = new Client(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 800));
        return { adapter, seen };
    }

    it('a received value is not published back if its state change comes before setState resolved', async () => {
        // js-controller 8: the change event can overtake the answer of setState
        const { adapter, seen } = await start((id, state) => client.onStateChange(id, state));

        device.publish('echo/value', 'a');
        await new Promise(resolve => setTimeout(resolve, 300));
        device.publish('echo/value', 'b');
        await new Promise(resolve => setTimeout(resolve, 500));

        const state = await adapter.getForeignStateAsync('mqtt.0.echo.value');
        assert.deepStrictEqual(seen, ['a', 'b'], 'the client must not publish the received values back');
        assert.strictEqual(state?.val, 'b');
    });

    it('a state change that is delivered twice is not published back (#746)', async () => {
        // A publish pattern inside the own namespace (e.g. "mqtt.0.echo.*") overlaps the
        // subscription of the own states, so js-controller with Redis delivers every change twice.
        // Before, only the first delivery was recognised as an echo, the second one went to the
        // broker, came back and was delivered twice again - without end.
        const { seen } = await start((id, state) => {
            client.onStateChange(id, state);
            client.onStateChange(id, { ...state });
        });

        device.publish('echo/twice', 'a');
        await new Promise(resolve => setTimeout(resolve, 1000));

        assert.deepStrictEqual(seen, ['a'], 'the client must not publish the received value back');
    });

    it('none of many values in flight on one topic is published back', async () => {
        // All writes of a burst are sent before the first state change comes back, e.g. when the broker
        // delivers the queued messages of a persistent session after a reconnect
        const pending: [string, ioBroker.State][] = [];
        let timer: NodeJS.Timeout | null = null;
        const { adapter, seen } = await start((id, state) => {
            pending.push([id, state]);
            timer ||= setTimeout(() => {
                timer = null;
                for (const [changedId, changedState] of pending.splice(0)) {
                    client.onStateChange(changedId, changedState);
                }
            }, 300);
        });

        // the first message creates the object, the burst then goes to a known topic
        device.publish('echo/burst', 'init');
        await new Promise(resolve => setTimeout(resolve, 600));
        const burst = Array.from({ length: 50 }, (_, i) => `v${i}`);
        for (const value of burst) {
            device.publish('echo/burst', value);
        }
        await new Promise(resolve => setTimeout(resolve, 1000));

        const state = await adapter.getForeignStateAsync('mqtt.0.echo.burst');
        assert.deepStrictEqual(seen, ['init', ...burst], 'the client must not publish the received values back');
        assert.strictEqual(state?.val, 'v49', 'an echo must not put an old value back into the state');
    });
});

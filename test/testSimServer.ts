import assert from 'node:assert';
import Adapter from './lib/adapterSim';
import Client from './lib/mqttClient';

// The compiled adapter under test (build/) ships no type declarations, so load it untyped.
const Server = require('../build/lib/MQTTServer').default;

let port = 1883;

describe('MQTT server', function () {
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(3000);

    before('MQTT server: Start MQTT server', done => {
        adapter = new Adapter({
            port: ++port,
            defaultQoS: 1,
            onchange: true,
            binaryTopics: 'binimg',
        });
        server = new Server(adapter, states);
        done();
    });

    it('MQTT server: Check if connected to MQTT broker', doneCb => {
        let done: Mocha.Done | null = doneCb;
        const client = new Client(
            isConnected => {
                if (done) {
                    assert.strictEqual(isConnected, true);
                    client.destroy();
                    done();
                    done = null;
                }
            },
            null,
            {
                url: `127.0.0.1:${port}`,
                clientId: 'testClient1',
            },
        );
    });

    it('MQTT server: Check if subscribes stored', () => {
        let client: any;
        const data = 1;
        return new Promise<void>(resolve => {
            client = new Client(
                isConnected => {
                    if (isConnected) {
                        client.subscribe('aaa');
                        setTimeout(() => client.destroy(), 200); // let time to send it out
                    } else {
                        adapter.setForeignState('mqtt.0.aaa', data);
                        server.onStateChange('mqtt.0.aaa', { val: data, ack: false });
                        setTimeout(() => resolve(), 100);
                    }
                },
                null,
                {
                    url: `127.0.0.1:${port}`,
                    clean: false,
                    clientId: 'testClient2',
                    resubscribe: false,
                },
            );
        }).then(() => {
            void new Promise<void>(resolve => {
                client = new Client(
                    () => {},
                    (topic, message) => {
                        if (topic === 'aaa') {
                            assert.strictEqual(topic, 'aaa');
                            assert.strictEqual(message.toString(), data.toString());
                            client.destroy();
                            resolve();
                        }
                    },
                    {
                        url: `127.0.0.1:${port}`,
                        clean: false,
                        clientId: 'testClient2',
                        resubscribe: false,
                    },
                );
            });
        });
    });

    // A message is not sent again while the connection stands, only after a reconnect with the
    // kept session (#715)
    it('MQTT server: Check if QoS1 retransmitted after a reconnect', done => {
        let client: any;
        const data = 1;
        let count = 0;
        const id = 'aaa2';
        void new Promise<void>(resolve => {
            client = new Client(
                isConnected => {
                    if (isConnected) {
                        client.subscribe(id, { qos: 1 });
                        setTimeout(() => resolve(), 100);
                    }
                },
                null,
                {
                    url: `127.0.0.1:${port}`,
                    clean: false,
                    clientId: 'testClient3',
                    resubscribe: false,
                },
            );
            const sendPacket = client.client._sendPacket;
            // do not change "function (...)" to "=>"
            client.client._sendPacket = function (this: any, packet: any, cb: any, cbStorePut: any) {
                // the PUBACK gets lost
                if (packet.cmd === 'puback') {
                    count++;
                    cb && cb();
                    return;
                }
                sendPacket.call(this, packet, cb, cbStorePut);
            };
        })
            .then(async () => {
                await adapter.setForeignObjectAsync(`mqtt.0.${id}`, {
                    _id: `mqtt.0.${id}`,
                    common: { type: 'number', name: id, role: 'variable', read: true, write: true },
                    native: {},
                    type: 'state',
                });
                await adapter.setForeignStateAsync(`mqtt.0.${id}`, data);
                server.onStateChange(`mqtt.0.${id}`, { val: data, ack: false });

                return new Promise<void>(resolve => {
                    setTimeout(() => resolve(), 500);
                });
            })
            .then(() => {
                console.log(`[${new Date().toISOString()} continue tests`);
                assert.strictEqual(count, 1);
                client.destroy();
                const again: any = new Client(
                    null,
                    (topic, _data, packet) => {
                        if (topic === id) {
                            assert.strictEqual(packet.dup, true, 'a redelivery');
                            again.destroy();
                            done();
                        }
                    },
                    {
                        url: `127.0.0.1:${port}`,
                        clean: false,
                        clientId: 'testClient3',
                        resubscribe: false,
                    },
                );
            });
    }).timeout(5000);

    it('MQTT server: Check if QoS2 retransmitted after a reconnect', done => {
        let receiverClient: any;
        let emitterClient: any;
        const data = 1;
        const id = 'aaa3';
        let count = 0;
        void new Promise<void>(resolve => {
            receiverClient = new Client(
                isConnected => {
                    if (isConnected) {
                        receiverClient.subscribe(id, { qos: 2 });
                        setTimeout(() => resolve(), 100);
                    }
                },
                null,
                {
                    url: `127.0.0.1:${port}`,
                    clean: false,
                    clientId: 'receiverClient',
                    resubscribe: false,
                },
            );
            emitterClient = new Client(null, null, {
                url: `127.0.0.1:${port}`,
                clean: true,
                clientId: 'emitterClient',
                resubscribe: false,
            });
            const sendPacket = receiverClient.client._sendPacket;

            // do not change "function (...)" to "=>"
            receiverClient.client._sendPacket = function (this: any, packet: any, cb: any, _cbStorePut: any) {
                // the PUBREC gets lost
                if (packet.cmd === 'pubrec') {
                    count++;
                    cb && cb();
                    return;
                }
                sendPacket.call(this, packet, cb);
            };
        })
            .then(() => {
                return new Promise<void>(resolve => {
                    emitterClient.publish(id, data.toString(), 2, () => {}); // Send QoS 2
                    setTimeout(() => resolve(), 300);
                });
            })
            .then(() => {
                assert.strictEqual(count, 1);
                receiverClient.destroy();
                const again: any = new Client(
                    null,
                    topic => {
                        if (topic === id) {
                            again.destroy();
                            emitterClient.destroy();
                            done();
                        }
                    },
                    {
                        url: `127.0.0.1:${port}`,
                        clean: false,
                        clientId: 'receiverClient',
                        resubscribe: false,
                    },
                );
            });
    }).timeout(5000);

    it('MQTT server: Check if message with QoS1 received', done => {
        let receiverClient: any;
        let emitterClient: any;
        const data = 1;
        const id = 'aaa4';
        let receiveFunc: ((topic: string, data: Buffer, packet: any) => void) | undefined;
        void new Promise<void>(resolve => {
            receiverClient = new Client(
                isConnected => {
                    if (isConnected) {
                        receiverClient.subscribe(id, { qos: 1 });
                        setTimeout(() => resolve(), 100);
                    }
                },
                (topic, data, packet) => receiveFunc && receiveFunc(topic, data, packet),
                {
                    url: `127.0.0.1:${port}`,
                    clean: false,
                    clientId: 'receiverClient',
                    resubscribe: false,
                },
            );
            emitterClient = new Client(null, null, {
                url: `127.0.0.1:${port}`,
                clean: true,
                clientId: 'emitterClient',
                resubscribe: false,
            });
        }).then(() => {
            return new Promise<void>(resolve => {
                receiveFunc = (topic, data, packet) => {
                    assert.ok(data);
                    assert.ok(topic);
                    assert.strictEqual(packet.qos, 1);
                    receiverClient.destroy();
                    emitterClient.destroy();
                    done();
                };
                emitterClient.publish(id, data.toString(), 1, () => {}); // Send QoS 2
                setTimeout(() => resolve(), 100);
            });
        });
    }).timeout(1000);

    // check unsubscribe
    it('MQTT server: Check if unsubscribes works', () => {
        let client: any;
        const data = 1;
        let count = 0;
        return new Promise<void>(resolve => {
            client = new Client(
                isConnected => {
                    if (isConnected) {
                        client.subscribe('aaa6');
                        setTimeout(() => {
                            adapter.setForeignState('mqtt.0.aaa6', data);
                            server.onStateChange('mqtt.0.aaa6', { val: data, ack: false });
                        }, 500);
                    }
                },
                (id, topic) => {
                    if (id.includes('aaa6')) {
                        console.log(`Received ${topic.toString()}`);
                        count++;
                        assert.strictEqual(count, 1);
                        setTimeout(() => resolve(), 100);
                    }
                },
                {
                    url: `127.0.0.1:${port}`,
                    clean: true,
                    clientId: 'testClient6',
                    resubscribe: false,
                },
            );
        }).then(() => {
            return new Promise<void>(resolve => {
                client.unsubscribe('aaa6');
                client.unsubscribe('#');
                setTimeout(() => {
                    console.log('Resend data');
                    adapter.setForeignState('mqtt.0.aaa6', 2);
                    server.onStateChange('mqtt.0.aaa6', { val: 2, ack: false });
                    // wait 1 second to not receive the update
                    setTimeout(() => {
                        console.log('Done');
                        client.destroy();
                        resolve();
                    }, 1000);
                }, 300);
            });
        });
    }).timeout(3000);

    it('MQTT server: New topic with {val:null} payload should get type "mixed"', () => {
        let emitterClient: any;
        const topic = 'typetestNull';
        return new Promise<void>(resolve => {
            emitterClient = new Client(
                isConnected => {
                    if (isConnected) {
                        emitterClient.publish(topic, JSON.stringify({ val: null }));
                        setTimeout(() => resolve(), 300);
                    }
                },
                null,
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'typeTestNullClient' },
            );
        }).then(async () => {
            const obj = await adapter.getForeignObjectAsync(`mqtt.0.${topic}`);
            assert.ok(obj);
            assert.strictEqual((obj as ioBroker.StateObject).common.type, 'mixed');
            emitterClient.destroy();
        });
    }).timeout(2000);

    it('MQTT server: Existing numeric topic should keep type "number" after repeated JSON state publish', () => {
        let emitterClient: any;
        const topic = 'typetestNumber';
        return new Promise<void>(resolve => {
            emitterClient = new Client(
                isConnected => {
                    if (isConnected) {
                        // First publish: creates topic with type 'number'
                        emitterClient.publish(topic, JSON.stringify({ val: 42 }));
                        setTimeout(() => {
                            // Second publish: must not flip type to 'object'
                            emitterClient.publish(topic, JSON.stringify({ val: 7 }));
                            setTimeout(() => resolve(), 300);
                        }, 300);
                    }
                },
                null,
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'typeTestNumberClient' },
            );
        }).then(async () => {
            const obj = await adapter.getForeignObjectAsync(`mqtt.0.${topic}`);
            assert.ok(obj);
            assert.strictEqual((obj as ioBroker.StateObject).common.type, 'number');
            // "variable" is not an ioBroker state role; "state" is the generic one
            assert.strictEqual((obj as ioBroker.StateObject).common.role, 'state');
            emitterClient.destroy();
        });
    }).timeout(3000);

    it('MQTT server: A topic creates its object again after the user deleted it', () => {
        let emitterClient: any;
        const topic = 'deletedTopic';
        const id = `mqtt.0.${topic}`;
        return new Promise<void>(resolve => {
            emitterClient = new Client(
                isConnected => {
                    if (isConnected) {
                        emitterClient.publish(topic, '1');
                        setTimeout(() => {
                            adapter.deleteObject(id);
                            server.onObjectDeleted(id);
                            emitterClient.publish(topic, '2');
                            setTimeout(() => resolve(), 300);
                        }, 300);
                    }
                },
                null,
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'deletedTopicClient' },
            );
        }).then(async () => {
            assert.ok(await adapter.getForeignObjectAsync(id), 'the object must be created again');
            assert.ok(await adapter.getForeignStateAsync(id), 'the state must be written');
            emitterClient.destroy();
        });
    }).timeout(3000);

    it('MQTT server: A state without object is looked up once and sent once its object exists', () => {
        let receiverClient: any;
        const id = 'mqtt.0.noObject.yet';
        const received: string[] = [];
        let lookups = 0;
        const getForeignObject = adapter.getForeignObject.bind(adapter);
        adapter.getForeignObject = (objId: string, cb?: ioBroker.GetObjectCallback): void => {
            if (objId === id) {
                lookups++;
            }
            getForeignObject(objId, cb);
        };
        const state = (val: number): ioBroker.State => ({
            val,
            ack: true,
            ts: Date.now(),
            lc: Date.now(),
            from: 'system.adapter.test.0',
            q: 0,
        });

        return new Promise<void>(resolve => {
            receiverClient = new Client(
                isConnected => {
                    if (isConnected) {
                        receiverClient.subscribe('noObject/#', { qos: 0 });
                        setTimeout(() => resolve(), 200);
                    }
                },
                (topic: string) => received.push(topic),
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'noObjectClient', resubscribe: false },
            );
        })
            .then(async () => {
                // the subscription itself may look at the object, only the state changes count here
                lookups = 0;
                for (let i = 1; i <= 3; i++) {
                    server.onStateChange(id, state(i));
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                assert.strictEqual(lookups, 1, 'a state without object must be looked up only once');
                assert.deepStrictEqual(received, [], 'without object there is no topic to send');

                await adapter.setForeignObjectAsync(id, {
                    type: 'state',
                    common: { name: id, type: 'number', role: 'value', read: true, write: true },
                    native: {},
                });
                server.onObjectChanged(id);
                server.onStateChange(id, state(4));
                await new Promise(resolve => setTimeout(resolve, 200));
                assert.deepStrictEqual(received, ['noObject/yet'], 'once the object exists, the value has to be sent');
            })
            .finally(() => {
                adapter.getForeignObject = getForeignObject;
                receiverClient.destroy();
            });
    }).timeout(3000);

    it('MQTT server: A foreign state without object is looked up again after a while', () => {
        // Only the objects of the own namespace are subscribed, so onObjectChanged() is never
        // called for this state: its object has to be found by looking it up again later.
        let receiverClient: any;
        const id = 'javascript.0.noObject.yet';
        const received: string[] = [];
        let lookups = 0;
        const getForeignObject = adapter.getForeignObject.bind(adapter);
        adapter.getForeignObject = (objId: string, cb?: ioBroker.GetObjectCallback): void => {
            if (objId === id) {
                lookups++;
            }
            getForeignObject(objId, cb);
        };
        const state = (val: number): ioBroker.State => ({
            val,
            ack: true,
            ts: Date.now(),
            lc: Date.now(),
            from: 'system.adapter.test.0',
            q: 0,
        });
        const change = async (val: number): Promise<void> => {
            server.onStateChange(id, state(val));
            await new Promise(resolve => setTimeout(resolve, 50));
        };

        return new Promise<void>(resolve => {
            receiverClient = new Client(
                isConnected => {
                    if (isConnected) {
                        receiverClient.subscribe('javascript/0/noObject/#', { qos: 0 });
                        setTimeout(() => resolve(), 200);
                    }
                },
                (topic: string) => received.push(topic),
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'noObjectForeign', resubscribe: false },
            );
        })
            .then(async () => {
                lookups = 0;
                await change(1);
                await change(2);
                assert.strictEqual(lookups, 1, 'a state without object must be looked up only once');

                await adapter.setForeignObjectAsync(id, {
                    type: 'state',
                    common: { name: id, type: 'number', role: 'value', read: true, write: true },
                    native: {},
                });
                await change(3);
                assert.strictEqual(lookups, 1, 'not looked up again right away');
                assert.deepStrictEqual(received, []);

                // a minute later
                const missed: Map<string, number> = server.idsWithoutObject;
                missed.set(id, missed.get(id)! - 61000);
                await change(4);
                await new Promise(resolve => setTimeout(resolve, 150));
                assert.strictEqual(lookups, 2, 'looked up again after a while');
                assert.deepStrictEqual(received, ['javascript/0/noObject/yet'], 'then the value has to be sent');
            })
            .finally(() => {
                adapter.getForeignObject = getForeignObject;
                receiverClient.destroy();
            });
    }).timeout(3000);

    it('MQTT server: Binary topic payload is stored as a file and the state holds the URL', () => {
        let emitterClient: any;
        const topic = 'binimg';
        // raw bytes that are NOT valid UTF-8 text (would be corrupted by a normal string state)
        const payload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x10, 0x89, 0x50]);
        return new Promise<void>(resolve => {
            emitterClient = new Client(
                isConnected => {
                    if (isConnected) {
                        emitterClient.publish(topic, payload);
                        setTimeout(() => resolve(), 300);
                    }
                },
                null,
                { url: `127.0.0.1:${port}`, clean: true, clientId: 'binaryServerClient' },
            );
        }).then(async () => {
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

            emitterClient.destroy();
        });
    }).timeout(2000);

    after('MQTT server: Stop MQTT server', done => {
        server.destroy(done);
    });
});

/**
 * Regression test for the QoS 2 session lockup fix.
 *
 * Scenario being tested:
 *   1. The broker publishes a QoS 2 message to a subscribed client.
 *   2. The client deliberately withholds the PUBREC for 400 ms (the broker does not
 *      send the message again meanwhile, #715).
 *   3. The client then sends a PUBREC (simulating a late / out-of-order response).
 *   4. The broker must always respond with PUBREL to complete the QoS 2 handshake
 *      (the fix). Without the fix the broker would silently drop the PUBREC, leaving
 *      the client stuck in an infinite PUBREC loop.
 *
 * Note on retransmitCount: the value 0 is falsy and is normalised to 10 by the
 * server (config.retransmitCount ||= 10), so the broker does not close the
 * connection (keepalive=0) before 100 ms × 10 = 1 s, long after the 400 ms window.
 */
describe('MQTT server: QoS2 session lockup regression', function () {
    let adapter2: Adapter;
    let server2: any;
    const states2: Record<string, any> = {};
    this.timeout(5000); // applies to all tests and hooks in this describe

    before('MQTT server: QoS2 lockup: Start server', done => {
        adapter2 = new Adapter({
            port: ++port,
            defaultQoS: 2,
            onchange: true,
            // retransmitCount: 0 →  normalised to 10 by the server, so the client
            // is not disconnected during this test.
            retransmitInterval: 100,
            retransmitCount: 0,
        });
        server2 = new Server(adapter2, states2);
        // Give the TCP server a chance to start listening before the tests run
        setTimeout(done, 100);
    });

    it('MQTT server: QoS2 lockup: Broker sends PUBREL for orphaned PUBREC messageId', done => {
        const net = require('net');
        const mqttCon = require('../build/lib/MqttConnection').default;
        const stream = net.createConnection(port, '127.0.0.1');
        const client = new mqttCon(stream);

        let capturedMessageId: number | null = null;
        let firstPublishSeen = false;
        let finished = false;

        const finish = (err?: any): void => {
            if (finished) {
                return;
            }
            finished = true;
            done(err);
        };

        stream.on('error', finish);
        client.on('error', finish);

        // Step 1 – Connected: subscribe to the test topic with QoS 2
        client.on('connack', () => {
            client.subscribe({
                subscriptions: [{ topic: 'qos2orphan', qos: 2 }],
                messageId: 1,
            });
        });

        // Step 2 – Subscribed: trigger the broker to publish a QoS 2 message
        client.on('suback', async () => {
            // Ensure the object exists before calling onStateChange so that
            // getMqttMessage can resolve the id → topic mapping.
            await adapter2.setForeignObjectAsync('mqtt.0.qos2orphan', {
                _id: 'mqtt.0.qos2orphan',
                type: 'state',
                common: { type: 'string', name: 'qos2orphan', role: 'variable', read: true, write: true },
                native: {},
            });
            states2['mqtt.0.qos2orphan'] = { val: 'testPayload', ack: false };
            server2.onStateChange('mqtt.0.qos2orphan', { val: 'testPayload', ack: false });
        });

        // Step 3 – PUBLISH received: capture messageId but intentionally withhold PUBREC
        //          for 400 ms to simulate a slow / delayed client response.
        client.on('publish', (packet: any) => {
            if (!firstPublishSeen && packet.qos === 2) {
                firstPublishSeen = true;
                capturedMessageId = packet.messageId;

                // Wait 400 ms (> 3 × 100 ms check interval) before we reply.
                setTimeout(() => {
                    assert.strictEqual(typeof capturedMessageId, 'number');
                    // Send PUBREC – the broker must always reply with PUBREL
                    client.pubrec({ messageId: capturedMessageId });
                }, 400);
            }
        });

        // Step 4 – PUBREL received: the broker must reply to every PUBREC with PUBREL,
        //          regardless of whether the messageId is still in the outgoing queue
        //          (this is the behaviour introduced by the fix)
        client.on('pubrel', (packet: any) => {
            if (packet.messageId === capturedMessageId) {
                // Complete the handshake from the client side
                client.pubcomp({ messageId: packet.messageId });
                // Give pubcomp a moment to be flushed before tearing down the stream
                setTimeout(() => {
                    stream.destroy();
                    finish();
                }, 50);
            }
        });

        // Initiate the MQTT connection
        client.connect({
            clientId: 'qos2OrphanRegression',
            clean: true,
            keepalive: 0,
            protocolId: 'MQTT',
            protocolVersion: 4,
        });
    }).timeout(5000);

    after('MQTT server: QoS2 lockup: Stop server', done => {
        server2.destroy(done);
    });
});

/**
 * Tests the retry-exhaustion-disconnect behaviour introduced in fix/retry-exhaustion-disconnect.
 *
 * Sequence:
 *   1. Broker publishes a QoS 1 message to a subscribed persistent-session client.
 *   2. The client withholds the PUBACK. The broker does not send it again while the
 *      connection stands (#715).
 *   3. The client uses keepalive=0 (disabled), so the broker has no keepalive
 *      timeout to rely on.  Once the message stayed unacknowledged for
 *      retransmitInterval × retransmitCount (200 ms) the broker therefore
 *      disconnects the client via clientClose().  The message is kept in the
 *      persistent session.
 *   4. The client reconnects with the same clientId and clean=false.
 *   5. The broker calls resendMessages2Client(), which resets count to 0 and
 *      immediately resends the queued message.
 *   6. The client ACKs the message – test passes.
 *
 * keepalive=0 is deliberate: with keepalive > 0 the broker defers to the
 * stream timeout (1.5 × keepalive) as required by MQTT §3.1.2.10 and does
 * NOT disconnect. The same holds for MQTT 3.1.1 and MQTT 5.
 *
 * A dedicated server with retransmitInterval:100 / retransmitCount:2 is used
 * so the whole scenario runs within ~600 ms.
 */
describe('MQTT server: retry exhaustion – disconnect and reconnect', function () {
    let adapter3: Adapter;
    let server3: any;
    const states3: Record<string, any> = {};

    before('MQTT server: retry/disconnect: Start server', done => {
        adapter3 = new Adapter({
            port: ++port,
            defaultQoS: 1,
            onchange: true,
            // retransmitCount must be > 0 to avoid being normalised to 10 by ||=
            // → disconnect after 100 ms × 2 without acknowledgement
            retransmitInterval: 100,
            retransmitCount: 2,
        });
        server3 = new Server(adapter3, states3);
        setTimeout(done, 100);
    });

    for (const protocolVersion of [4, 5] as const) {
        it(`MQTT server: retry/disconnect: broker disconnects unresponsive client and resends on reconnect (protocol ${protocolVersion})`, function (done) {
            const net = require('net');
            const mqttCon = require('../build/lib/MqttConnection').default;

            const CLIENT_ID = `retryExhaustionTest${protocolVersion}`;
            const TOPIC = `retryDisconnectTopic${protocolVersion}`;
            const PAYLOAD = 'retryPayload42';
            // MQTT 5 keeps the session only with a session expiry interval
            const properties = protocolVersion === 5 ? { sessionExpiryInterval: 300 } : undefined;

            let phase2Started = false;
            // The broker must close the connection after retransmitInterval(100) × retransmitCount(2)
            // = 200 ms plus one check; if it did not after 800 ms, the test fails
            let fallbackTimer: NodeJS.Timeout | undefined;

            // ── Phase 2: reconnect and expect message resend ──────────────────────
            function phase2(): void {
                if (phase2Started) {
                    return;
                }
                phase2Started = true;

                // Small delay to let the broker fully process the close before we reconnect
                setTimeout(() => {
                    const stream2 = net.createConnection(port, '127.0.0.1');
                    const client2 = new mqttCon(stream2);

                    stream2.on('error', (err: any) => done(err));
                    client2.on('error', (err: any) => done(err));

                    client2.on('publish', (packet: any) => {
                        if (packet.qos === 1) {
                            // The broker must resend exactly the same payload
                            assert.strictEqual(packet.payload.toString(), PAYLOAD);
                            // ACK so the broker clears the message from the queue
                            client2.puback({ messageId: packet.messageId });
                            setTimeout(() => {
                                stream2.destroy();
                                done();
                            }, 50);
                        }
                    });

                    client2.connect({
                        clientId: CLIENT_ID,
                        clean: false, // resume persistent session → triggers resend
                        keepalive: 0,
                        protocolId: 'MQTT',
                        protocolVersion,
                        properties,
                    });
                }, 50);
            }

            // ── Phase 1: persistent-session client, subscribe, withhold PUBACK ───
            const stream1 = net.createConnection(port, '127.0.0.1');
            const client1 = new mqttCon(stream1);

            // Catch RST/ECONNRESET emitted when the broker destroys the connection;
            // both the raw stream and the MqttConnection wrapper may surface it.
            stream1.on('error', () => {});
            client1.on('error', () => {});

            // Trigger phase 2 as soon as the broker closes the connection
            stream1.on('close', () => {
                clearTimeout(fallbackTimer);
                phase2();
            });

            client1.on('connack', () => {
                client1.subscribe({
                    subscriptions: [{ topic: TOPIC, qos: 1 }],
                    messageId: 1,
                });
            });

            client1.on('suback', async () => {
                await adapter3.setForeignObjectAsync(`mqtt.0.${TOPIC}`, {
                    _id: `mqtt.0.${TOPIC}`,
                    type: 'state',
                    common: { type: 'string', name: TOPIC, role: 'variable', read: true, write: true },
                    native: {},
                });
                states3[`mqtt.0.${TOPIC}`] = { val: PAYLOAD, ack: false };
                server3.onStateChange(`mqtt.0.${TOPIC}`, { val: PAYLOAD, ack: false });

                fallbackTimer = setTimeout(() => {
                    phase2Started = true;
                    stream1.destroy();
                    done(new Error('the broker did not close the connection of the unresponsive client'));
                }, 800);
            });

            // Receive the PUBLISH but deliberately never send PUBACK
            client1.on('publish', () => {
                /* intentionally empty – no PUBACK */
            });

            client1.connect({
                clientId: CLIENT_ID,
                clean: false, // persistent session so messages survive disconnect
                keepalive: 0,
                protocolId: 'MQTT',
                protocolVersion,
                properties,
            });
        }).timeout(3000);
    }

    after('MQTT server: retry/disconnect: Stop server', done => {
        server3.destroy(done);
    });
});

/**
 * Tests that when keepalive > 0 the broker neither sends an unacknowledged message again while
 * the connection stands (#715) nor disconnects the client: it defers to the stream timeout
 * (1.5 × keepalive) as required by MQTT §3.1.2.10.
 *
 * Sequence:
 *   1. Broker publishes a QoS 1 message to a subscribed client with keepalive=10s.
 *   2. The client withholds the PUBACK for 3 × retransmitInterval × retransmitCount; with
 *      keepalive=0 the broker would have disconnected it long before.
 *   3. The client got the message exactly once and is still connected.
 *   4. The client ACKs the message so the broker clears it – test passes.
 *
 * A dedicated server with retransmitInterval:100 / retransmitCount:2 is used
 * so the scenario runs in ~700 ms.
 */
describe('MQTT server: retry exhaustion – keepalive>0 keeps the connection', function () {
    let adapter4: Adapter;
    let server4: any;
    const states4: Record<string, any> = {};

    before('MQTT server: retry/keepalive: Start server', done => {
        adapter4 = new Adapter({
            port: ++port,
            defaultQoS: 1,
            onchange: true,
            retransmitInterval: 100,
            retransmitCount: 2,
        });
        server4 = new Server(adapter4, states4);
        setTimeout(done, 100);
    });

    it('MQTT server: retry/keepalive: no resend and no disconnect when keepalive>0', function (done) {
        const net = require('net');
        const mqttCon = require('../build/lib/MqttConnection').default;

        const CLIENT_ID = 'keepaliveRetryTest';
        const TOPIC = 'keepaliveRetryTopic';
        const PAYLOAD = 'keepalivePayload99';

        let publishCount = 0;
        let testDone = false;

        const stream = net.createConnection(port, '127.0.0.1');
        const client = new mqttCon(stream);

        const fail = (err: Error): void => {
            if (!testDone) {
                testDone = true;
                done(err);
            }
        };
        stream.on('error', fail);
        client.on('error', fail);

        // If the broker disconnects us the stream closes – that would be a failure.
        stream.on('close', () =>
            fail(new Error('Broker disconnected the client - expected no disconnect with keepalive>0')),
        );

        client.on('connack', () => {
            client.subscribe({
                subscriptions: [{ topic: TOPIC, qos: 1 }],
                messageId: 1,
            });
        });

        client.on('suback', async () => {
            await adapter4.setForeignObjectAsync(`mqtt.0.${TOPIC}`, {
                _id: `mqtt.0.${TOPIC}`,
                type: 'state',
                common: { type: 'string', name: TOPIC, role: 'variable', read: true, write: true },
                native: {},
            });
            states4[`mqtt.0.${TOPIC}`] = { val: PAYLOAD, ack: false };
            server4.onStateChange(`mqtt.0.${TOPIC}`, { val: PAYLOAD, ack: false });
        });

        client.on('publish', (packet: any) => {
            if (packet.qos !== 1) {
                return;
            }
            publishCount++;
            if (publishCount > 1) {
                return;
            }
            assert.strictEqual(packet.payload.toString(), PAYLOAD);

            // Withhold the PUBACK for 3 × 100 ms × 2
            setTimeout(() => {
                if (testDone) {
                    return;
                }
                try {
                    assert.strictEqual(publishCount, 1, 'the message must not be sent again on this connection');
                } catch (err) {
                    return fail(err as Error);
                }
                testDone = true;
                client.puback({ messageId: packet.messageId });
                setTimeout(() => {
                    const left = server4.clients[CLIENT_ID]?._messages?.length;
                    stream.destroy();
                    try {
                        assert.strictEqual(left, 0, 'the PUBACK clears the message');
                        done();
                    } catch (err) {
                        done(err);
                    }
                }, 100);
            }, 600);
        });

        client.connect({
            clientId: CLIENT_ID,
            clean: true,
            // keepalive=10s: large enough that the stream timeout (15s) never fires
            // during this short test, proving the broker waits for it.
            keepalive: 10,
            protocolId: 'MQTT',
            protocolVersion: 4,
        });
    }).timeout(3000);

    after('MQTT server: retry/keepalive: Stop server', done => {
        server4.destroy(done);
    });
});

/**
 * Regression test for the "reject unresolved topic ids with SUBACK failure" fix.
 *
 * When a client subscribes to a wildcard-free topic whose id cannot be resolved
 * to an ioBroker object, the broker must:
 *   1. reject only that subscription with the MQTT SUBACK failure code 0x80, and
 *   2. still send a SUBACK (the previous code returned early from the subscribe
 *      handler, so the client never received a SUBACK and would hang).
 *
 * The server is started with ignoreNewObjects:true so checkObject() throws for any
 * unknown topic, reliably exercising the rejection path.
 */
describe('MQTT server: subscribe rejects unresolvable topic with SUBACK failure', function () {
    let adapter5: Adapter;
    let server5: any;
    const states5: Record<string, any> = {};
    this.timeout(5000);

    before('MQTT server: suback-failure: Start server', done => {
        adapter5 = new Adapter({
            port: ++port,
            defaultQoS: 1,
            onchange: true,
            // make checkObject() reject unknown topics so the subscription cannot be resolved
            ignoreNewObjects: true,
        });
        server5 = new Server(adapter5, states5);
        setTimeout(done, 100);
    });

    it('MQTT server: suback-failure: returns 0x80 for an unresolvable topic and still sends SUBACK', done => {
        const net = require('net');
        const mqttCon = require('../build/lib/MqttConnection').default;
        const stream = net.createConnection(port, '127.0.0.1');
        const client = new mqttCon(stream);

        let finished = false;
        const finish = (err?: any): void => {
            if (finished) {
                return;
            }
            finished = true;
            try {
                stream.destroy();
            } catch {
                /* ignore */
            }
            done(err);
        };

        stream.on('error', finish);
        client.on('error', finish);

        client.on('connack', () => {
            client.subscribe({
                subscriptions: [{ topic: 'unresolvableTopic', qos: 1 }],
                messageId: 1,
            });
        });

        // Receiving a SUBACK at all already proves the handler no longer aborts early.
        client.on('suback', (packet: any) => {
            try {
                assert.ok(Array.isArray(packet.granted));
                assert.strictEqual(packet.granted.length, 1);
                assert.strictEqual(packet.granted[0], 0x80);
                finish();
            } catch (e) {
                finish(e);
            }
        });

        client.connect({
            clientId: 'subackFailureClient',
            clean: true,
            keepalive: 0,
            protocolId: 'MQTT',
            protocolVersion: 4,
        });
    }).timeout(4000);

    after('MQTT server: suback-failure: Stop server', done => {
        server5.destroy(done);
    });
});

// The Shelly adapter creates IDs like "shelly.0.SHCB-1#3494546B9BEC#1"; "#" is an MQTT wildcard,
// so it is published as "_" and cannot be restored from the topic by convertTopic2id.
describe('MQTT server with an ID that cannot be restored from its topic', function () {
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);

    const shellyId = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
    const topic = 'shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch';
    const wrongId = 'mqtt.0.shelly.0.SHCB-1_3494546B9BEC_1.lights.Switch';

    before('MQTT server (lossy ID): Start MQTT server', async () => {
        adapter = new Adapter({ port: ++port, defaultQoS: 0, onchange: true });

        // this state is published by the adapter (main.ts pre-loads the "publish" pattern)
        states[shellyId] = { val: false, ack: true };
        await adapter.setForeignObjectAsync(shellyId, {
            _id: shellyId,
            type: 'state',
            common: { name: 'Switch', type: 'boolean', read: true, write: true, role: 'switch' },
            native: {},
        });

        server = new Server(adapter, states);
        await new Promise<void>(resolve => setTimeout(resolve, 200));
    });

    it('MQTT server: a published value is written back to the original state', done => {
        const client: any = new Client(
            isConnected => {
                if (isConnected) {
                    client.publish(topic, 'true');
                    setTimeout(async () => {
                        const st = await adapter.getForeignStateAsync(shellyId);
                        const created = await adapter.getForeignObjectAsync(wrongId);
                        // destroy before asserting, so a failure does not leave the client
                        // reconnecting into the following suites
                        client.destroy();
                        try {
                            assert.ok(st, 'the value must be written back to the original state');
                            assert.strictEqual(st.val, true);
                            assert.strictEqual(created, undefined, 'no state may be created in the own namespace');
                            done();
                        } catch (e) {
                            done(e);
                        }
                    }, 500);
                }
            },
            null,
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyServerPublisher', subscribe: false },
        );
    }).timeout(4000);

    it('MQTT server: a subscription on that topic is registered for the original state', done => {
        const client: any = new Client(
            isConnected => {
                if (isConnected) {
                    client.subscribe(topic);
                    setTimeout(() => {
                        // the value has to reach the subscriber under its original ID
                        server.onStateChange(shellyId, { val: false, ack: true });
                    }, 200);
                }
            },
            (receivedTopic: string, message: Buffer) => {
                if (receivedTopic === topic) {
                    const payload = message.toString();
                    client.destroy();
                    try {
                        assert.strictEqual(payload, 'false');
                        done();
                    } catch (e) {
                        done(e);
                    }
                }
            },
            { url: `127.0.0.1:${port}`, clean: true, clientId: 'shellyServerSubscriber', resubscribe: false },
        );
    }).timeout(4000);

    after('MQTT server (lossy ID): Stop server', done => {
        server.destroy(done);
    });
});

// MQTT 5.0 support. The broker speaks the protocol level each client announced in its CONNECT,
// so a MQTT 5 and a MQTT 3.1.1 client can be served at the same time.
describe('MQTT server with MQTT 5 clients', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(20000);
    let suitePort: number;

    /**
     * Connects a real mqtt.js client with the given protocol level.
     *
     * @param clientId The client id
     * @param version The protocol level to announce
     * @returns The connected client together with the CONNACK packet
     */
    function connect(clientId: string, version: 4 | 5): Promise<{ client: any; connack: any }> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolId: 'MQTT',
                protocolVersion: version,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
            });
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', (connack: any) => {
                clearTimeout(timer);
                resolve({ client, connack });
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    const open: any[] = [];
    async function connectTracked(clientId: string, version: 4 | 5): Promise<{ client: any; connack: any }> {
        const c = await connect(clientId, version);
        open.push(c.client);
        return c;
    }

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    before('MQTT server (MQTT 5): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({
            port: suitePort,
            defaultQoS: 0,
            onchange: true,
            // "extraSet" normally lets a publisher receive its own message back, which is what
            // makes the "No Local" option observable.
            extraSet: true,
            publishOnSubscribe: true,
        });
        server = new Server(adapter, states);
        await wait(300);
    });

    after('MQTT server (MQTT 5): Stop server', done => {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        server.destroy(done);
    });

    it('MQTT 5: a v5 client connects and gets the announced capabilities', async () => {
        const { connack } = await connectTracked('v5caps', 5);
        const properties = connack.properties || {};

        assert.strictEqual(properties.topicAliasMaximum, 32, 'the broker must announce its topic alias maximum');
        // "Maximum QoS" must not be sent at all when it is 2 (MQTT-5.0 3.2.2.3.4)
        assert.strictEqual(properties.maximumQoS, undefined, 'maximumQoS must be omitted');
        // absent means supported (MQTT-5.0 3.2.2.3.11), the broker only announces what it lacks
        assert.strictEqual(
            properties.sharedSubscriptionAvailable,
            undefined,
            'shared subscriptions must be announced as available',
        );
    });

    it('MQTT 5: a v3.1.1 client is still served next to it', async () => {
        const { client, connack } = await connectTracked('v4next', 4);
        assert.ok(client.connected);
        assert.strictEqual(connack.properties, undefined, 'MQTT 3.1.1 has no CONNACK properties');
    });

    it('MQTT 5: a topic alias is remembered and resolved', async () => {
        const { client } = await connectTracked('v5alias', 5);

        // the first publish carries topic and alias and establishes the mapping
        await client.publishAsync('alias/deep/topic', 'first', { properties: { topicAlias: 1 } });
        await wait(300);
        // the second one refers to the alias with an empty topic name
        await client.publishAsync('', 'second', { properties: { topicAlias: 1 } });
        await wait(500);

        const state = await adapter.getForeignStateAsync('mqtt.0.alias.deep.topic');
        assert.ok(state, 'the aliased topic must have been resolved to its state');
        assert.strictEqual(state.val, 'second');
        assert.ok(client.connected, 'a valid alias must not close the connection');
    });

    it('MQTT 5: an unknown topic alias is rejected', async () => {
        const { client } = await connectTracked('v5badalias', 5);
        await client.publishAsync('', 'nope', { properties: { topicAlias: 7 } });
        await wait(600);
        assert.strictEqual(client.connected, false, 'an alias that was never established is a protocol error');
    });

    it('MQTT 5: "No Local" suppresses the own message', async () => {
        const topic = 'nolocal/on';
        const { client } = await connectTracked('v5nolocal', 5);
        const received: string[] = [];
        client.on('message', (t: string) => received.push(t));

        await client.subscribeAsync({ [topic]: { qos: 0, nl: true } });
        // let the "publish on subscribe" timer pass, it is not a forwarded message
        await wait(700);
        received.length = 0;

        // a command: only that goes back to its publisher with extraSet (#349)
        await client.publishAsync(`${topic}/set`, 'x');
        await wait(800);

        assert.deepStrictEqual(received, [], 'a "No Local" subscriber must not get its own message back');
    });

    it('MQTT 5: without "No Local" the own message still arrives', async () => {
        const topic = 'nolocal/off';
        const { client } = await connectTracked('v5local', 5);
        const received: string[] = [];
        client.on('message', (t: string) => received.push(t));

        await client.subscribeAsync({ [`${topic}/set`]: { qos: 0 } });
        await wait(700);
        received.length = 0;

        await client.publishAsync(`${topic}/set`, 'y');
        await wait(800);

        assert.deepStrictEqual(received, [`${topic}/set`], 'without "No Local" extraSet sends the command back');
    });

    it('extraSet: a value the client reports itself (ack=true) is not sent back to it (#349)', async () => {
        const topic = 'echo/ack';
        const { client } = await connectTracked('v4echo', 4);
        const received: string[] = [];
        client.on('message', (t: string) => received.push(t));

        await client.subscribeAsync({ [topic]: { qos: 0 } });
        await wait(700);
        received.length = 0;

        await client.publishAsync(topic, 'z');
        await wait(800);

        assert.deepStrictEqual(received, [], 'the confirmation of a device must not come back to it');
    });

    it('extraSet: a command reaches a client that subscribed to the "/set" topic (#494)', async () => {
        const id = 'mqtt.0.zwave.node1.switch';
        await adapter.setForeignObjectAsync(id, {
            type: 'state',
            common: { name: 'switch', type: 'boolean', read: true, write: true, role: 'switch' },
            native: {},
        });
        const { client } = await connectTracked('v4setsub', 4);
        const received: { topic: string; payload: string }[] = [];
        client.on('message', (t: string, payload: Buffer) => received.push({ topic: t, payload: payload.toString() }));

        await client.subscribeAsync({ 'zwave/+/+/set': { qos: 0 } });
        await wait(300);

        server.onStateChange(id, { val: true, ack: false });
        server.onStateChange(id, { val: false, ack: true }); // the reported value is not a command
        await wait(500);

        assert.deepStrictEqual(received, [{ topic: 'zwave/node1/switch/set', payload: 'true' }]);
    });

    it('sendMessage2Client: only clients subscribed to the topic get the message', async () => {
        const subscribers: Record<string, string> = {
            msgTasmota: 'cmnd/tasmota1/#',
            msgStripe: 'stripe2/cmnd/+',
            msgLed: 'otto/cmnd/LED3',
            msgNothing: '',
        };
        const received: Record<string, { topic: string; payload: string; qos: number }[]> = {};
        for (const [clientId, filter] of Object.entries(subscribers)) {
            const { client } = await connectTracked(clientId, 4);
            received[clientId] = [];
            client.on('message', (t: string, payload: Buffer, packet: any) =>
                received[clientId].push({ topic: t, payload: payload.toString(), qos: packet.qos }),
            );
            if (filter) {
                await client.subscribeAsync({ [filter]: { qos: clientId === 'msgLed' ? 1 : 0 } });
            }
        }
        await wait(500);
        Object.keys(received).forEach(clientId => (received[clientId] = []));

        server.onMessage('otto/cmnd/LED3', '#555555', false);
        server.onMessage('stripe2/cmnd/Color', '#00ff00', false);
        server.onMessage('nobody/listens', 'x', false);
        await wait(500);

        assert.deepStrictEqual(received, {
            msgTasmota: [],
            msgStripe: [{ topic: 'stripe2/cmnd/Color', payload: '#00ff00', qos: 0 }],
            msgLed: [{ topic: 'otto/cmnd/LED3', payload: '#555555', qos: 1 }],
            msgNothing: [],
        });
    });

    it('MQTT 5: "Retain Handling" 2 skips the stored value, 0 delivers it', async () => {
        const id = 'mqtt.0.rh.known';
        states[id] = { val: 'stored', ack: true };
        await adapter.setForeignObjectAsync(id, {
            type: 'state',
            common: { name: 'known', type: 'string', read: true, write: true, role: 'variable' },
            native: { topic: 'rh/known' },
        });
        await adapter.setForeignStateAsync(id, 'stored');

        const skipped: string[] = [];
        const { client: rh2 } = await connectTracked('v5rh2', 5);
        rh2.on('message', (t: string) => skipped.push(t));
        await rh2.subscribeAsync({ 'rh/known': { qos: 0, rh: 2 } });
        await wait(800);
        assert.deepStrictEqual(skipped, [], 'Retain Handling 2 must not deliver the known value');

        const delivered: string[] = [];
        const { client: rh0 } = await connectTracked('v5rh0', 5);
        rh0.on('message', (t: string) => delivered.push(t));
        await rh0.subscribeAsync({ 'rh/known': { qos: 0, rh: 0 } });
        await wait(800);
        assert.ok(delivered.includes('rh/known'), 'Retain Handling 0 must still deliver the known value');
    });

    it('MQTT 5: QoS 1 and 2 are acknowledged and unsubscribe answers with reason codes', async () => {
        const { client } = await connectTracked('v5qos', 5);

        await client.subscribeAsync({ 'v5qos/a': { qos: 2 }, 'v5qos/b': { qos: 1 } });
        // every publish resolves only after its PUBACK / PUBCOMP arrived
        await client.publishAsync('v5qos/a', 'q1', { qos: 1 });
        await client.publishAsync('v5qos/a', 'q2', { qos: 2 });
        await wait(400);

        // UNSUBACK carries one reason code per topic in MQTT 5; a wrong count would desynchronise
        // the stream and the following operations would hang
        await client.unsubscribeAsync(['v5qos/a', 'v5qos/b']);
        await wait(200);
        assert.ok(client.connected, 'the connection must survive a multi topic UNSUBACK');

        const state = await adapter.getForeignStateAsync('mqtt.0.v5qos.a');
        assert.ok(state, 'the QoS 2 message must have been stored');
        assert.strictEqual(state.val, 'q2');
    });
});

// "Retain As Published" (MQTT-5.0 3.8.3.1) decides the RETAIN flag of a forwarded message, and
// MQTT 5 separates that from the retained delivery a subscription triggers. MQTT 3.1.1 clients are
// not affected at all and keep the behaviour the adapter always had.
describe('MQTT server: Retain As Published', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(20000);
    let suitePort: number;
    const open: any[] = [];

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Connects a real mqtt.js client and remembers it for the cleanup.
     *
     * @param clientId The client id
     * @param version The protocol level to announce
     * @returns The connected client
     */
    function connect(clientId: string, version: 4 | 5): Promise<any> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolId: 'MQTT',
                protocolVersion: version,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
            });
            open.push(client);
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', () => {
                clearTimeout(timer);
                resolve(client);
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /**
     * Records topic and RETAIN flag of everything a client receives.
     *
     * @param client The receiving client
     * @returns The (growing) list of received messages
     */
    function collect(client: any): { topic: string; retain: boolean }[] {
        const seen: { topic: string; retain: boolean }[] = [];
        client.on('message', (topic: string, _payload: Buffer, packet: any) =>
            seen.push({ topic, retain: !!packet.retain }),
        );
        return seen;
    }

    before('MQTT server (rap): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, publishOnSubscribe: true });
        server = new Server(adapter, states);
        await wait(300);
    });

    after('MQTT server (rap): Stop server', done => {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        server.destroy(done);
    });

    it('MQTT 5: the value delivered on subscribe is retained even without "Retain As Published"', async () => {
        const id = 'mqtt.0.rap.known';
        states[id] = { val: 'stored', ack: true };
        await adapter.setForeignObjectAsync(id, {
            type: 'state',
            common: { name: 'known', type: 'string', read: true, write: true, role: 'variable' },
            native: { topic: 'rap/known' },
        });
        await adapter.setForeignStateAsync(id, 'stored');

        const client = await connect('rapRetained', 5);
        const seen = collect(client);
        await client.subscribeAsync({ 'rap/known': { qos: 0, rap: false } });
        await wait(900);

        const message = seen.find(m => m.topic === 'rap/known');
        assert.ok(message, 'the known value must be delivered');
        assert.strictEqual(message.retain, true, 'retained delivery always carries RETAIN 1');
    });

    it('MQTT 5: a forwarded message without "Retain As Published" has RETAIN 0', async () => {
        const subscriber = await connect('rapOff', 5);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'rap/live': { qos: 0, rap: false } });
        // let the publish-on-subscribe timer pass, it is not a forwarded message
        await wait(700);
        seen.length = 0;

        const publisher = await connect('rapPublisher1', 5);
        await publisher.publishAsync('rap/live', 'v', { retain: true });
        await wait(900);

        const message = seen.find(m => m.topic === 'rap/live');
        assert.ok(message, 'the message must be forwarded');
        assert.strictEqual(message.retain, false, 'without rap the forwarded message must not be retained');
    });

    it('MQTT 5: a forwarded message with "Retain As Published" keeps the published flag', async () => {
        const subscriber = await connect('rapOn', 5);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'rap/live2': { qos: 0, rap: true } });
        await wait(700);
        seen.length = 0;

        const publisher = await connect('rapPublisher2', 5);
        await publisher.publishAsync('rap/live2', 'v', { retain: true });
        await wait(900);

        const message = seen.find(m => m.topic === 'rap/live2');
        assert.ok(message, 'the message must be forwarded');
        assert.strictEqual(message.retain, true, 'with rap the published flag is kept');
    });

    it('MQTT 3.1.1: the flag of the publisher is passed through as before', async () => {
        const subscriber = await connect('rapV4', 4);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync('rap/v4a');
        await subscriber.subscribeAsync('rap/v4b');
        await wait(700);
        seen.length = 0;

        const publisher = await connect('rapPublisher3', 4);
        await publisher.publishAsync('rap/v4a', 'v', { retain: false });
        await publisher.publishAsync('rap/v4b', 'v', { retain: true });
        await wait(900);

        const plain = seen.find(m => m.topic === 'rap/v4a');
        const retained = seen.find(m => m.topic === 'rap/v4b');
        assert.ok(plain && retained, 'both messages must be forwarded');
        assert.strictEqual(plain.retain, false, 'MQTT 3.1.1 must not be touched by the MQTT 5 rules');
        assert.strictEqual(retained.retain, true, 'MQTT 3.1.1 must not be touched by the MQTT 5 rules');
    });
});

// The smaller MQTT 5 features: subscription identifiers, message expiry, will delay,
// maximum packet size and receive maximum.
describe('MQTT server: the smaller MQTT 5 features', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(30000);
    let suitePort: number;
    const open: any[] = [];

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Connects a real mqtt.js client and remembers it for the cleanup.
     *
     * @param clientId The client id
     * @param version The protocol level to announce
     * @param options Extra connection options, e.g. a will or MQTT 5 properties
     * @returns The connected client
     */
    function connect(clientId: string, version: 4 | 5, options?: Record<string, any>): Promise<any> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolId: 'MQTT',
                protocolVersion: version,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
                ...(options || {}),
            });
            open.push(client);
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', () => {
                clearTimeout(timer);
                resolve(client);
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /**
     * Records topic and MQTT 5 properties of everything a client receives.
     *
     * @param client The receiving client
     * @returns The (growing) list of received messages
     */
    function collect(client: any): { topic: string; properties?: any; length: number }[] {
        const seen: { topic: string; properties?: any; length: number }[] = [];
        client.on('message', (topic: string, payload: Buffer, packet: any) =>
            seen.push({ topic, properties: packet.properties, length: payload.length }),
        );
        return seen;
    }

    let publisher: any;

    before('MQTT server (MQTT 5 extras): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, publishOnSubscribe: true });
        server = new Server(adapter, states);
        await wait(300);
        publisher = await connect('extrasPublisher', 5);
    });

    after('MQTT server (MQTT 5 extras): Stop server', done => {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        server.destroy(done);
    });

    it('MQTT 5: the subscription identifier is echoed on a forwarded message', async () => {
        const subscriber = await connect('extrasSubId', 5);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'subid/topic': { qos: 0 } }, { properties: { subscriptionIdentifier: 77 } });
        await wait(600);
        seen.length = 0;

        await publisher.publishAsync('subid/topic', 'v');
        await wait(800);

        const message = seen.find(m => m.topic === 'subid/topic');
        assert.ok(message, 'the message must be forwarded');
        assert.strictEqual(message.properties?.subscriptionIdentifier, 77);
    });

    it('MQTT 3.1.1: a forwarded message carries no properties', async () => {
        const subscriber = await connect('extrasSubIdV4', 4);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync('subid/v4');
        await wait(600);
        seen.length = 0;

        await publisher.publishAsync('subid/v4', 'v');
        await wait(800);

        const message = seen.find(m => m.topic === 'subid/v4');
        assert.ok(message, 'the message must be forwarded');
        assert.strictEqual(message.properties, undefined, 'MQTT 3.1.1 has no properties');
    });

    it('MQTT 5: an expired value is not delivered on subscribe', async () => {
        await publisher.publishAsync('expiry/short', 'gone', { properties: { messageExpiryInterval: 1 } });
        // wait until the announced lifetime has passed
        await wait(1600);

        const subscriber = await connect('extrasExpired', 5);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'expiry/short': { qos: 0 } });
        await wait(900);

        assert.ok(
            !seen.some(m => m.topic === 'expiry/short'),
            'a value whose message expiry interval has passed must not be handed out',
        );
    });

    it('MQTT 5: a living value is delivered with its remaining lifetime', async () => {
        await publisher.publishAsync('expiry/long', 'here', { properties: { messageExpiryInterval: 120 } });
        await wait(400);

        const subscriber = await connect('extrasAlive', 5);
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'expiry/long': { qos: 0 } });
        await wait(900);

        const message = seen.find(m => m.topic === 'expiry/long');
        assert.ok(message, 'the value must still be delivered');
        const remaining = message.properties?.messageExpiryInterval;
        assert.ok(remaining > 0 && remaining <= 120, `the remaining lifetime must be sent along, got ${remaining}`);
    });

    it('MQTT 5: the will is held back until its delay passed', async () => {
        const topic = 'will/delayed';
        const watcher = await connect('extrasWillWatcher', 5);
        const seen = collect(watcher);
        await watcher.subscribeAsync({ [topic]: { qos: 0 } });
        await wait(500);
        seen.length = 0;

        const dying = await connect('extrasWillDying', 5, {
            will: { topic, payload: 'bye', qos: 0, retain: false, properties: { willDelayInterval: 2 } },
            properties: { sessionExpiryInterval: 60 },
        });
        await wait(400);
        // a hard drop, not a clean DISCONNECT, so the will applies
        dying.stream.destroy();

        await wait(900);
        assert.ok(!seen.some(m => m.topic === topic), 'the will must not be published before its delay passed');

        await wait(2200);
        assert.ok(
            seen.some(m => m.topic === topic),
            'the will must be published once the delay passed',
        );
    });

    it('MQTT 5: a message above the announced maximum packet size is dropped', async () => {
        const subscriber = await connect('extrasSmall', 5, { properties: { maximumPacketSize: 200 } });
        const seen = collect(subscriber);
        await subscriber.subscribeAsync({ 'size/#': { qos: 0 } });
        await wait(600);
        seen.length = 0;

        await publisher.publishAsync('size/small', 'x'.repeat(20));
        await publisher.publishAsync('size/big', 'y'.repeat(4000));
        await wait(900);

        assert.ok(
            seen.some(m => m.topic === 'size/small'),
            'a message below the limit must still arrive',
        );
        assert.ok(!seen.some(m => m.topic === 'size/big'), 'a message above the limit must not be sent');
        assert.ok(subscriber.connected, 'dropping it must not break the connection');
    });

    it('MQTT 5: "Receive Maximum" limits how many QoS 1 messages are in flight', async () => {
        const subscriber = await connect('extrasSlow', 5, { properties: { receiveMaximum: 1 } });
        const seen = collect(subscriber);

        // never acknowledge anything, so the single slot stays occupied
        const sendPacket = subscriber._sendPacket.bind(subscriber);
        subscriber._sendPacket = (packet: any, cb: any, cbStorePut: any) => {
            if (packet.cmd === 'puback') {
                cb?.();
                return;
            }
            return sendPacket(packet, cb, cbStorePut);
        };

        await subscriber.subscribeAsync({ 'flow/#': { qos: 1 } });
        await wait(600);
        seen.length = 0;

        await publisher.publishAsync('flow/a', '1', { qos: 1 });
        await wait(400);
        await publisher.publishAsync('flow/b', '2', { qos: 1 });
        await wait(900);

        assert.strictEqual(
            seen.length,
            1,
            `only one message may be in flight, got ${JSON.stringify(seen.map(m => m.topic))}`,
        );
    });
});

// MQTT 5 splits the old "clean session" flag: Clean Start says whether an earlier session is resumed,
// the session expiry interval how long it is kept after the connection ended (MQTT-5.0 3.1.2.4,
// 3.1.2.11.2). A DISCONNECT can change the interval and ask for the last will (MQTT-5.0 3.14).
describe('MQTT server: MQTT 5 sessions', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    this.timeout(15000);
    let suitePort: number;
    let publisher: any;
    const open: any[] = [];

    /** A connected client, the CONNACK it got and the payloads it received */
    interface Session {
        client: any;
        connack: any;
        seen: string[];
    }

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Connects a MQTT 5 client.
     *
     * @param clientId The client id
     * @param clean The "Clean Start" flag
     * @param sessionExpiryInterval The session expiry interval, not sent when undefined
     * @param options Extra connection options
     * @returns The client with its CONNACK and what it receives
     */
    function connect(
        clientId: string,
        clean: boolean,
        sessionExpiryInterval?: number,
        options?: Record<string, any>,
    ): Promise<Session> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolVersion: 5,
                clientId,
                clean,
                reconnectPeriod: 0,
                properties: sessionExpiryInterval === undefined ? {} : { sessionExpiryInterval },
                ...(options || {}),
            });
            open.push(client);
            const seen: string[] = [];
            client.on('message', (_topic: string, payload: Buffer) => seen.push(payload.toString()));
            client.on('connect', (connack: any) => resolve({ client, connack, seen }));
            client.on('error', reject);
        });
    }

    /**
     * Leaves a session with a subscription and one message that came while the client was offline.
     *
     * @param clientId The client id
     */
    async function leaveSession(clientId: string): Promise<void> {
        const { client } = await connect(clientId, true, 60);
        await client.subscribeAsync(`session/${clientId}`, { qos: 1 });
        await client.endAsync();
        await wait(100);
        await publisher.publishAsync(`session/${clientId}`, 'missed', { qos: 1 });
        await wait(200);
    }

    before('MQTT server (MQTT 5 sessions): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, sendInterval: 0 });
        server = new Server(adapter, {});
        await wait(300);
        publisher = (await connect('sessionPublisher', true)).client;
    });

    afterEach(() => {
        server.config.forceCleanSession = undefined;
    });

    after('MQTT server (MQTT 5 sessions): Stop server', done => {
        open.forEach(client => client.end(true));
        server.destroy(done);
    });

    it('Clean Start 0 resumes the session', async () => {
        await leaveSession('resume');
        const { connack, seen } = await connect('resume', false, 60);
        assert.strictEqual(connack.sessionPresent, true);
        await wait(400);
        assert.deepStrictEqual(seen, ['missed']);
    });

    it('Clean Start 1 discards the old session and starts a new one', async () => {
        await leaveSession('cleanStart');
        const { client, connack, seen } = await connect('cleanStart', true, 60);
        assert.strictEqual(connack.sessionPresent, false);
        await publisher.publishAsync('session/cleanStart', 'unsubscribed', { qos: 1 });
        await wait(400);
        assert.deepStrictEqual(seen, [], 'neither the queue nor the subscriptions of the old session are left');

        await client.endAsync();
        await wait(100);
        assert.strictEqual((await connect('cleanStart', false, 60)).connack.sessionPresent, true);
    });

    it('Clean Start 1 leaves the shared subscriptions of the connection it takes over', async () => {
        const first = await connect('cleanShared', true, 60);
        await first.client.subscribeAsync('$share/group/session/shared');
        const second = await connect('cleanShared', true, 60);
        await wait(200);
        await publisher.publishAsync('session/shared', 'x');
        await wait(300);
        assert.deepStrictEqual(second.seen, []);
    });

    it('Clean Start 0 without expiry interval resumes the session, which then ends with the connection', async () => {
        await leaveSession('lastTime');
        const { client, connack, seen } = await connect('lastTime', false);
        assert.strictEqual(connack.sessionPresent, true);
        await wait(400);
        assert.deepStrictEqual(seen, ['missed']);

        await client.endAsync();
        await wait(100);
        assert.strictEqual((await connect('lastTime', false, 60)).connack.sessionPresent, false);
    });

    it('the session expires after the interval of the client', async () => {
        const { client } = await connect('expiring', true, 1);
        await client.endAsync();
        await wait(1300);
        assert.strictEqual((await connect('expiring', false, 1)).connack.sessionPresent, false);
    });

    it('the interval starts when the connection ends, not before', async () => {
        const { client } = await connect('longConnected', true, 1);
        await wait(2500); // longer than the interval and the check for old sessions
        await client.endAsync();
        await wait(100);
        assert.strictEqual((await connect('longConnected', false, 1)).connack.sessionPresent, true);
    });

    it('the CONNACK names the interval only if the broker keeps the session for another time', async () => {
        const forever = await connect('intervalForever', true, 0xffffffff);
        assert.strictEqual(
            forever.connack.properties.sessionExpiryInterval,
            24 * 3600,
            'storeClientsTime is the limit',
        );
        const short = await connect('intervalShort', true, 60);
        assert.strictEqual(short.connack.properties.sessionExpiryInterval, undefined);
    });

    it('"Force clean session" still overrules the client', async () => {
        await leaveSession('forced');
        server.config.forceCleanSession = 'keep';
        const kept = await connect('forced', true, 0);
        assert.strictEqual(kept.connack.sessionPresent, true);
        assert.strictEqual(kept.connack.properties.sessionExpiryInterval, 24 * 3600);

        server.config.forceCleanSession = 'clean';
        const cleaned = await connect('forced', false, 60);
        assert.strictEqual(cleaned.connack.sessionPresent, false);
        assert.strictEqual(cleaned.connack.properties.sessionExpiryInterval, 0);
    });

    it('a DISCONNECT can end the session', async () => {
        const { client } = await connect('endSession', true, 60);
        await client.endAsync(false, { properties: { sessionExpiryInterval: 0 } });
        await wait(100);
        assert.strictEqual((await connect('endSession', false, 60)).connack.sessionPresent, false);
    });

    it('a DISCONNECT that wants to keep a session the CONNECT did not ask for is a protocol error', async () => {
        const { client } = await connect('lateWish', true);
        const reasons: number[] = [];
        client.on('disconnect', (packet: any) => reasons.push(packet.reasonCode));
        client._sendPacket({ cmd: 'disconnect', reasonCode: 0, properties: { sessionExpiryInterval: 60 } });
        await wait(300);
        assert.deepStrictEqual(reasons, [0x82]);
        assert.strictEqual((await connect('lateWish', false, 60)).connack.sessionPresent, false);
    });

    it('the will is published after a DISCONNECT with reason 0x04, but not after a normal one', async () => {
        const watcher = await connect('willWatcher', true);
        await watcher.client.subscribeAsync('session/will');
        for (const reasonCode of [0x00, 0x04]) {
            const { client } = await connect('willSender', true, 0, {
                will: { topic: 'session/will', payload: `reason ${reasonCode}`, qos: 0, retain: false },
            });
            await wait(200);
            await client.endAsync(false, { reasonCode });
            await wait(300);
        }
        assert.deepStrictEqual(watcher.seen, ['reason 4']);
    });

    it('a QoS 1 message above the maximum packet size does not wait for an acknowledgement', async () => {
        const options = { properties: { maximumPacketSize: 200, receiveMaximum: 1, sessionExpiryInterval: 60 } };
        const online = await connect('tooLarge', true, 60, options);
        await online.client.subscribeAsync('session/size/#', { qos: 1 });
        await publisher.publishAsync('session/size/big', 'x'.repeat(4000), { qos: 1 });
        await wait(200);
        await publisher.publishAsync('session/size/small', 'small', { qos: 1 });
        await wait(300);
        assert.deepStrictEqual(online.seen, ['small'], 'the big message must not occupy the only slot');
        assert.strictEqual(server.clients.tooLarge._messages.length, 0);

        // the same for a message that waited for the client
        await online.client.endAsync();
        await wait(100);
        await publisher.publishAsync('session/size/big', 'y'.repeat(4000), { qos: 1 });
        await publisher.publishAsync('session/size/small', 'later', { qos: 1 });
        const back = await connect('tooLarge', false, 60, options);
        await wait(400);
        assert.deepStrictEqual(back.seen, ['later']);
        assert.strictEqual(server.clients.tooLarge._messages.length, 0);
    });

    it('the maximum packet size counts the whole packet with its properties', async () => {
        const { client } = await connect('exactSize', true, 0, { properties: { maximumPacketSize: 200 } });
        const sizes: number[] = [];
        // "length" is without the fixed header: packet type and two bytes for the length itself
        client.on('message', (_topic: string, _payload: Buffer, packet: any) => sizes.push(packet.length + 3));
        await client.subscribeAsync('session/exact', { qos: 0, properties: { subscriptionIdentifier: 5 } });
        for (let length = 175; length <= 195; length++) {
            await publisher.publishAsync('session/exact', 'x'.repeat(length));
        }
        await wait(300);
        assert.strictEqual(Math.max(...sizes), 200);
        assert.ok(client.connected, 'mqtt.js closes the connection when a packet is too large');
    });
});

// MQTT 5 shared subscriptions (MQTT-5.0 4.8.2): every message matching the filter goes to exactly
// one member of the group, while normal subscriptions and other groups are unaffected.
describe('MQTT server: shared subscriptions', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(30000);
    let suitePort: number;
    const open: any[] = [];
    let publisher: any;

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Connects a real mqtt.js client and remembers it for the cleanup.
     *
     * @param clientId The client id
     * @returns The connected client
     */
    function connect(clientId: string): Promise<any> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolId: 'MQTT',
                protocolVersion: 5,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
            });
            open.push(client);
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', () => {
                clearTimeout(timer);
                resolve(client);
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /**
     * Records the topics a client receives.
     *
     * @param client The receiving client
     * @returns The (growing) list of received topics
     */
    function collect(client: any): string[] {
        const seen: string[] = [];
        client.on('message', (topic: string) => seen.push(topic));
        return seen;
    }

    before('MQTT server (shared): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, publishOnSubscribe: true });
        server = new Server(adapter, states);
        await wait(300);
        publisher = await connect('sharePublisher');
    });

    after('MQTT server (shared): Stop server', done => {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        server.destroy(done);
    });

    it('a group splits the messages, each one delivered exactly once', async () => {
        const a = await connect('shareA');
        const b = await connect('shareB');
        const seenA = collect(a);
        const seenB = collect(b);

        await a.subscribeAsync({ '$share/grp/share/work': { qos: 0 } });
        await b.subscribeAsync({ '$share/grp/share/work': { qos: 0 } });
        await wait(600);
        seenA.length = 0;
        seenB.length = 0;

        for (let i = 0; i < 6; i++) {
            await publisher.publishAsync('share/work', `m${i}`);
            await wait(220);
        }
        await wait(700);

        assert.strictEqual(seenA.length + seenB.length, 6, 'every message must be delivered exactly once');
        assert.ok(seenA.length > 0 && seenB.length > 0, 'both members must get a share');
    });

    it('a normal subscription is not affected by the group', async () => {
        const a = await connect('shareNormalA');
        const b = await connect('shareNormalB');
        const plain = await connect('sharePlain');
        const seenA = collect(a);
        const seenB = collect(b);
        const seenPlain = collect(plain);

        await a.subscribeAsync({ '$share/grp2/share/mixed': { qos: 0 } });
        await b.subscribeAsync({ '$share/grp2/share/mixed': { qos: 0 } });
        await plain.subscribeAsync({ 'share/mixed': { qos: 0 } });
        await wait(600);
        seenA.length = 0;
        seenB.length = 0;
        seenPlain.length = 0;

        await publisher.publishAsync('share/mixed', 'x');
        await wait(800);

        assert.strictEqual(seenPlain.length, 1, 'the normal subscriber must get the message');
        assert.strictEqual(seenA.length + seenB.length, 1, 'the group must get it exactly once');
    });

    it('two groups each receive their own copy', async () => {
        const a = await connect('shareTwoA');
        const b = await connect('shareTwoB');
        const seenA = collect(a);
        const seenB = collect(b);

        await a.subscribeAsync({ '$share/left/share/two': { qos: 0 } });
        await b.subscribeAsync({ '$share/right/share/two': { qos: 0 } });
        await wait(600);
        seenA.length = 0;
        seenB.length = 0;

        await publisher.publishAsync('share/two', 'x');
        await wait(800);

        assert.strictEqual(seenA.length, 1, 'the first group must get a copy');
        assert.strictEqual(seenB.length, 1, 'the second group must get its own copy');
    });

    it('unsubscribing leaves the group', async () => {
        const a = await connect('shareLeaveA');
        const b = await connect('shareLeaveB');
        const seenA = collect(a);
        const seenB = collect(b);

        await a.subscribeAsync({ '$share/grp3/share/leave': { qos: 0 } });
        await b.subscribeAsync({ '$share/grp3/share/leave': { qos: 0 } });
        await wait(600);

        await b.unsubscribeAsync('$share/grp3/share/leave');
        await wait(500);
        seenA.length = 0;
        seenB.length = 0;

        for (let i = 0; i < 4; i++) {
            await publisher.publishAsync('share/leave', `n${i}`);
            await wait(200);
        }
        await wait(700);

        assert.strictEqual(seenB.length, 0, 'the client that left must not get anything any more');
        assert.strictEqual(seenA.length, 4, 'the remaining member must get everything');
    });

    it('a shared subscribe does not deliver the stored value', async () => {
        const id = 'mqtt.0.share.known';
        states[id] = { val: 'stored', ack: true };
        await adapter.setForeignObjectAsync(id, {
            type: 'state',
            common: { name: 'known', type: 'string', read: true, write: true, role: 'variable' },
            native: { topic: 'share/known' },
        });
        await adapter.setForeignStateAsync(id, 'stored');

        const client = await connect('shareRetained');
        const seen = collect(client);
        await client.subscribeAsync({ '$share/grp4/share/known': { qos: 0 } });
        await wait(900);

        assert.deepStrictEqual(seen, [], 'a shared subscription must not get the value on subscribe');
    });

    it('"No Local" on a shared subscription is a protocol error', async () => {
        const client = await connect('shareNoLocal');
        client.subscribe({ '$share/grp5/share/nl': { qos: 0, nl: true } }, () => {
            /* the broker closes the connection instead of answering */
        });
        await wait(900);

        assert.strictEqual(client.connected, false, 'the connection must be closed');
    });
});

// MQTT 5 enhanced authentication (MQTT-5.0 4.12) with SCRAM-SHA-256: the password never travels
// over the wire, both sides prove to each other that they know it.
describe('MQTT server: enhanced authentication', function () {
    const net = require('node:net');
    const crypto = require('node:crypto');
    const Connection = require('../build/lib/MqttConnection').default;
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(30000);
    let suitePort: number;

    const USER = 'user';
    const PASS = 'pass!?#1';

    const hmac = (key: Buffer, data: string): Buffer => crypto.createHmac('sha256', key).update(data).digest();
    const sha256 = (data: Buffer): Buffer => crypto.createHash('sha256').update(data).digest();
    const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((value: number, i: number) => value ^ b[i]));

    /**
     * A SCRAM-SHA-256 client, written from the RFC rather than reusing the server code.
     *
     * @param username The user name to authenticate as
     * @param password The password to prove
     * @returns The first message, the final message builder and the expected server signature
     */
    function scramClient(
        username: string,
        password: string,
    ): { first: Buffer; final: (serverFirst: Buffer) => Buffer; serverSignature: () => string } {
        const gs2 = 'n,,';
        const clientFirstBare = `n=${username},r=${crypto.randomBytes(18).toString('base64')}`;
        let expected = '';
        return {
            first: Buffer.from(gs2 + clientFirstBare, 'utf8'),
            final(serverFirstBuffer: Buffer): Buffer {
                const serverFirst = serverFirstBuffer.toString('utf8');
                const attrs: Record<string, string> = {};
                for (const part of serverFirst.split(',')) {
                    attrs[part[0]] = part.substring(2);
                }
                const salted = crypto.pbkdf2Sync(
                    Buffer.from(password, 'utf8'),
                    Buffer.from(attrs.s, 'base64'),
                    parseInt(attrs.i, 10),
                    32,
                    'sha256',
                );
                const clientKey = hmac(salted, 'Client Key');
                const withoutProof = `c=${Buffer.from(gs2).toString('base64')},r=${attrs.r}`;
                const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
                const proof = xor(clientKey, hmac(sha256(clientKey), authMessage));
                expected = hmac(hmac(salted, 'Server Key'), authMessage).toString('base64');
                return Buffer.from(`${withoutProof},p=${proof.toString('base64')}`, 'utf8');
            },
            serverSignature: () => expected,
        };
    }

    /**
     * Runs a complete CONNECT + AUTH exchange against the broker.
     *
     * @param clientId The client id
     * @param username The user name to authenticate as
     * @param password The password to prove
     * @param method The authentication method to announce
     * @returns What the broker answered
     */
    function authenticate(
        clientId: string,
        username: string,
        password: string,
        method = 'SCRAM-SHA-256',
    ): Promise<{ reasonCode: number | null; serverVerified: boolean }> {
        return new Promise(resolve => {
            const stream = net.createConnection(suitePort, '127.0.0.1');
            const connection = new Connection(stream);
            const scram = scramClient(username, password);
            const result: { reasonCode: number | null; serverVerified: boolean } = {
                reasonCode: null,
                serverVerified: false,
            };
            let done = false;
            const finish = (): void => {
                if (!done) {
                    done = true;
                    try {
                        stream.destroy();
                    } catch {
                        /* ignore */
                    }
                    resolve(result);
                }
            };

            stream.on('connect', () =>
                connection.connect({
                    clientId,
                    protocolId: 'MQTT',
                    protocolVersion: 5,
                    clean: true,
                    keepalive: 0,
                    properties: { authenticationMethod: method, authenticationData: scram.first },
                }),
            );

            connection.on('auth', (packet: any) => {
                try {
                    connection.auth({
                        reasonCode: 0x18,
                        properties: {
                            authenticationMethod: method,
                            authenticationData: scram.final(packet.properties.authenticationData),
                        },
                    });
                } catch {
                    finish();
                }
            });

            connection.on('connack', (packet: any) => {
                result.reasonCode = packet.reasonCode;
                const data = packet.properties?.authenticationData;
                if (data && scram.serverSignature()) {
                    result.serverVerified = data.toString('utf8') === `v=${scram.serverSignature()}`;
                }
                setTimeout(finish, 150);
            });

            connection.on('close', finish);
            stream.on('error', finish);
            setTimeout(finish, 8000);
        });
    }

    before('MQTT server (auth): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, user: USER, pass: PASS });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (auth): Stop server', done => {
        server.destroy(done);
    });

    it('accepts the correct credentials and proves itself in return', async () => {
        const result = await authenticate('scramGood', USER, PASS);
        assert.strictEqual(result.reasonCode, 0, 'the connection must be accepted');
        assert.ok(result.serverVerified, 'the CONNACK must carry a valid server-final message');
    });

    it('rejects a wrong password with "not authorized"', async () => {
        const result = await authenticate('scramBadPassword', USER, 'wrong');
        assert.strictEqual(result.reasonCode, 0x87);
    });

    it('rejects a wrong user name the same way', async () => {
        const result = await authenticate('scramBadUser', 'nobody', PASS);
        assert.strictEqual(result.reasonCode, 0x87, 'a wrong user must not be distinguishable from a wrong password');
    });

    it('answers an unsupported method with "bad authentication method"', async () => {
        const result = await authenticate('scramBadMethod', USER, PASS, 'SCRAM-SHA-1');
        assert.strictEqual(result.reasonCode, 0x8c);
    });

    it('still accepts a plain MQTT 3.1.1 login', done => {
        const stream = net.createConnection(suitePort, '127.0.0.1');
        const connection = new Connection(stream);
        let finished = false;
        const finish = (err?: any): void => {
            if (!finished) {
                finished = true;
                try {
                    stream.destroy();
                } catch {
                    /* ignore */
                }
                done(err);
            }
        };

        stream.on('connect', () =>
            connection.connect({
                clientId: 'plainLogin',
                protocolId: 'MQTT',
                protocolVersion: 4,
                clean: true,
                keepalive: 0,
                username: USER,
                password: Buffer.from(PASS),
            }),
        );
        connection.on('connack', (packet: any) => {
            try {
                assert.strictEqual(packet.returnCode, 0, 'username and password must keep working');
                finish();
            } catch (e) {
                finish(e);
            }
        });
        stream.on('error', finish);
        setTimeout(() => finish(new Error('no CONNACK')), 8000);
    });

    it('rejects a plain login with a wrong password', done => {
        const stream = net.createConnection(suitePort, '127.0.0.1');
        const connection = new Connection(stream);
        let finished = false;
        const finish = (err?: any): void => {
            if (!finished) {
                finished = true;
                try {
                    stream.destroy();
                } catch {
                    /* ignore */
                }
                done(err);
            }
        };

        stream.on('connect', () =>
            connection.connect({
                clientId: 'plainWrong',
                protocolId: 'MQTT',
                protocolVersion: 4,
                clean: true,
                keepalive: 0,
                username: USER,
                password: Buffer.from('nope'),
            }),
        );
        connection.on('connack', (packet: any) => {
            try {
                // the rejection has to reach the client, not be cut off by the closing socket
                assert.strictEqual(packet.returnCode, 4, 'bad user name or password');
                finish();
            } catch (e) {
                finish(e);
            }
        });
        stream.on('error', finish);
        setTimeout(() => finish(new Error('no CONNACK')), 8000);
    });
});

// Every QoS 1/2 PUBLISH the broker sends must carry its own packet identifier (MQTT-2.3.1-2).
// Before, all messages got the same ID, so PUBACKs could not be matched and unacknowledged
// messages piled up and were retransmitted endlessly.
describe('MQTT server: packet identifiers', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    before('MQTT server (packet ids): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 1, onchange: true });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (packet ids): Stop server', done => {
        server.destroy(done);
    });

    it('uses a new packet identifier for every QoS 1 message and clears the queue on PUBACK', async () => {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            protocolVersion: 4,
            clientId: 'packetIds',
            clean: true,
            reconnectPeriod: 0,
        });
        const ids: number[] = [];
        client.on('packetreceive', (packet: any) => packet.cmd === 'publish' && ids.push(packet.messageId));
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
        await new Promise<void>(resolve => client.subscribe('pid/#', { qos: 1 }, () => resolve()));

        for (let i = 0; i < 5; i++) {
            const id = `mqtt.0.pid.v${i}`;
            await adapter.setForeignObjectAsync(id, {
                _id: id,
                type: 'state',
                common: { name: id, type: 'number', role: 'value', read: true, write: true },
                native: { topic: `pid/v${i}` },
            });
            await adapter.setForeignStateAsync(id, i, true);
            server.onStateChange(id, { val: i, ack: true });
        }

        await new Promise<void>(resolve => setTimeout(resolve, 500));
        client.end(true);

        assert.strictEqual(ids.length, 5);
        assert.strictEqual(new Set(ids).size, ids.length, `duplicate packet ids: ${JSON.stringify(ids)}`);
        assert.strictEqual(server.clients?.packetIds?._messages?.length ?? 0, 0);
    });

    it('skips a large block of identifiers in flight without searching the queue for every value', () => {
        // 30000 unacknowledged messages with consecutive identifiers (1000-30999), the counter has
        // wrapped and stands at the first of them
        const queue = { _messages: [] as any[], _pendingMessages: [] as any[] };
        for (let i = 0; i < 30000; i++) {
            if (i !== 20000) {
                queue._messages.push({ cmd: 'publish', messageId: 1000 + i, topic: 't', payload: '1' });
            }
        }
        // 21000 is only used by an inbound QoS 2 message, i.e. an identifier of the client: still free
        queue._messages.push({ cmd: 'pubrel', messageId: 21000, topic: 't', payload: '1' });
        server.messageId = 1000;

        const start = Date.now();
        const first = server.getNextMessageId(queue);
        const elapsed = Date.now() - start;
        assert.strictEqual(first, 21000, 'the free identifier in the block is used');
        assert.ok(elapsed < 100, `handing out one identifier took ${elapsed} ms`);

        queue._messages.push({ cmd: 'publish', messageId: first, topic: 't', payload: '1' });
        assert.strictEqual(server.getNextMessageId(queue), 31000, 'the next one comes after the block');
    });
});

// The identifiers of the broker and of the client are separate, the counter must not hand out an
// identifier that is still in flight, and an unacknowledged message keeps its identifier when it
// is sent again after a reconnect (MQTT-2.3.1-2, MQTT-4.4.0-1).
describe('MQTT server: packet identifiers of both directions', function () {
    const net = require('node:net');
    const Connection = require('../build/lib/MqttConnection').default;
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    type RawClient = {
        connection: any;
        next: (cmd: string, timeout?: number) => Promise<any>;
        close: () => void;
    };

    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    /**
     * Connects a client that acknowledges nothing by itself, so the test decides what goes back.
     *
     * @param clientId The client id
     * @param clean Whether to start a clean session
     * @returns The connected client
     */
    function rawClient(clientId: string, clean = true): Promise<RawClient> {
        return new Promise((resolve, reject) => {
            const stream = net.createConnection(suitePort, '127.0.0.1');
            const connection = new Connection(stream);
            const received: any[] = [];
            const waiting: { cmd: string; resolve: (packet: any) => void }[] = [];
            for (const cmd of ['connack', 'suback', 'publish', 'puback', 'pubrec', 'pubrel', 'pubcomp']) {
                connection.on(cmd, (packet: any) => {
                    const pos = waiting.findIndex(w => w.cmd === packet.cmd);
                    if (pos !== -1) {
                        waiting.splice(pos, 1)[0].resolve(packet);
                    } else {
                        received.push(packet);
                    }
                });
            }
            const next = (cmd: string, timeout = 2000): Promise<any> =>
                new Promise((resolveNext, rejectNext) => {
                    const pos = received.findIndex(p => p.cmd === cmd);
                    if (pos !== -1) {
                        resolveNext(received.splice(pos, 1)[0]);
                        return;
                    }
                    const entry = { cmd, resolve: resolveNext };
                    waiting.push(entry);
                    setTimeout(() => {
                        const i = waiting.indexOf(entry);
                        if (i !== -1) {
                            waiting.splice(i, 1);
                            rejectNext(new Error(`no ${cmd} received`));
                        }
                    }, timeout);
                });
            const close = (): void => {
                try {
                    stream.destroy();
                } catch {
                    /* ignore */
                }
            };
            stream.on('error', reject);
            stream.on('connect', () =>
                connection.connect({ clientId, protocolId: 'MQTT', protocolVersion: 4, clean, keepalive: 0 }),
            );
            next('connack').then(() => resolve({ connection, next, close }), reject);
        });
    }

    async function subscribe(client: RawClient, topic: string): Promise<void> {
        client.connection.subscribe({ messageId: 1, subscriptions: [{ topic, qos: 1 }] });
        await client.next('suback');
    }

    async function sendState(topic: string, val: number): Promise<void> {
        const id = `mqtt.0.${topic.replace(/\//g, '.')}`;
        await adapter.setForeignObjectAsync(id, {
            _id: id,
            type: 'state',
            common: { name: id, type: 'number', role: 'value', read: true, write: true },
            native: { topic },
        });
        await adapter.setForeignStateAsync(id, val, true);
        server.onStateChange(id, { val, ack: true });
    }

    before('MQTT server (both directions): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 1 });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (both directions): Stop server', done => {
        server.destroy(done);
    });

    it('takes an inbound QoS 2 message whose identifier is in flight to the client', async () => {
        const client = await rawClient('bothDirections');
        await subscribe(client, 'dir/out');
        await sendState('dir/out', 1);
        const out = await client.next('publish'); // not acknowledged yet

        // the client happens to use the same identifier for a message of its own
        client.connection.publish({ topic: 'dir/in', payload: '42', qos: 2, messageId: out.messageId, retain: false });
        const pubrec = await client.next('pubrec');
        assert.strictEqual(pubrec.messageId, out.messageId);
        client.connection.pubrel({ messageId: out.messageId });
        await client.next('pubcomp');
        await delay(100);

        const state = await adapter.getForeignStateAsync('mqtt.0.dir.in');
        assert.strictEqual(state?.val, 42, 'the inbound message must not be dropped as a duplicate');
        const queue = server.clients.bothDirections._messages;
        assert.ok(
            queue.some((m: any) => m.cmd === 'publish' && m.messageId === out.messageId),
            'the PUBREL must not take the outbound message away',
        );

        client.connection.puback({ messageId: out.messageId });
        await delay(100);
        assert.strictEqual(server.clients.bothDirections._messages.length, 0);
        client.close();
    });

    it('does not hand out an identifier that is still in flight after the counter wrapped', async () => {
        const client = await rawClient('wrapAround');
        await subscribe(client, 'wrap/#');

        server.messageId = 65535;
        await sendState('wrap/a', 1);
        const first = await client.next('publish'); // not acknowledged
        assert.strictEqual(first.messageId, 65535);

        // as if the counter went round once while the message waits
        server.messageId = 65535;
        await sendState('wrap/b', 2);
        const second = await client.next('publish');
        assert.strictEqual(second.messageId, 1, 'the identifier in flight must be skipped');
        client.close();
    });

    it('sends an unacknowledged message again with its identifier after a reconnect', async () => {
        let client = await rawClient('resendSameId', false);
        await subscribe(client, 'again/#');
        await sendState('again/a', 7);
        const first = await client.next('publish');
        client.close();
        await delay(200);

        client = await rawClient('resendSameId', false);
        const again = await client.next('publish', 3000);
        assert.strictEqual(again.topic, 'again/a');
        assert.strictEqual(again.messageId, first.messageId, 'the message has to keep its packet identifier');
        client.connection.puback({ messageId: again.messageId });
        await delay(100);
        assert.strictEqual(server.clients.resendSameId._messages.length, 0);
        client.close();
    });
});

// An empty payload deletes a value. It must go out as an empty payload again and not as "null" or
// "NaN", otherwise a client that deletes its retained topics gets values back (#682).
describe('MQTT server: deleted values', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    before('MQTT server (deleted values): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 1, onchange: true });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (deleted values): Stop server', done => {
        server.destroy(done);
    });

    it('forwards an empty retained payload as empty payload and keeps the type of the state', async () => {
        const id = 'mqtt.0.del.num';
        await adapter.setForeignObjectAsync(id, {
            _id: id,
            type: 'state',
            common: { name: id, type: 'number', role: 'value', read: true, write: true },
            native: { topic: 'del/num' },
        });
        await adapter.setForeignStateAsync(id, 5, true);

        const connect = async (clientId: string, received: Buffer[]): Promise<any> => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolVersion: 4,
                clientId,
                clean: true,
                reconnectPeriod: 0,
            });
            client.on('message', (topic: string, payload: Buffer) => topic === 'del/num' && received.push(payload));
            await new Promise<void>(resolve => client.on('connect', () => resolve()));
            await new Promise<void>(resolve => client.subscribe('del/#', { qos: 1 }, () => resolve()));
            return client;
        };
        const toDeleter: Buffer[] = [];
        const toWatcher: Buffer[] = [];
        const deleter = await connect('deleter', toDeleter);
        const watcher = await connect('watcher', toWatcher);

        // forwarded to the other client right away
        await new Promise<void>(resolve => deleter.publish('del/num', '', { qos: 1, retain: true }, () => resolve()));
        await new Promise<void>(resolve => setTimeout(resolve, 300));

        const state = await adapter.getForeignStateAsync(id);
        assert.strictEqual(state?.val, null, 'an empty payload deletes the value');
        const obj = await adapter.getForeignObjectAsync(id);
        assert.strictEqual(obj?.common.type, 'number', 'a deleted value must not change the type');
        assert.strictEqual(toWatcher.length, 1, 'the other client gets the deletion');

        // the state change of ioBroker, which also brings the deletion back to the deleter
        server.onStateChange(id, { val: null, ack: true });
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        deleter.end(true);
        watcher.end(true);

        assert.strictEqual(toDeleter.length, 1, 'the deleter gets the state change');
        assert.strictEqual(toWatcher.length, 2, 'the other client gets the state change');
        for (const payload of [...toDeleter, ...toWatcher]) {
            assert.strictEqual(payload.length, 0, `expected an empty payload, got "${payload.toString()}"`);
        }
    });

    it('warns only once about a topic that is too long', async () => {
        const warnings: string[] = [];
        const warn = adapter.log.warn;
        adapter.log.warn = (text: string): void => {
            warnings.push(text);
            warn(text);
        };
        adapter.config.maxTopicLength = 30;

        try {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolVersion: 4,
                clientId: 'longTopics',
                clean: true,
                reconnectPeriod: 0,
            });
            await new Promise<void>(resolve => client.on('connect', () => resolve()));
            const topic = 'long/this_topic_is_longer_than_thirty';
            for (let i = 0; i < 3; i++) {
                await new Promise<void>(resolve => client.publish(topic, String(i), { qos: 1 }, () => resolve()));
            }
            await new Promise<void>(resolve => setTimeout(resolve, 200));
            client.end(true);

            const tooLong = warnings.filter(text => text.includes('too long'));
            assert.strictEqual(tooLong.length, 1, JSON.stringify(tooLong));
            assert.ok(tooLong[0].includes('Maximum topic name length'), 'the warning has to name the setting');
            assert.ok(
                !(await adapter.getForeignObjectAsync('mqtt.0.long.this_topic_is_longer_than_thirty')),
                'no state for an ignored topic',
            );
        } finally {
            adapter.log.warn = warn;
            delete adapter.config.maxTopicLength;
        }
    });
});

// "Ignored topics" must stop the broker from creating states for matching topics, also when the
// list is written with spaces after the commas and with a "*" in the middle of an entry (#429).
describe('MQTT server: ignored topics', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    before('MQTT server (ignored topics): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({
            port: suitePort,
            defaultQoS: 0,
            onchange: true,
            ignoredTopics: 'instar.all.alarm.*, homeassistant/#, evcc.loadpoints.*.planSoc',
        });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (ignored topics): Stop server', done => {
        server.destroy(done);
    });

    it('does not create states for ignored topics and keeps all others', async () => {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            protocolVersion: 4,
            clientId: 'ignoredTopics',
            reconnectPeriod: 0,
        });
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
        for (const topic of [
            'instar/all/alarm/motion',
            'homeassistant/sensor/temp',
            'evcc/loadpoints/1/planSoc',
            'evcc/loadpoints/1/mode',
            'keep/me',
        ]) {
            client.publish(topic, '1', { qos: 1 });
        }
        await new Promise<void>(resolve => setTimeout(resolve, 500));
        client.end(true);

        const exists = async (id: string): Promise<boolean> => !!(await adapter.getForeignObjectAsync(`mqtt.0.${id}`));
        assert.strictEqual(await exists('instar.all.alarm.motion'), false);
        assert.strictEqual(await exists('homeassistant.sensor.temp'), false);
        assert.strictEqual(await exists('evcc.loadpoints.1.planSoc'), false);
        assert.strictEqual(await exists('evcc.loadpoints.1.mode'), true);
        assert.strictEqual(await exists('keep.me'), true);
    });
});

// "Do not replay topics": the stored value of a command topic (e.g. "restart") must not be handed
// out again on subscribe or on connect, otherwise a device runs it on every reconnect (#709).
// Messages published later still have to pass.
describe('MQTT server: topics that are not replayed', function () {
    const mqtt = require('mqtt');
    this.timeout(20000);
    const open: any[] = [];
    let adapter: Adapter;
    let server: any;
    let suitePort: number;
    let states: Record<string, any>;

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Starts a server that already knows a command and a normal value, the command first.
     * The order matters for "publish own states on connect", which sends one state after the other.
     *
     * @param config The settings of this suite
     */
    async function start(config: Record<string, any>): Promise<void> {
        suitePort = ++port;
        states = {};
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, sendOnStartInterval: 200, ...config });
        server = new Server(adapter, states);
        await wait(300);
        for (const name of ['restart', 'volume']) {
            const id = `mqtt.0.noreplay.dev.${name}`;
            states[id] = { val: 'stored', ack: true };
            await adapter.setForeignObjectAsync(id, {
                type: 'state',
                common: { name, type: 'string', read: true, write: true, role: 'variable' },
                native: { topic: `noreplay/dev/${name}` },
            });
            await adapter.setForeignStateAsync(id, 'stored');
        }
    }

    function stop(done: () => void): void {
        for (const client of open.splice(0)) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        server.destroy(done);
    }

    /**
     * Connects a real mqtt.js client (MQTT 3.1.1) and remembers it for the cleanup.
     *
     * @param clientId The client id
     * @returns The connected client
     */
    function connect(clientId: string): Promise<any> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolVersion: 4,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
            });
            open.push(client);
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', () => {
                clearTimeout(timer);
                resolve(client);
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /**
     * Records the topics a client receives.
     *
     * @param client The receiving client
     * @returns The (growing) list of received topics
     */
    function collect(client: any): string[] {
        const seen: string[] = [];
        client.on('message', (topic: string) => seen.push(topic));
        return seen;
    }

    describe('on subscribe', () => {
        before('MQTT server (no replay): Start server', () =>
            start({ publishOnSubscribe: true, noReplayTopics: '*.restart' }),
        );
        after('MQTT server (no replay): Stop server', stop);

        it('does not replay the stored value of an excluded topic, but of all others', async () => {
            const client = await connect('noReplayExact');
            const seen = collect(client);
            await client.subscribeAsync(['noreplay/dev/restart', 'noreplay/dev/volume']);
            await wait(900);

            assert.ok(seen.includes('noreplay/dev/volume'), 'the other topic must still be replayed');
            assert.ok(!seen.includes('noreplay/dev/restart'), 'the excluded topic must not be replayed');
        });

        it('applies to a wildcard subscription too', async () => {
            const client = await connect('noReplayWildcard');
            const seen = collect(client);
            await client.subscribeAsync('noreplay/#');
            await wait(900);

            assert.ok(seen.includes('noreplay/dev/volume'), 'the other topic must still be replayed');
            assert.ok(!seen.includes('noreplay/dev/restart'), 'the excluded topic must not be replayed');
        });

        it('still forwards a message that is published later', async () => {
            const subscriber = await connect('noReplayLiveSub');
            const seen = collect(subscriber);
            await subscriber.subscribeAsync('noreplay/#');
            await wait(700);
            seen.length = 0;

            const publisher = await connect('noReplayLivePub');
            await publisher.publishAsync('noreplay/dev/restart', 'now');
            await wait(900);

            assert.ok(seen.includes('noreplay/dev/restart'), 'a live message must not be filtered');
        });
    });

    describe('on connect', () => {
        before('MQTT server (no replay, connect): Start server', () =>
            start({ publishAllOnStart: true, noReplayTopics: 'noreplay.dev.restart' }),
        );
        after('MQTT server (no replay, connect): Stop server', stop);

        it('skips the excluded topic and goes on with the next one', async () => {
            const client = await connect('noReplayOnStart');
            const seen = collect(client);
            await client.subscribeAsync('noreplay/#');
            await wait(1500);

            assert.ok(
                seen.includes('noreplay/dev/volume'),
                'the state after the excluded one must still be sent (the chain must go on)',
            );
            assert.ok(!seen.includes('noreplay/dev/restart'), 'the excluded topic must not be sent on connect');
        });
    });

    describe('with an empty list', () => {
        before('MQTT server (no replay, empty): Start server', () =>
            start({ publishOnSubscribe: true, publishAllOnStart: true, noReplayTopics: '' }),
        );
        after('MQTT server (no replay, empty): Stop server', stop);

        it('replays everything like before', async () => {
            const client = await connect('noReplayEmpty');
            const seen = collect(client);
            await client.subscribeAsync('noreplay/#');
            await wait(1500);

            assert.ok(seen.includes('noreplay/dev/restart'), 'nothing is excluded, the command is replayed');
            assert.ok(seen.includes('noreplay/dev/volume'), 'nothing is excluded, the value is replayed');
        });
    });
});

// A client ID with characters that are not allowed in an object ID (here binary data and "*")
// must still get a valid "info.clients" object instead of "Cannot update client objects: Invalid ID" (#493).
describe('MQTT server: client objects for unusual client IDs', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;
    const errors: string[] = [];

    before('MQTT server (client objects): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true });
        adapter.log.error = (text: string): void => {
            errors.push(text);
        };
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (client objects): Stop server', done => {
        server.destroy(done);
    });

    it('creates a valid object ID below info.clients', async () => {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            protocolVersion: 4,
            clientId: 'esp*1.\u0003\u0003kitchen',
            reconnectPeriod: 0,
        });
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
        // the client objects are updated 1 s after a connect
        await new Promise<void>(resolve => setTimeout(resolve, 1500));
        client.end(true);

        const obj = await adapter.getObjectAsync('info.clients.esp_1__kitchen');
        assert.ok(obj, 'client object was not created');
        assert.deepStrictEqual(errors, []);
    });
});

// Client objects (#518): only states that change are written, the time a client went offline is kept
// in native.lastSeen, and objects of clients that did not connect for a while are removed.
describe('MQTT server: client objects cleanup', function () {
    const mqtt = require('mqtt');
    const DAY = 24 * 3600 * 1000;
    this.timeout(15000);

    /** Creates a client object as an older or the current version left it behind */
    async function addClientObject(
        adapter: Adapter,
        name: string,
        offlineSince: number,
        withLastSeen: boolean,
        custom?: Record<string, any>,
    ): Promise<void> {
        await adapter.setObjectAsync(`info.clients.${name}`, {
            type: 'state',
            common: { name, role: 'indicator.reachable', type: 'boolean', read: true, write: false, custom },
            native: withLastSeen ? { ip: '10.0.0.1', lastSeen: offlineSince } : { ip: '10.0.0.1' },
        } as any);
        await adapter.setStateAsync(`info.clients.${name}`, false, true);
        // the simulator stamps "now"; the age of the state is what an object without lastSeen falls back to
        const state = (await adapter.getStateAsync(`info.clients.${name}`)) as ioBroker.State;
        state.ts = offlineSince;
        state.lc = offlineSince;
    }

    async function connect(suitePort: number, clientId: string): Promise<any> {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            protocolVersion: 4,
            clientId,
            reconnectPeriod: 0,
        });
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
        return client;
    }

    // the client objects are updated 1 s after a connect or disconnect
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 1500));

    describe('with removal after 7 days', function () {
        let adapter: Adapter;
        let server: any;
        let suitePort: number;
        const written: string[] = [];

        before(async () => {
            suitePort = ++port;
            adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, removeClientsAfterDays: 7 });
            await addClientObject(adapter, 'old_lastseen', Date.now() - 8 * DAY, true);
            await addClientObject(adapter, 'old_state', Date.now() - 10 * DAY, false);
            await addClientObject(adapter, 'recent', Date.now() - DAY, true);
            // logged by a history adapter: removing it would lose these settings
            await addClientObject(adapter, 'old_logged', Date.now() - 30 * DAY, true, {
                'history.0': { enabled: true },
            });
            // admin removes a switched-off entry; a leftover null must not count as logging either
            await addClientObject(adapter, 'old_unlogged', Date.now() - 30 * DAY, true, { 'history.0': null });
            // count what is written to the client states
            const setStateAsync = adapter.setStateAsync.bind(adapter);
            adapter.setStateAsync = ((id: string, val: any, ack?: boolean) => {
                if (id.includes('info.clients.')) {
                    written.push(id.replace(`${adapter.namespace}.`, ''));
                }
                return setStateAsync(id, val, ack);
            }) as any;
            server = new Server(adapter, {});
            await new Promise(resolve => setTimeout(resolve, 300));
        });

        after(done => {
            server.destroy(done);
        });

        it('removes on start the objects of clients that were offline for longer', async () => {
            assert.strictEqual(await adapter.getObjectAsync('info.clients.old_lastseen'), undefined);
            assert.strictEqual(await adapter.getObjectAsync('info.clients.old_state'), undefined);
            assert.ok(await adapter.getObjectAsync('info.clients.recent'), 'a recent client object was removed');
            assert.ok(
                await adapter.getObjectAsync('info.clients.old_logged'),
                'an object with history settings was removed',
            );
            assert.strictEqual(await adapter.getObjectAsync('info.clients.old_unlogged'), undefined);
        });

        it('writes only the client states that change', async () => {
            const first = await connect(suitePort, 'first');
            await settle();
            written.length = 0;

            const second = await connect(suitePort, 'second');
            await settle();
            // "first" is still connected and "recent" still offline: nothing to write for them
            assert.deepStrictEqual(written, ['info.clients.second']);

            first.end(true);
            second.end(true);
            await settle();
        });

        it('keeps the time a client went offline', async () => {
            const before = Date.now();
            const client = await connect(suitePort, 'leaving');
            await settle();
            assert.strictEqual((await adapter.getStateAsync('info.clients.leaving'))?.val, true);

            client.end(true);
            await settle();
            assert.strictEqual((await adapter.getStateAsync('info.clients.leaving'))?.val, false);
            const lastSeen = (await adapter.getObjectAsync('info.clients.leaving'))?.native?.lastSeen;
            assert.ok(typeof lastSeen === 'number' && lastSeen >= before, `lastSeen is ${lastSeen}`);
            // the object itself (name, role, address) is kept
            assert.strictEqual(
                (await adapter.getObjectAsync('info.clients.leaving'))?.common?.role,
                'indicator.reachable',
            );
        });
    });

    describe('with removal switched off (0)', function () {
        let adapter: Adapter;
        let server: any;

        before(async () => {
            const suitePort = ++port;
            adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, removeClientsAfterDays: 0 });
            await addClientObject(adapter, 'very_old', Date.now() - 400 * DAY, true);
            server = new Server(adapter, {});
            await new Promise(resolve => setTimeout(resolve, 300));
        });

        after(done => {
            server.destroy(done);
        });

        it('keeps all client objects', async () => {
            assert.ok(await adapter.getObjectAsync('info.clients.very_old'), 'the object was removed');
        });
    });
});

// CONNECT handling as the MQTT specifications require it (#687). The packets are written raw,
// because a regular client library refuses to send most of them.
describe('MQTT server: CONNECT handling (MQTT 3.1, 3.1.1, 5.0)', function () {
    const net = require('net');
    const { generate } = require('mqtt-packet');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(15000);
    let suitePort: number;

    /** A raw TCP connection that collects what the broker sends */
    interface RawSession {
        socket: any;
        received: () => string;
        closed: () => boolean;
    }

    /**
     * Encodes a length-prefixed MQTT string
     *
     * @param text The string
     */
    function mqttString(text: string): Buffer {
        const data = Buffer.from(text);
        return Buffer.concat([Buffer.from([data.length >> 8, data.length & 0xff]), data]);
    }

    /**
     * Builds a CONNECT packet byte by byte, so also invalid ones can be sent
     *
     * @param opts Protocol name, level, connect flags, client ID and optional MQTT 5 properties
     * @param opts.name Protocol name
     * @param opts.level Protocol level
     * @param opts.flags Connect flags
     * @param opts.clientId Client ID
     */
    function rawConnect(opts: { name?: string; level?: number; flags?: number; clientId?: string }): Buffer {
        const level = opts.level ?? 4;
        const parts = [
            mqttString(opts.name ?? (level === 3 ? 'MQIsdp' : 'MQTT')),
            Buffer.from([level, opts.flags ?? 0x02, 0, 30]),
        ];
        if (level === 5) {
            parts.push(Buffer.from([0])); // no properties
        }
        parts.push(mqttString(opts.clientId ?? ''));
        const body = Buffer.concat(parts);
        return Buffer.concat([Buffer.from([0x10, body.length]), body]);
    }

    /**
     * Opens a TCP connection and writes the packets one after another
     *
     * @param packets The raw packets
     * @param localAddress The loopback address to connect from, to act as another device
     */
    async function session(packets: Buffer[], localAddress?: string): Promise<RawSession> {
        const socket = net.connect({ port: suitePort, host: '127.0.0.1', localAddress });
        let rx = Buffer.alloc(0);
        let isClosed = false;
        socket.on('data', (data: Buffer) => (rx = Buffer.concat([rx, data])));
        socket.on('close', () => (isClosed = true));
        socket.on('error', () => {});
        await new Promise<void>(resolve => socket.on('connect', () => resolve()));
        for (const packet of packets) {
            socket.write(packet);
            await new Promise<void>(resolve => setTimeout(resolve, 100));
        }
        await new Promise<void>(resolve => setTimeout(resolve, 400));
        return { socket, received: () => rx.toString('hex'), closed: () => isClosed };
    }

    before('MQTT server (CONNECT handling): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (CONNECT handling): Stop server', done => {
        server.destroy(done);
    });

    it('answers an unsupported protocol level with CONNACK 0x01 and closes (MQTT-3.1.2-2)', async () => {
        const s = await session([rawConnect({ level: 6, clientId: 'level6' })]);
        assert.strictEqual(s.received(), '20020001');
        assert.strictEqual(s.closed(), true);
    });

    it('closes the connection on a second CONNECT (MQTT-3.1.0-2)', async () => {
        const s = await session([rawConnect({ clientId: 'twice' }), rawConnect({ clientId: 'twice' })]);
        assert.strictEqual(s.received(), '20020000', 'only the first CONNECT is answered');
        assert.strictEqual(s.closed(), true);
    });

    it('closes the connection when the first packet is not CONNECT (MQTT-3.1.0-1)', async () => {
        const s = await session([generate({ cmd: 'publish', topic: 'before/connect', payload: '1', qos: 0 })]);
        assert.strictEqual(s.received(), '');
        assert.strictEqual(s.closed(), true);
        assert.strictEqual(await adapter.getForeignObjectAsync('mqtt.0.before.connect'), undefined);
    });

    it('assigns a unique ID to clients with an empty client ID (MQTT-3.1.3-6)', async () => {
        const a = await session([rawConnect({ clientId: '' })]);
        const b = await session([rawConnect({ clientId: '' })]);
        assert.strictEqual(a.received(), '20020000');
        assert.strictEqual(b.received(), '20020000');
        assert.strictEqual(a.closed(), false, 'the first client must not be replaced by the second');
        assert.strictEqual(b.closed(), false);
        const ids = Object.keys(server.clients).filter(id => id.startsWith('auto-'));
        assert.strictEqual(ids.length, 2);
        a.socket.destroy();
        b.socket.destroy();
    });

    it('rejects an empty client ID with clean session = false (MQTT-3.1.3-8)', async () => {
        const s = await session([rawConnect({ clientId: '', flags: 0x00 })]);
        assert.strictEqual(s.received(), '20020002');
        assert.strictEqual(s.closed(), true);
    });

    it('rejects an empty client ID in MQTT 3.1', async () => {
        const s = await session([rawConnect({ level: 3, clientId: '' })]);
        assert.strictEqual(s.received(), '20020002');
        assert.strictEqual(s.closed(), true);
    });

    it('returns the assigned client ID to a MQTT 5 client (MQTT-3.2.2-16)', async () => {
        const s = await session([rawConnect({ level: 5, clientId: '' })]);
        const connack = Buffer.from(s.received(), 'hex');
        assert.strictEqual(connack[0], 0x20);
        assert.strictEqual(connack[3], 0x00, 'reason code success');
        // property 0x12 = Assigned Client Identifier, followed by a length-prefixed string
        const at = connack.indexOf(0x12, 4);
        assert.ok(at > 0, 'Assigned Client Identifier is missing');
        assert.strictEqual(connack.subarray(at + 3, at + 8).toString(), 'auto-');
        s.socket.destroy();
    });

    it('closes the old connection when a client with the same ID connects (MQTT-3.1.4-2)', async () => {
        const oldOne = await session([rawConnect({ clientId: 'dup4' })]);
        const newOne = await session([rawConnect({ clientId: 'dup4' })]);
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        assert.strictEqual(oldOne.closed(), true, 'the old connection must be closed');
        assert.strictEqual(newOne.closed(), false);
        assert.strictEqual(server.clients.dup4 !== undefined, true, 'the new connection keeps the session');
        newOne.socket.destroy();
    });

    it('sends DISCONNECT 0x8E to the old MQTT 5 connection (MQTT-3.1.4-3)', async () => {
        const oldOne = await session([rawConnect({ level: 5, clientId: 'dup5' })]);
        const before = oldOne.received();
        const newOne = await session([rawConnect({ level: 5, clientId: 'dup5' })]);
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        const after = oldOne.received().substring(before.length);
        assert.ok(after.startsWith('e0') && after.substring(4, 6) === '8e', `expected DISCONNECT 0x8E, got ${after}`);
        assert.strictEqual(oldOne.closed(), true);
        newOne.socket.destroy();
    });

    it('does not set the session present flag for MQTT 3.1 (reserved byte)', async () => {
        const first = await session([rawConnect({ level: 3, clientId: 'p31', flags: 0x00 })]);
        first.socket.destroy();
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        const second = await session([rawConnect({ level: 3, clientId: 'p31', flags: 0x00 })]);
        assert.strictEqual(second.received(), '20020000');
        second.socket.destroy();
    });

    it('accepts an empty client ID with clean session = false when the instance forces clean sessions', async () => {
        const config = adapter.config as any;
        const previous = config.forceCleanSession;
        config.forceCleanSession = 'clean';
        try {
            const s = await session([rawConnect({ clientId: '', flags: 0x00 })]);
            assert.strictEqual(s.received(), '20020000');
            assert.strictEqual(s.closed(), false);
            s.socket.destroy();
        } finally {
            config.forceCleanSession = previous;
        }
    });

    it('names the client object of a client without client ID after its address, not the assigned ID', async () => {
        const { clientId2objectId } = require('../build/lib/common');
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        const known = new Set(Object.keys(server.clients));
        const s = await session([rawConnect({ clientId: '' })]);
        const assigned = Object.keys(server.clients).find(id => !known.has(id)) ?? '';
        assert.ok(assigned.startsWith('auto-'), `unexpected client ID ${assigned}`);
        const address = server.clients[assigned].stream.remoteAddress;
        // the client objects are updated 1 s after a connect
        await new Promise<void>(resolve => setTimeout(resolve, 1500));
        const byAddress = await adapter.getObjectAsync(
            `info.clients.${clientId2objectId(address, adapter.FORBIDDEN_CHARS)}`,
        );
        assert.ok(byAddress, `no client object for the address ${address}`);
        assert.ok(!(await adapter.getObjectAsync(`info.clients.${assigned}`)), 'object for the assigned ID created');
        s.socket.destroy();
    });

    it('warns when a client ID is taken over from another address, not on a reconnect', async () => {
        const warnings: string[] = [];
        const warn = adapter.log.warn;
        adapter.log.warn = (text: string): void => {
            warnings.push(text);
            warn(text);
        };
        try {
            const first = await session([rawConnect({ clientId: 'twin' })], '127.0.0.1');
            const again = await session([rawConnect({ clientId: 'twin' })], '127.0.0.1');
            await new Promise<void>(resolve => setTimeout(resolve, 300));
            assert.strictEqual(first.closed(), true);
            assert.strictEqual(
                warnings.length,
                0,
                `a reconnect from the same address is no reason to warn: ${JSON.stringify(warnings)}`,
            );

            const other = await session([rawConnect({ clientId: 'twin' })], '127.0.0.2');
            await new Promise<void>(resolve => setTimeout(resolve, 300));
            assert.strictEqual(again.closed(), true);
            assert.ok(
                warnings.some(w => w.includes('[twin]') && w.includes('takes over')),
                `no warning: ${JSON.stringify(warnings)}`,
            );
            other.socket.destroy();
        } finally {
            adapter.log.warn = warn;
        }
    });
});

// A rejected login with the client ID of a connected client must not end that client's session
describe('MQTT server: rejected login does not take over a session', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    before('MQTT server (rejected login): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, user: 'user', pass: 'pass' });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (rejected login): Stop server', done => {
        server.destroy(done);
    });

    it('keeps the connected client when a login with the same ID fails', async () => {
        const good = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            clientId: 'victim',
            username: 'user',
            password: 'pass',
            reconnectPeriod: 0,
        });
        await new Promise<void>(resolve => good.on('connect', () => resolve()));
        let goodClosed = false;
        good.on('close', () => (goodClosed = true));

        const bad = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            clientId: 'victim',
            username: 'user',
            password: 'wrong',
            reconnectPeriod: 0,
        });
        bad.on('error', () => {});
        await new Promise<void>(resolve => setTimeout(resolve, 800));
        bad.end(true);

        assert.strictEqual(goodClosed, false, 'the connected client must stay connected');
        assert.ok(server.clients.victim, 'the session must still belong to the connected client');
        good.end(true);
    });
});

// MQTT over TLS and over secure WebSocket (#341). The certificate is created with openssl for the test
// (no private key in the repository); without openssl the suite is skipped.
describe('MQTT server: TLS', function () {
    const mqtt = require('mqtt');
    const { execFile, execFileSync } = require('node:child_process');
    const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');
    let adapter: Adapter;
    let server: any;
    let suitePort: number;
    let certDir = '';
    const warnings: string[] = [];
    this.timeout(15000);

    before(function (done) {
        try {
            certDir = mkdtempSync(join(tmpdir(), 'mqtt-tls-'));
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
                    '/CN=localhost',
                    '-keyout',
                    join(certDir, 'key.pem'),
                    '-out',
                    join(certDir, 'cert.pem'),
                ],
                { stdio: 'ignore' },
            );
        } catch {
            this.skip();
        }
        suitePort = ++port;
        port++; // WebSocket on the next port
        adapter = new Adapter({
            port: suitePort,
            ssl: true,
            webSocket: true,
            defaultQoS: 0,
            certificates: {
                cert: readFileSync(join(certDir, 'cert.pem'), 'utf8'),
                key: readFileSync(join(certDir, 'key.pem'), 'utf8'),
            },
        });
        adapter.log.warn = (text: string): void => {
            warnings.push(text);
        };
        server = new Server(adapter, {});
        setTimeout(done, 300);
    });

    after(done => {
        if (certDir) {
            rmSync(certDir, { recursive: true, force: true });
        }
        server ? server.destroy(done) : done();
    });

    /** Connects and resolves with "connected" or the error message */
    function tryConnect(url: string, options: Record<string, any>): Promise<string> {
        return new Promise(resolve => {
            const client = mqtt.connect(url, { reconnectPeriod: 0, connectTimeout: 3000, ...options });
            const timer = setTimeout(() => {
                client.end(true);
                resolve('timeout');
            }, 3500);
            client.on('connect', () => {
                clearTimeout(timer);
                client.end(true);
                resolve('connected');
            });
            client.on('error', (err: Error) => {
                clearTimeout(timer);
                client.end(true);
                resolve(err.message);
            });
        });
    }

    const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    it('accepts MQTT over TLS', async () => {
        const result = await tryConnect(`mqtts://127.0.0.1:${suitePort}`, {
            rejectUnauthorized: false,
            clientId: 'tls',
        });
        assert.strictEqual(result, 'connected');
    });

    it('accepts MQTT over secure WebSocket', async () => {
        const result = await tryConnect(`wss://127.0.0.1:${suitePort + 1}`, {
            rejectUnauthorized: false,
            clientId: 'wss',
        });
        assert.strictEqual(result, 'connected');
    });

    it('logs a client that does not trust the certificate once', async () => {
        warnings.length = 0;
        for (let i = 0; i < 3; i++) {
            await tryConnect(`mqtts://127.0.0.1:${suitePort}`, { rejectUnauthorized: true, clientId: 'strict' });
        }
        await wait(200);
        assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
        assert.match(warnings[0], /TLS connection from 127\.0\.0\.1 failed: the client closed the connection/);
    });

    it('logs a client without TLS on the TLS port', async () => {
        warnings.length = 0;
        await tryConnect(`mqtt://127.0.0.1:${suitePort}`, { clientId: 'plain', connectTimeout: 1000 });
        await wait(200);
        assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
        assert.match(warnings[0], /the client does not use TLS/);
    });

    it('logs a client that refuses the certificate with an alert (e.g. mosquitto)', async () => {
        // a new address, so the warning is not suppressed by the tests before
        warnings.length = 0;
        await new Promise<void>(resolve =>
            execFile(
                'openssl',
                ['s_client', '-connect', `127.0.0.2:${suitePort}`, '-verify_return_error', '-servername', 'localhost'],
                { timeout: 5000 },
                () => resolve(),
            ).stdin?.end(),
        );
        await wait(200);
        assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
        assert.match(warnings[0], /the client does not trust the certificate of this server/);
        assert.ok(!warnings[0].includes('\n'), 'one line only');
    });

    it('logs a failure again after a successful connection of that address', async () => {
        await tryConnect(`mqtts://127.0.0.1:${suitePort}`, { rejectUnauthorized: false, clientId: 'tls2' });
        warnings.length = 0;
        await tryConnect(`mqtts://127.0.0.1:${suitePort}`, { rejectUnauthorized: true, clientId: 'strict2' });
        await wait(200);
        assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
    });
});

// Topic filters of SUBSCRIBE: matching per MQTT-4.7, invalid filters, characters that are special
// in regular expressions, and the end of a subscription
describe('MQTT server: topic filters', function () {
    const mqtt = require('mqtt');
    const net = require('net');
    const { generate, parser } = require('mqtt-packet');
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    const wait = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

    /** A connected test client that records what it receives */
    async function connectClient(clientId: string): Promise<any> {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            clientId,
            clean: true,
            reconnectPeriod: 0,
            protocolVersion: 4,
        });
        client.got = [] as { topic: string; payload: string; qos: number }[];
        client.on('message', (topic: string, payload: Buffer, packet: any) =>
            client.got.push({ topic, payload: payload.toString(), qos: packet.qos }),
        );
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
        return client;
    }

    function subscribe(client: any, filter: string, qos: 0 | 1 | 2 = 0): Promise<void> {
        return new Promise<void>(resolve => client.subscribe(filter, { qos }, () => resolve()));
    }

    /** Creates a state of the own namespace and lets the broker forward its change */
    async function changeState(id: string, val: number): Promise<void> {
        await adapter.setForeignObjectAsync(id, {
            _id: id,
            type: 'state',
            common: { name: id, type: 'number', role: 'value', read: true, write: true },
            native: {},
        });
        await adapter.setForeignStateAsync(id, val, true);
        server.onStateChange(id, { val, ack: true });
    }

    /**
     * Sends a SUBSCRIBE byte by byte (a client library refuses invalid filters) and returns the
     * granted codes of the SUBACK
     *
     * @param filters The topic filters
     * @param protocolVersion 4 for MQTT 3.1.1, 5 for MQTT 5
     */
    async function rawSubscribe(filters: string[], protocolVersion: 4 | 5 = 4): Promise<number[]> {
        const socket = net.connect(suitePort, '127.0.0.1');
        const p = parser({ protocolVersion });
        const suback = new Promise<number[]>(resolve =>
            p.on('packet', (packet: any) => packet.cmd === 'suback' && resolve(packet.granted)),
        );
        socket.on('data', (data: Buffer) => p.parse(data));
        socket.on('error', () => {});
        await new Promise<void>(resolve => socket.on('connect', () => resolve()));
        socket.write(
            generate({
                cmd: 'connect',
                protocolId: 'MQTT',
                protocolVersion,
                clean: true,
                clientId: `raw${protocolVersion}`,
            }),
        );
        await wait(100);
        socket.write(
            generate(
                { cmd: 'subscribe', messageId: 7, subscriptions: filters.map(topic => ({ topic, qos: 1 })) },
                { protocolVersion },
            ),
        );
        const granted = await Promise.race([suback, wait(2000).then(() => [] as number[])]);
        socket.destroy();
        return granted;
    }

    before('MQTT server (topic filters): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: false });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (topic filters): Stop server', done => {
        server.destroy(done);
    });

    it('"+" matches exactly one whole level (MQTT-4.7.1-3)', async () => {
        const client = await connectClient('plusLevel');
        await subscribe(client, 'temp/+');
        await changeState('mqtt.0.sensors.0.temp.x', 1); // "temp" not at the start
        await changeState('mqtt.0.mytemp.x', 2); // "temp" only part of a level
        await changeState('mqtt.0.temp.a.b', 3); // two levels below "temp"
        await changeState('mqtt.0.temp.a', 4);
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(
            client.got.map((m: any) => m.topic),
            ['temp/a'],
        );
    });

    it('a single "+" does not match a topic with two levels', async () => {
        const client = await connectClient('plusOnly');
        await subscribe(client, '+');
        await changeState('mqtt.0.one', 1);
        await changeState('mqtt.0.one.two', 2);
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(
            client.got.map((m: any) => m.topic),
            ['one'],
        );
    });

    it('answers invalid topic filters with 0x80 and keeps the valid ones (MQTT-4.7.1-2, MQTT-4.7.1-3)', async () => {
        assert.deepStrictEqual(await rawSubscribe(['a/#/b', 'sport+', 'a#', 'valid/#']), [0x80, 0x80, 0x80, 1]);
    });

    it('answers an invalid topic filter of a MQTT 5 client with 0x8F', async () => {
        assert.deepStrictEqual(await rawSubscribe(['a/#/b', 'valid/+'], 5), [0x8f, 1]);
    });

    it('takes characters that are special in regular expressions literally', async () => {
        const client = await connectClient('regexChars');
        // threw "Invalid regular expression" as an unhandled rejection, which stops the instance
        await subscribe(client, 'a/(/#');
        await subscribe(client, 'b/[x]/+');
        await changeState('mqtt.0.a.(.x', 1);
        await changeState('mqtt.0.b.[x].y', 2);
        await changeState('mqtt.0.b.x.y', 3); // "[x]" is not a character class
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(client.got.map((m: any) => m.topic).sort(), ['a/(/x', 'b/[x]/y']);
    });

    it('stops delivering the topics a wildcard matched after UNSUBSCRIBE (MQTT-3.10.4-2)', async () => {
        const client = await connectClient('unsubWildcard');
        await subscribe(client, 'gone/#');
        await changeState('mqtt.0.gone.t1', 1);
        await wait(200);
        await new Promise<void>(resolve => client.unsubscribe('gone/#', () => resolve()));
        await changeState('mqtt.0.gone.t1', 2);
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(
            client.got.map((m: any) => m.payload),
            ['1'],
        );
    });

    it('a new SUBSCRIBE to the same filter replaces the QoS for topics already matched (MQTT-3.8.4-3)', async () => {
        const client = await connectClient('resubscribe');
        await subscribe(client, 'qos/#', 0);
        await changeState('mqtt.0.qos.t1', 1);
        await wait(200);
        await subscribe(client, 'qos/#', 1);
        await changeState('mqtt.0.qos.t1', 2);
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(
            client.got.map((m: any) => m.qos),
            [0, 1],
        );
    });

    it('a shared subscription with a wildcard filter delivers the states of the own namespace', async () => {
        const client = await connectClient('sharedWildcard');
        await subscribe(client, '$share/group/shared/#');
        await changeState('mqtt.0.shared.work', 5);
        await wait(300);
        client.end(true);
        assert.deepStrictEqual(
            client.got.map((m: any) => m.topic),
            ['shared/work'],
        );
    });

    it('a handler that fails closes only the connection of that client', async () => {
        const victim = await connectClient('failingHandler');
        const bystander = await connectClient('bystander');
        let victimClosed = false;
        victim.on('close', () => (victimClosed = true));
        const receivedTopic = server.receivedTopic;
        server.receivedTopic = () => Promise.reject(new Error('simulated failure'));
        victim.publish('fail/now', '1', { qos: 0 });
        await wait(300);
        server.receivedTopic = receivedTopic;
        assert.strictEqual(victimClosed, true, 'the client of the failed packet is disconnected');
        assert.strictEqual(bystander.connected, true, 'other clients stay connected');
        victim.end(true);
        bystander.end(true);
    });
});

// A topic that changes its type settles on "mixed" instead of flipping with every message (#340)
describe('MQTT server: type of changing topics', function () {
    const mqtt = require('mqtt');
    let adapter: Adapter;
    let server: any;
    let client: any;
    let suitePort: number;
    this.timeout(10000);

    const wait = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

    async function typeAfter(topic: string, payload: string): Promise<string | undefined> {
        await client.publishAsync(topic, payload);
        await wait(300);
        const obj = await adapter.getForeignObjectAsync(`mqtt.0.${topic.replace(/\//g, '.')}`);
        return (obj?.common as ioBroker.StateCommon | undefined)?.type;
    }

    before('MQTT server (types): Start server', async () => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0 });
        server = new Server(adapter, {});
        await wait(300);
        client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, { clientId: 'types', reconnectPeriod: 0 });
        await new Promise<void>(resolve => client.on('connect', () => resolve()));
    });

    after('MQTT server (types): Stop server', done => {
        client.end(true);
        server.destroy(done);
    });

    it('a value of another type makes the state "mixed", and it stays so', async () => {
        assert.strictEqual(await typeAfter('types/flip', '1'), 'number');
        assert.strictEqual(await typeAfter('types/flip', 'on'), 'mixed');
        assert.strictEqual(await typeAfter('types/flip', '2'), 'mixed');
    });

    it('a state created by a subscription takes the type of its first value', async () => {
        await new Promise<void>(resolve => client.subscribe('types/subscribed', () => resolve()));
        await wait(300);
        assert.strictEqual(await typeAfter('types/subscribed', '5'), 'number');
    });
});

// QoS 2 handshake and retransmission: after PUBREC only PUBREL is repeated, DUP only for a real
// redelivery, duplicates and repeated PUBREL are confirmed again, and MQTT 5 clients get nothing
// repeated while the connection stands (MQTT-4.3.3-1, MQTT-3.3.1-1, MQTT-4.3.3-2, MQTT-4.4.0-1)
describe('MQTT server: QoS 2 handshake and retransmission', function () {
    const net = require('node:net');
    const Connection = require('../build/lib/MqttConnection').default;
    let adapter: Adapter;
    let server: any;
    const states: Record<string, any> = {};
    this.timeout(10000);
    let suitePort: number;

    type RawClient = {
        connection: any;
        next: (cmd: string, timeout?: number) => Promise<any>;
        close: () => void;
    };

    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    /**
     * Connects a client that acknowledges nothing by itself, so the test decides what goes back.
     *
     * @param clientId The client id
     * @param clean Whether to start a clean session
     * @param protocolVersion MQTT 3.1.1 (4) or MQTT 5 (5)
     * @returns The connected client
     */
    function rawClient(clientId: string, clean = true, protocolVersion: 4 | 5 = 4): Promise<RawClient> {
        return new Promise((resolve, reject) => {
            const stream = net.createConnection(suitePort, '127.0.0.1');
            const connection = new Connection(stream);
            const received: any[] = [];
            const waiting: { cmd: string; resolve: (packet: any) => void }[] = [];
            for (const cmd of ['connack', 'suback', 'publish', 'puback', 'pubrec', 'pubrel', 'pubcomp']) {
                connection.on(cmd, (packet: any) => {
                    const pos = waiting.findIndex(w => w.cmd === packet.cmd);
                    if (pos !== -1) {
                        waiting.splice(pos, 1)[0].resolve(packet);
                    } else {
                        received.push(packet);
                    }
                });
            }
            const next = (cmd: string, timeout = 2000): Promise<any> =>
                new Promise((resolveNext, rejectNext) => {
                    const pos = received.findIndex(p => p.cmd === cmd);
                    if (pos !== -1) {
                        resolveNext(received.splice(pos, 1)[0]);
                        return;
                    }
                    const entry = { cmd, resolve: resolveNext };
                    waiting.push(entry);
                    setTimeout(() => {
                        const i = waiting.indexOf(entry);
                        if (i !== -1) {
                            waiting.splice(i, 1);
                            rejectNext(new Error(`no ${cmd} received`));
                        }
                    }, timeout);
                });
            const close = (): void => {
                try {
                    stream.destroy();
                } catch {
                    /* ignore */
                }
            };
            stream.on('error', reject);
            stream.on('connect', () =>
                connection.connect({
                    clientId,
                    protocolId: 'MQTT',
                    protocolVersion,
                    clean,
                    keepalive: 0,
                    properties: protocolVersion === 5 && !clean ? { sessionExpiryInterval: 300 } : undefined,
                }),
            );
            next('connack').then(() => resolve({ connection, next, close }), reject);
        });
    }

    async function subscribe(client: RawClient, topic: string, qos: 1 | 2): Promise<void> {
        client.connection.subscribe({ messageId: 1, subscriptions: [{ topic, qos }] });
        await client.next('suback');
    }

    async function sendState(topic: string, val: number): Promise<void> {
        const id = `mqtt.0.${topic.replace(/\//g, '.')}`;
        await adapter.setForeignObjectAsync(id, {
            _id: id,
            type: 'state',
            common: { name: id, type: 'number', role: 'value', read: true, write: true },
            native: { topic },
        });
        await adapter.setForeignStateAsync(id, val, true);
        server.onStateChange(id, { val, ack: true });
    }

    /**
     * Resolves true if no packet of this type arrives within the time.
     *
     * @param client The client
     * @param cmd The packet type
     * @param ms How long to wait
     * @returns true if nothing arrived
     */
    async function nothing(client: RawClient, cmd: string, ms: number): Promise<boolean> {
        try {
            await client.next(cmd, ms);
            return false;
        } catch {
            return true;
        }
    }

    before('MQTT server (QoS 2 handshake): Start server', done => {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 1, retransmitInterval: 200 });
        server = new Server(adapter, states);
        setTimeout(done, 300);
    });

    after('MQTT server (QoS 2 handshake): Stop server', done => {
        server.destroy(done);
    });

    it('MQTT 3.1.1: repeats neither the PUBLISH nor the PUBREL while the connection stands (#715)', async () => {
        const client = await rawClient('relRepeat');
        await subscribe(client, 'rel/#', 2);
        await sendState('rel/a', 1);
        const publish = await client.next('publish');
        assert.strictEqual(publish.qos, 2);
        // no PUBREC for 3 check intervals
        assert.ok(await nothing(client, 'publish', 600), 'the PUBLISH must not be sent again on this connection');
        client.connection.pubrec({ messageId: publish.messageId });
        await client.next('pubrel');

        // no PUBCOMP for 3 check intervals
        assert.ok(await nothing(client, 'pubrel', 600), 'the PUBREL must not be sent again on this connection');
        assert.ok(await nothing(client, 'publish', 100), 'the PUBLISH must not be sent again after PUBREC');

        client.connection.pubcomp({ messageId: publish.messageId });
        await delay(100);
        assert.strictEqual(server.clients.relRepeat._messages.length, 0);
        client.close();
    });

    it('sends the PUBREL and not the PUBLISH after a reconnect', async () => {
        let client = await rawClient('relReconnect', false);
        await subscribe(client, 'relre/#', 2);
        await sendState('relre/a', 1);
        const publish = await client.next('publish');
        client.connection.pubrec({ messageId: publish.messageId });
        await client.next('pubrel');
        client.close();
        await delay(200);

        client = await rawClient('relReconnect', false);
        const pubrel = await client.next('pubrel', 3000);
        assert.strictEqual(pubrel.messageId, publish.messageId);
        assert.ok(await nothing(client, 'publish', 500), 'the PUBLISH must not be sent again after PUBREC');
        client.connection.pubcomp({ messageId: publish.messageId });
        await delay(100);
        assert.strictEqual(server.clients.relReconnect._messages.length, 0);
        client.close();
    });

    it('sets DUP for a redelivery but not for a message queued while the client was offline', async () => {
        let client = await rawClient('dupFlag', false);
        await subscribe(client, 'dup/#', 1);
        await sendState('dup/a', 1);
        const first = await client.next('publish');
        assert.strictEqual(first.dup, false, 'the first delivery has no DUP');
        client.close();
        await delay(200);

        await sendState('dup/b', 2); // the client is offline
        await delay(100);

        client = await rawClient('dupFlag', false);
        const one = await client.next('publish', 3000);
        const two = await client.next('publish', 3000);
        const byTopic: Record<string, any> = { [one.topic]: one, [two.topic]: two };
        assert.strictEqual(byTopic['dup/a'].dup, true, 'a message that was sent before is a redelivery');
        assert.strictEqual(byTopic['dup/b'].dup, false, 'a message queued while offline goes out for the first time');
        client.connection.puback({ messageId: one.messageId });
        client.connection.puback({ messageId: two.messageId });
        client.close();
    });

    it('answers a repeated QoS 2 PUBLISH with PUBREC again and processes it once', async () => {
        const client = await rawClient('dupInbound');
        client.connection.publish({ topic: 'twice/in', payload: '5', qos: 2, messageId: 77, retain: false });
        await client.next('pubrec');
        // our PUBREC got lost: the client sends the message again
        client.connection.publish({ topic: 'twice/in', payload: '5', qos: 2, messageId: 77, retain: false, dup: true });
        const again = await client.next('pubrec');
        assert.strictEqual(again.messageId, 77);
        client.connection.pubrel({ messageId: 77 });
        await client.next('pubcomp');
        await delay(100);
        assert.strictEqual((await adapter.getForeignStateAsync('mqtt.0.twice.in'))?.val, 5);
        assert.ok(!server.clients.dupInbound._messages.some((m: any) => m.cmd === 'pubrel'));
        client.close();
    });

    it('confirms a PUBREL for an unknown identifier with PUBCOMP', async () => {
        const client = await rawClient('unknownRel');
        client.connection.pubrel({ messageId: 999 });
        const pubcomp = await client.next('pubcomp');
        assert.strictEqual(pubcomp.messageId, 999);
        client.close();
    });

    it('processes two QoS 2 messages whose PUBREL come back to back', async () => {
        const client = await rawClient('backToBack');
        client.connection.publish({ topic: 'b2b/a', payload: '1', qos: 2, messageId: 11, retain: false });
        client.connection.publish({ topic: 'b2b/b', payload: '2', qos: 2, messageId: 12, retain: false });
        await client.next('pubrec');
        await client.next('pubrec');
        client.connection.pubrel({ messageId: 11 });
        client.connection.pubrel({ messageId: 12 });
        await client.next('pubcomp');
        await client.next('pubcomp');
        await delay(300);
        assert.strictEqual((await adapter.getForeignStateAsync('mqtt.0.b2b.a'))?.val, 1);
        assert.strictEqual((await adapter.getForeignStateAsync('mqtt.0.b2b.b'))?.val, 2);
        assert.strictEqual(
            server.clients.backToBack._messages.filter((m: any) => m.cmd === 'pubrel').length,
            0,
            'no inbound message may stay in the queue',
        );
        client.close();
    });

    for (const version of [4, 5] as const) {
        it(`MQTT ${version === 5 ? '5' : '3.1.1'}: does not repeat a message while the connection stands, only after a reconnect`, async () => {
            const clientId = `noRepeat${version}`;
            let client = await rawClient(clientId, false, version);
            await subscribe(client, `nr${version}/#`, 1);
            await sendState(`nr${version}/a`, 1);
            const first = await client.next('publish');
            assert.ok(await nothing(client, 'publish', 800), 'no retransmission on the same connection');
            client.close();
            await delay(200);

            client = await rawClient(clientId, false, version);
            const again = await client.next('publish', 3000);
            assert.strictEqual(again.messageId, first.messageId);
            assert.strictEqual(again.dup, true);
            client.connection.puback({ messageId: again.messageId });
            await delay(100);
            assert.strictEqual(server.clients[clientId]._messages.length, 0);
            client.close();
        });
    }

    it('MQTT 5: a PUBREC with an error code ends the exchange without PUBREL', async () => {
        const client = await rawClient('v5Refused', true, 5);
        await subscribe(client, 'v5x/#', 2);
        await sendState('v5x/a', 1);
        const publish = await client.next('publish');
        client.connection.pubrec({ messageId: publish.messageId, reasonCode: 0x80 });
        assert.ok(await nothing(client, 'pubrel', 500), 'no PUBREL after a refusing PUBREC');
        assert.strictEqual(server.clients.v5Refused._messages.length, 0);
        client.close();
    });
});

// Keep alive and open connections: only incoming packets keep a connection alive (MQTT-3.1.2-24),
// WebSocket connections are checked too, a connection without CONNECT is closed after the connect
// timeout, and destroy() closes the open connections instead of waiting for them.
describe('MQTT server: keep alive and open connections', function () {
    const net = require('node:net');
    const WebSocket = require('ws');
    const Connection = require('../build/lib/MqttConnection').default;
    let adapter: Adapter;
    let server: any;
    let suitePort: number;
    this.timeout(10000);

    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    /**
     * Opens an MQTT connection that sends nothing by itself (no PINGREQ).
     *
     * @param clientId The client id
     * @param keepalive Keep alive in seconds
     * @param ws Connect over WebSocket instead of TCP
     * @returns the connection and a promise that resolves when the broker closed it
     */
    function silentClient(
        clientId: string,
        keepalive: number,
        ws = false,
    ): Promise<{ connection: any; closed: Promise<void>; close: () => void }> {
        return new Promise((resolve, reject) => {
            let stream: any;
            let socket: any;
            if (ws) {
                socket = new WebSocket(`ws://127.0.0.1:${suitePort + 1}`, 'mqtt');
                stream = WebSocket.createWebSocketStream(socket);
            } else {
                stream = net.createConnection(suitePort, '127.0.0.1');
            }
            const connection = new Connection(stream);
            // over WebSocket the broker closes the WebSocket itself
            const closed = new Promise<void>(res => (ws ? socket : stream).on('close', () => res()));
            stream.on('error', () => {
                /* closed by the broker */
            });
            const start = (): void =>
                connection.connect({ clientId, protocolId: 'MQTT', protocolVersion: 4, clean: true, keepalive });
            if (ws) {
                socket.on('open', start);
            } else {
                stream.on('connect', start);
            }
            connection.on('connack', () =>
                resolve({
                    connection,
                    closed,
                    close: () => {
                        try {
                            stream.destroy();
                        } catch {
                            /* ignore */
                        }
                    },
                }),
            );
            setTimeout(() => reject(new Error('no connack')), 3000);
        });
    }

    /** Resolves true if the promise settles within ms */
    async function within(promise: Promise<void>, ms: number): Promise<boolean> {
        return Promise.race([promise.then(() => true), delay(ms).then(() => false)]);
    }

    before('MQTT server (keep alive): Start server', done => {
        suitePort = ++port;
        port++; // WebSocket on the next port
        adapter = new Adapter({ port: suitePort, webSocket: true, defaultQoS: 0, connectTimeout: 1 });
        server = new Server(adapter, {});
        setTimeout(done, 300);
    });

    after('MQTT server (keep alive): Stop server', done => {
        server.destroy(done);
    });

    it('disconnects a client that only receives and never sends', async () => {
        const client = await silentClient('onlyReceives', 1);
        client.connection.subscribe({ messageId: 1, subscriptions: [{ topic: 'idle/#', qos: 0 }] });
        await delay(100);
        await adapter.setForeignObjectAsync('mqtt.0.idle.value', {
            _id: 'mqtt.0.idle.value',
            type: 'state',
            common: { name: 'idle', type: 'number', role: 'value', read: true, write: true },
            native: { topic: 'idle/value' },
        });
        // the broker keeps writing to the client; before, every write reset the socket timeout
        let val = 0;
        const timer = setInterval(() => server.onStateChange('mqtt.0.idle.value', { val: ++val, ack: true }), 200);
        const closed = await within(client.closed, 4000);
        clearInterval(timer);
        client.close();
        assert.ok(closed, 'a client that sends nothing for 1.5 x keep alive must be disconnected');
        assert.strictEqual(server.clients.onlyReceives, undefined);
    });

    it('keeps a client that sends PINGREQ in time', async () => {
        const client = await silentClient('pings', 1);
        const timer = setInterval(() => client.connection.pingreq(), 500);
        const closed = await within(client.closed, 3000);
        clearInterval(timer);
        client.close();
        assert.ok(!closed, 'a client that pings must stay connected');
    });

    it('disconnects a silent WebSocket client too', async () => {
        const client = await silentClient('silentWs', 1, true);
        const closed = await within(client.closed, 4000);
        client.close();
        assert.ok(closed, 'WebSocket connections had no keep alive timeout at all');
    });

    it('closes a connection that sends no CONNECT within the connect timeout', async () => {
        const socket = net.createConnection(suitePort, '127.0.0.1');
        socket.on('error', () => {
            /* closed by the broker */
        });
        const closed = new Promise<void>(resolve => socket.on('close', () => resolve()));
        const result = await within(closed, 4000);
        socket.destroy();
        assert.ok(result, 'a socket without CONNECT stayed open');
    });

    it('destroy() closes the open connections and returns at once', async () => {
        const otherPort = ++port;
        const otherAdapter = new Adapter({ port: otherPort, defaultQoS: 0 });
        const other = new Server(otherAdapter, {});
        await delay(300);
        const stream = net.createConnection(otherPort, '127.0.0.1');
        stream.on('error', () => {
            /* closed by the broker */
        });
        const connection = new Connection(stream);
        await new Promise<void>(resolve => {
            stream.on('connect', () =>
                connection.connect({
                    clientId: 'staysOpen',
                    protocolId: 'MQTT',
                    protocolVersion: 4,
                    clean: true,
                    keepalive: 60,
                }),
            );
            connection.on('connack', () => resolve());
        });
        const start = Date.now();
        await new Promise<void>(resolve => other.destroy(resolve));
        const took = Date.now() - start;
        stream.destroy();
        assert.ok(took < 1500, `destroy() waited ${took} ms for the open connection`);
    });
});

// What a client gets of the values the broker already has, on SUBSCRIBE and on connect (#314).
// "all" sends every known value (the old checkbox on), "retained" only what was published with
// RETAIN 1 (MQTT standard), "none" nothing. The value sent is always the current state.
describe('MQTT server: values sent on subscribe and on connect', function () {
    const mqtt = require('mqtt');
    this.timeout(30000);
    let suitePort: number;
    let open: any[] = [];
    let server: any = null;

    function wait(ms: number): Promise<void> {
        return new Promise<void>(resolve => setTimeout(resolve, ms));
    }

    /**
     * Starts a server with its own port, so every test gets fresh connections.
     *
     * @param config Settings of the instance
     * @param adapter An adapter to reuse (keeps objects and files), otherwise a new one
     * @returns The adapter and the states of the server
     */
    function start(config: Record<string, any>, adapter?: Adapter): { adapter: Adapter; states: Record<string, any> } {
        suitePort = ++port;
        const a = adapter || new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, ...config });
        a.config.port = suitePort;
        const states: Record<string, any> = {};
        server = new Server(a, states);
        return { adapter: a, states };
    }

    function stop(): Promise<void> {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        open = [];
        return new Promise<void>(resolve => {
            if (!server) {
                return resolve();
            }
            server.destroy(() => resolve());
            server = null;
        });
    }

    /**
     * Connects a real mqtt.js client and remembers it for the cleanup.
     *
     * @param clientId The client id
     * @param version The protocol level to announce
     * @returns The connected client
     */
    function connect(clientId: string, version: 4 | 5 = 4): Promise<any> {
        return new Promise((resolve, reject) => {
            const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
                protocolId: 'MQTT',
                protocolVersion: version,
                clientId,
                clean: true,
                reconnectPeriod: 0,
                connectTimeout: 5000,
            });
            open.push(client);
            const timer = setTimeout(() => reject(new Error(`${clientId} did not connect`)), 8000);
            client.on('connect', () => {
                clearTimeout(timer);
                resolve(client);
            });
            client.on('error', (e: Error) => {
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /**
     * Records topic, payload and RETAIN flag of everything a client receives.
     *
     * @param client The receiving client
     * @returns The (growing) list of received messages
     */
    function collect(client: any): { topic: string; payload: string; retain: boolean }[] {
        const seen: { topic: string; payload: string; retain: boolean }[] = [];
        client.on('message', (topic: string, payload: Buffer, packet: any) =>
            seen.push({ topic, payload: payload.toString(), retain: !!packet.retain }),
        );
        return seen;
    }

    /** Publishes some values from a first client: one retained, one not */
    async function publishValues(prefix: string): Promise<void> {
        const publisher = await connect(`${prefix}Pub`);
        await publisher.publishAsync(`${prefix}/ret`, 'r1', { retain: true });
        await publisher.publishAsync(`${prefix}/plain`, 'p1', { retain: false });
        await wait(300);
    }

    afterEach(() => stop());

    it('"retained": only values published with RETAIN 1 are sent on subscribe', async () => {
        start({ publishOnSubscribe: 'retained' });
        await wait(200);
        await publishValues('rmA');

        const subscriber = await connect('rmASub');
        const seen = collect(subscriber);
        await subscriber.subscribeAsync('rmA/#');
        await wait(800);

        assert.deepStrictEqual(
            seen.map(m => m.topic),
            ['rmA/ret'],
            'the value published without RETAIN must not be replayed',
        );
        assert.strictEqual(seen[0].retain, true);
    });

    it('"retained": a later message without RETAIN keeps the topic retained, the current value is sent', async () => {
        const { states } = start({ publishOnSubscribe: 'retained' });
        await wait(200);
        const publisher = await connect('rmBPub');
        await publisher.publishAsync('rmB/t', 'first', { retain: true });
        await wait(300);
        await publisher.publishAsync('rmB/t', 'second', { retain: false });
        await wait(300);
        assert.strictEqual(states['mqtt.0.rmB.t'].val, 'second');

        const subscriber = await connect('rmBSub');
        const seen = collect(subscriber);
        await subscriber.subscribeAsync('rmB/t');
        await wait(800);

        assert.strictEqual(seen.length, 1);
        assert.strictEqual(seen[0].payload, 'second', 'in ioBroker the state is the source of truth');
    });

    it('"retained": an empty retained message deletes the retained value', async () => {
        start({ publishOnSubscribe: 'retained' });
        await wait(200);
        const publisher = await connect('rmCPub');
        await publisher.publishAsync('rmC/t', 'v', { retain: true });
        await wait(300);
        await publisher.publishAsync('rmC/t', '', { retain: true });
        await wait(300);

        const subscriber = await connect('rmCSub');
        const seen = collect(subscriber);
        await subscriber.subscribeAsync('rmC/#');
        await wait(800);

        assert.strictEqual(seen.length, 0, 'a deleted retained message must not be sent');
    });

    it('"retained": a value set in ioBroker counts as retained, unless "Publish without retain" is on', async () => {
        const started = start({ publishOnSubscribe: 'retained' });
        const adapter = started.adapter;
        let states = started.states;
        for (const id of ['javascript.0.rmD', 'mqtt.0.rmD.own']) {
            await adapter.setForeignObjectAsync(id, {
                type: 'state',
                common: { name: id, type: 'number', read: true, write: true, role: 'state' },
                native: {},
            });
        }
        await wait(200);
        states['javascript.0.rmD'] = { val: 1, ack: false, from: 'system.adapter.javascript.0' };
        server.onStateChange('javascript.0.rmD', states['javascript.0.rmD']);
        states['mqtt.0.rmD.own'] = { val: 2, ack: false, from: 'system.adapter.javascript.0' };
        server.onStateChange('mqtt.0.rmD.own', states['mqtt.0.rmD.own']);
        await wait(100);

        let subscriber = await connect('rmDSub');
        let seen = collect(subscriber);
        await subscriber.subscribeAsync('#');
        await wait(800);
        assert.deepStrictEqual(seen.map(m => m.topic).sort(), ['javascript/0/rmD', 'rmD/own']);

        await stop();
        adapter.config.noRetain = true;
        ({ states } = start({}, adapter));
        await wait(200);
        states['javascript.0.rmD'] = { val: 1, ack: false, from: 'system.adapter.javascript.0' };
        server.onStateChange('javascript.0.rmD', states['javascript.0.rmD']);
        await wait(100);

        subscriber = await connect('rmDSub2');
        seen = collect(subscriber);
        await subscriber.subscribeAsync('#');
        await wait(800);
        assert.strictEqual(seen.length, 0, 'a value published without RETAIN is not retained');
    });

    it('"all" (and the old checkbox value true): every known value is sent as before', async () => {
        for (const setting of ['all', true]) {
            start({ publishOnSubscribe: setting });
            await wait(200);
            await publishValues(`rmE${setting}`);

            const subscriber = await connect(`rmE${setting}Sub`);
            const seen = collect(subscriber);
            await subscriber.subscribeAsync(`rmE${setting}/#`);
            await wait(800);

            assert.deepStrictEqual(seen.map(m => m.topic).sort(), [`rmE${setting}/plain`, `rmE${setting}/ret`]);
            await stop();
        }
    });

    it('"none" (and the old checkbox value false): nothing is sent on subscribe', async () => {
        for (const setting of ['none', false]) {
            start({ publishOnSubscribe: setting });
            await wait(200);
            await publishValues(`rmF${setting}`);

            const subscriber = await connect(`rmF${setting}Sub`);
            const seen = collect(subscriber);
            await subscriber.subscribeAsync(`rmF${setting}/#`);
            await wait(800);

            assert.strictEqual(seen.length, 0);
            await stop();
        }
    });

    it('"Publish own states on connect" follows the same rule in mode "retained"', async () => {
        const { states } = start({
            publishOnSubscribe: 'retained',
            publishAllOnStart: true,
            sendOnStartInterval: 500,
        });
        await wait(200);
        await publishValues('rmG');
        assert.ok(states['mqtt.0.rmG.plain'], 'the value published without RETAIN is a known state');

        // once on subscribe and once on connect
        const client = await connect('rmGOnStart', 5);
        const seen = collect(client);
        await client.subscribeAsync('rmG/#');
        // Retain Handling 2 asks for no stored values at all
        const without = await connect('rmGWithout', 5);
        const seenWithout = collect(without);
        await without.subscribeAsync('rmG/#', { rh: 2 });
        await wait(1200);

        assert.deepStrictEqual(
            seen.map(m => m.topic),
            ['rmG/ret', 'rmG/ret'],
        );
        assert.deepStrictEqual(seenWithout, []);
    });

    it('MQTT 5 Retain Handling 1: the known value only for a new subscription', async () => {
        start({ publishOnSubscribe: 'all' });
        await wait(200);
        await publishValues('rmH');

        const client = await connect('rmHSub', 5);
        const seen = collect(client);
        await client.subscribeAsync({ 'rmH/ret': { qos: 0, rh: 1 }, 'rmH/#': { qos: 0, rh: 1 } });
        await wait(800);
        const first = seen.length;
        assert.ok(first >= 2, 'a new subscription gets the known values');

        seen.length = 0;
        await client.subscribeAsync({ 'rmH/ret': { qos: 0, rh: 1 }, 'rmH/#': { qos: 0, rh: 1 } });
        await wait(800);
        assert.strictEqual(seen.length, 0, 'the same subscription again must not send the values again');

        await client.subscribeAsync({ 'rmH/ret': { qos: 0, rh: 0 } });
        await wait(800);
        assert.deepStrictEqual(
            seen.map(m => m.topic),
            ['rmH/ret'],
            'with Retain Handling 0 every SUBSCRIBE sends the value',
        );
    });

    it('a second wildcard subscription does not send the values of the first one again', async () => {
        start({ publishOnSubscribe: 'all' });
        await wait(200);
        const publisher = await connect('rmIPub');
        await publisher.publishAsync('rmI/a/x', '1', { retain: true });
        await publisher.publishAsync('rmI/b/x', '2', { retain: true });
        await wait(300);

        const client = await connect('rmISub');
        const seen = collect(client);
        await client.subscribeAsync('rmI/a/#');
        await wait(800);
        seen.length = 0;
        await client.subscribeAsync('rmI/b/#');
        await wait(800);

        assert.deepStrictEqual(
            seen.map(m => m.topic),
            ['rmI/b/x'],
        );
    });

    it('which topics are retained is kept over a restart, a broken file starts with an empty list', async () => {
        const { adapter } = start({ publishOnSubscribe: 'retained' });
        await wait(200);
        await publishValues('rmJ');
        await stop();
        const stored = adapter.getStoredFile('mqtt.0', 'retained.json');
        assert.ok(stored, 'the list must be written on unload');
        assert.deepStrictEqual(JSON.parse(stored.toString()).retained, ['mqtt.0.rmJ.ret']);

        // a restart knows the retained topic; the states come back from the States DB
        let states: Record<string, any>;
        ({ states } = start({}, adapter));
        states['mqtt.0.rmJ.ret'] = { val: 'r1', ack: true };
        states['mqtt.0.rmJ.plain'] = { val: 'p1', ack: true };
        await wait(300);
        let subscriber = await connect('rmJSub');
        let seen = collect(subscriber);
        await subscriber.subscribeAsync('rmJ/#');
        await wait(800);
        assert.deepStrictEqual(
            seen.map(m => m.topic),
            ['rmJ/ret'],
        );
        await stop();

        await adapter.writeFileAsync('mqtt.0', 'retained.json', '{broken');
        ({ states } = start({}, adapter));
        states['mqtt.0.rmJ.ret'] = { val: 'r1', ack: true };
        await wait(300);
        subscriber = await connect('rmJSub2');
        seen = collect(subscriber);
        await subscriber.subscribeAsync('rmJ/#');
        await wait(800);
        assert.strictEqual(seen.length, 0, 'without a readable list nothing of this instance is retained');
    });
});

describe('MQTT server: messages to a new topic', function () {
    const mqtt = require('mqtt');
    this.timeout(15000);

    it('are written in the order they came while the object is created', async () => {
        const serverPort = ++port;
        const adapter = new Adapter({ port: serverPort, defaultQoS: 0, onchange: true });
        const written: unknown[] = [];
        const setState = adapter.setForeignStateAsync.bind(adapter);
        adapter.setForeignStateAsync = ((id: string, state: any, ...rest: any[]) => {
            if (id === 'mqtt.0.order.new') {
                written.push(typeof state === 'object' && state !== null ? state.val : state);
            }
            return (setState as any)(id, state, ...rest);
        }) as typeof adapter.setForeignStateAsync;
        const states: Record<string, any> = {};
        const server = new Server(adapter, states);
        await new Promise(resolve => setTimeout(resolve, 200));

        const client = mqtt.connect(`mqtt://127.0.0.1:${serverPort}`, { clientId: 'orderPub', reconnectPeriod: 0 });
        await new Promise(resolve => client.on('connect', resolve));
        // no await between them: all four arrive while the object of the topic is still being created
        for (const value of ['a', 'b', 'c', 'd']) {
            client.publish('order/new', value, { qos: 0 });
        }
        await new Promise(resolve => setTimeout(resolve, 800));

        client.end(true);
        await new Promise(resolve => server.destroy(resolve));
        assert.deepStrictEqual(written, ['a', 'b', 'c', 'd']);
        assert.strictEqual(states['mqtt.0.order.new'].val, 'd');
    });

    for (const known of [false, true]) {
        it(`a value that changes the type does not overtake the next one (${known ? 'known' : 'new'} topic)`, async () => {
            const serverPort = ++port;
            const adapter = new Adapter({ port: serverPort, defaultQoS: 0, onchange: true });
            const written: unknown[] = [];
            const setState = adapter.setForeignStateAsync.bind(adapter);
            adapter.setForeignStateAsync = ((id: string, state: any, ...rest: any[]) => {
                if (id === 'mqtt.0.stype.new') {
                    written.push(typeof state === 'object' && state !== null ? state.val : state);
                }
                return (setState as any)(id, state, ...rest);
            }) as typeof adapter.setForeignStateAsync;
            const states: Record<string, any> = {};
            const server = new Server(adapter, states);
            await new Promise(resolve => setTimeout(resolve, 200));

            const received: string[] = [];
            const subscriber = mqtt.connect(`mqtt://127.0.0.1:${serverPort}`, {
                clientId: `stypeSub${serverPort}`,
                reconnectPeriod: 0,
            });
            await new Promise(resolve => subscriber.on('connect', resolve));
            subscriber.on('message', (_topic: string, payload: Buffer) => received.push(payload.toString()));
            await new Promise(resolve => subscriber.subscribe('stype/#', { qos: 0 }, resolve));

            const publisher = mqtt.connect(`mqtt://127.0.0.1:${serverPort}`, {
                clientId: `stypePub${serverPort}`,
                reconnectPeriod: 0,
            });
            await new Promise(resolve => publisher.on('connect', resolve));
            if (known) {
                // the object exists with type number and has a value
                publisher.publish('stype/new', '1', { qos: 0 });
                await new Promise(resolve => setTimeout(resolve, 300));
            }
            // "x" changes the type to mixed while "2" waits behind it
            for (const value of known ? ['x', '2'] : ['1', 'x', '2']) {
                publisher.publish('stype/new', value, { qos: 0 });
            }
            await new Promise(resolve => setTimeout(resolve, 800));

            const obj = await adapter.getForeignObjectAsync('mqtt.0.stype.new');
            publisher.end(true);
            subscriber.end(true);
            await new Promise(resolve => server.destroy(resolve));
            assert.deepStrictEqual(written, [1, 'x', 2], 'before, "2" was written before "x"');
            assert.deepStrictEqual(received, ['1', 'x', '2'], 'before, "2" was forwarded before "x"');
            assert.strictEqual(states['mqtt.0.stype.new'].val, 2);
            assert.strictEqual(obj?.common.type, 'mixed');
        });
    }
});

describe('MQTT server: QoS of forwarded messages (#715)', function () {
    const mqtt = require('mqtt');
    this.timeout(20000);
    let suitePort: number;
    let open: any[] = [];
    let server: any = null;
    let adapter: Adapter;

    const wait = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

    /**
     * Starts a server with its own port, so every test gets fresh connections and sessions.
     *
     * @param config Settings of the instance
     */
    async function start(config: Record<string, any> = {}): Promise<void> {
        suitePort = ++port;
        adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true, extraSet: true, ...config });
        server = new Server(adapter, {});
        await wait(200);
    }

    afterEach(async () => {
        for (const client of open) {
            try {
                client.end(true);
            } catch {
                /* ignore */
            }
        }
        open = [];
        if (server) {
            await new Promise<void>(resolve => server.destroy(() => resolve()));
            server = null;
        }
    });

    type Received = { topic: string; payload: string; qos: number; properties?: any };

    /**
     * Connects a real mqtt.js client that records everything it receives, from the first packet on.
     *
     * @param clientId The client id
     * @param version The protocol level to announce
     * @param clean false to keep a persistent session
     * @returns The connected client, its messages in `got`
     */
    async function connect(clientId: string, version: 4 | 5 = 4, clean = true): Promise<any> {
        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            protocolId: 'MQTT',
            protocolVersion: version,
            clientId,
            clean,
            reconnectPeriod: 0,
            connectTimeout: 5000,
        });
        open.push(client);
        client.got = [] as Received[];
        client.on('message', (topic: string, payload: Buffer, packet: any) =>
            client.got.push({ topic, payload: payload.toString(), qos: packet.qos, properties: packet.properties }),
        );
        await new Promise<void>((resolve, reject) => {
            client.on('connect', () => resolve());
            client.on('error', reject);
        });
        return client;
    }

    /**
     * Lets the server forward a value another adapter wrote, as js-controller reports it.
     *
     * @param id The state ID
     * @param val The value
     * @param from The writer
     */
    async function changedInIoBroker(id: string, val: number, from = 'system.adapter.javascript.0'): Promise<void> {
        if (!(await adapter.getForeignObjectAsync(id))) {
            await adapter.setForeignObjectAsync(id, {
                _id: id,
                type: 'state',
                common: { name: id, type: 'number', role: 'value', read: true, write: true },
                native: {},
            });
        }
        await adapter.setForeignStateAsync(id, val, true);
        server.onStateChange(id, { val, ack: true, from, ts: Date.now() });
    }

    it('a message published with QoS 0 reaches a QoS 2 subscription with QoS 0 (MQTT-3.8.4-6)', async () => {
        await start();
        const subscriber = await connect('lowSub');
        await subscriber.subscribeAsync('fq/low', { qos: 2 });
        const publisher = await connect('lowPub');
        await publisher.publishAsync('fq/low', 'a', { qos: 0 });
        await wait(500);
        assert.deepStrictEqual(
            subscriber.got.map((m: Received) => m.qos),
            [0],
        );
    });

    it('a message published with QoS 2 reaches a QoS 1 subscription with QoS 1', async () => {
        await start();
        const subscriber = await connect('highSub');
        await subscriber.subscribeAsync('fq/high', { qos: 1 });
        const publisher = await connect('highPub');
        await publisher.publishAsync('fq/high', 'b', { qos: 2 });
        await wait(500);
        assert.deepStrictEqual(
            subscriber.got.map((m: Received) => m.qos),
            [1],
        );
    });

    it('a value from ioBroker goes out with the QoS of the subscription', async () => {
        await start();
        const subscriber = await connect('iobSub');
        await subscriber.subscribeAsync('fq/iob', { qos: 2 });
        await changedInIoBroker('mqtt.0.fq.iob', 5);
        await wait(500);
        assert.deepStrictEqual(
            subscriber.got.map((m: Received) => [m.payload, m.qos]),
            [['5', 2]],
        );
    });

    it('without "onchange" the value written for a client keeps the QoS it was published with', async () => {
        await start({ onchange: false });
        const subscriber = await connect('slowSub');
        await subscriber.subscribeAsync('fq/slow', { qos: 2 });
        const publisher = await connect('slowPub');
        await publisher.publishAsync('fq/slow', '1', { qos: 0 });
        await wait(300);
        // js-controller reports the value back with the instance as writer
        const written = await adapter.getForeignStateAsync('mqtt.0.fq.slow');
        server.onStateChange('mqtt.0.fq.slow', { ...written, from: 'system.adapter.mqtt.0' });
        await wait(300);
        // the next value comes from another adapter: the QoS of the subscription
        await changedInIoBroker('mqtt.0.fq.slow', 2);
        await wait(300);
        assert.deepStrictEqual(
            subscriber.got.map((m: Received) => [m.payload, m.qos]),
            [
                ['1', 0],
                ['2', 2],
            ],
        );
    });

    it('overlapping subscriptions deliver one message with the highest QoS (MQTT-3.3.5-1)', async () => {
        await start();
        const subscriber = await connect('overlapSub');
        await subscriber.subscribeAsync('ov/a', { qos: 0 });
        await subscriber.subscribeAsync('ov/#', { qos: 1 });
        const publisher = await connect('overlapPub');
        await publisher.publishAsync('ov/a', 'p', { qos: 2 });
        await wait(300);
        await changedInIoBroker('mqtt.0.ov.a', 7);
        await wait(300);
        assert.deepStrictEqual(
            subscriber.got.map((m: Received) => [m.payload, m.qos]),
            [
                ['p', 1],
                ['7', 1],
            ],
        );
    });

    it('MQTT 5: one message carries the identifiers of all matching subscriptions (MQTT-5.0 3.3.4)', async () => {
        await start();
        const subscriber = await connect('sidSub', 5);
        await subscriber.subscribeAsync({ 'sid/a': { qos: 1 } }, { properties: { subscriptionIdentifier: 3 } });
        await subscriber.subscribeAsync({ 'sid/+': { qos: 0 } }, { properties: { subscriptionIdentifier: 4 } });
        const publisher = await connect('sidPub', 5);
        await publisher.publishAsync('sid/a', 'x', { qos: 1 });
        await wait(500);
        assert.strictEqual(subscriber.got.length, 1, 'one message for both subscriptions');
        assert.strictEqual(subscriber.got[0].qos, 1);
        assert.deepStrictEqual([...subscriber.got[0].properties.subscriptionIdentifier].sort(), [3, 4]);
    });

    it('MQTT 5: an own message still arrives through a subscription without "No Local"', async () => {
        await start();
        const client = await connect('nlBoth', 5);
        await client.subscribeAsync({ 'nlx/a': { qos: 0, nl: true } }, { properties: { subscriptionIdentifier: 5 } });
        await client.subscribeAsync({ 'nlx/#': { qos: 1 } }, { properties: { subscriptionIdentifier: 6 } });
        // a command: only that goes back to its publisher with extraSet (#349)
        await client.publishAsync('nlx/a/set', 'z', { qos: 1 });
        await wait(500);
        assert.deepStrictEqual(
            client.got.map((m: Received) => [m.topic, m.qos, m.properties?.subscriptionIdentifier]),
            [['nlx/a/set', 1, 6]],
        );
    });

    it('an offline session keeps a message with the QoS it is delivered with', async () => {
        await start();
        const offline = await connect('offSub', 4, false);
        await offline.subscribeAsync('off/q', { qos: 1 });
        offline.end(true);
        await wait(200);

        const publisher = await connect('offPub');
        await publisher.publishAsync('off/q', 'kept', { qos: 2 });
        await wait(300);

        const back = await connect('offSub', 4, false);
        await wait(500);
        assert.deepStrictEqual(
            back.got.map((m: Received) => [m.payload, m.qos]),
            [['kept', 1]],
        );
    });

    it('a QoS 0 message kept for an offline session is sent once after the reconnect', async () => {
        await start();
        const offline = await connect('offZero', 4, false);
        await offline.subscribeAsync('off/zero', { qos: 0 });
        offline.end(true);
        await wait(200);

        const publisher = await connect('offZeroPub');
        await publisher.publishAsync('off/zero', 'once', { qos: 1 });
        await wait(300);

        const back = await connect('offZero', 4, false);
        await wait(500);
        back.end(true);
        await wait(200);
        // the next reconnect must not get it again
        const again = await connect('offZero', 4, false);
        await wait(500);
        assert.deepStrictEqual(
            back.got.map((m: Received) => [m.payload, m.qos]),
            [['once', 0]],
        );
        assert.deepStrictEqual(again.got, []);
    });
});

describe('MQTT server: send all states again periodically (#371)', function () {
    const mqtt = require('mqtt');
    this.timeout(10000);
    let server: any;
    let client: any;

    const wait = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

    after(done => {
        client?.end(true);
        server ? server.destroy(done) : done();
    });

    it('sends the values of the subscriptions again, but not the "Do not replay topics"', async () => {
        const suitePort = ++port;
        const config: Record<string, any> = {
            port: suitePort,
            defaultQoS: 0,
            onchange: true,
            republishInterval: 1,
            noReplayTopics: 'rp.command',
        };
        const adapter = new Adapter(config);
        const states: Record<string, any> = {};
        server = new Server(adapter, states);
        await wait(300);
        for (const name of ['value', 'command']) {
            const id = `mqtt.0.rp.${name}`;
            await adapter.setForeignObjectAsync(id, {
                _id: id,
                type: 'state',
                common: { name: id, type: 'number', role: 'value', read: true, write: true },
                native: {},
            });
            states[id] = { val: 5, ack: true };
        }

        client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, { clientId: 'republish', reconnectPeriod: 0 });
        const seen: string[] = [];
        client.on('message', (topic: string) => seen.push(topic));
        await new Promise(resolve => client.on('connect', resolve));
        await client.subscribeAsync('rp/#', { qos: 0 });
        await wait(2600);

        assert.ok(
            seen.filter(topic => topic === 'rp/value').length >= 2,
            `the value must come again every second: ${JSON.stringify(seen)}`,
        );
        assert.ok(!seen.includes('rp/command'), 'a "Do not replay topic" is not sent again');
    });
});

// Unloading closes the open connections. Their close handlers must not start new timers of the
// adapter: js-controller refuses them then and logs "setTimeout called, but adapter is shutting down".
describe('MQTT server: no new timers while unloading', function () {
    const mqtt = require('mqtt');
    this.timeout(10000);

    it('MQTT server: closing the connections on destroy starts no timer of the adapter', async () => {
        const suitePort = ++port;
        const adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true });
        const server = new Server(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 300));

        const client = mqtt.connect(`mqtt://127.0.0.1:${suitePort}`, {
            clientId: 'unloadClient',
            clean: true,
            reconnectPeriod: 0,
            protocolVersion: 5,
            will: { topic: 'unload/will', payload: 'gone', qos: 0, retain: true, properties: { willDelayInterval: 5 } },
            properties: { sessionExpiryInterval: 60 },
        });
        await new Promise<void>((resolve, reject) => {
            client.on('connect', () => resolve());
            client.on('error', reject);
        });
        await new Promise(resolve => setTimeout(resolve, 1500)); // let the client object update run

        const late: string[] = [];
        const setTimeoutOfAdapter = adapter.setTimeout.bind(adapter);
        let unloading = false;
        adapter.setTimeout = (func: (...args: any[]) => void, time: number, ...args: any[]): NodeJS.Timeout => {
            if (unloading) {
                late.push(new Error().stack!.split('\n')[2].trim());
            }
            return setTimeoutOfAdapter(func, time, ...args);
        };

        unloading = true;
        await new Promise<void>(resolve => server.destroy(() => resolve()));
        await new Promise(resolve => setTimeout(resolve, 500)); // close handlers run after the sockets are gone
        client.end(true);

        assert.deepStrictEqual(late, [], 'no adapter timer may be started while unloading');
    });
});

// "Value from JSON attribute" (#458): `{"value": 21.5}` is stored as the number 21.5
describe('MQTT server: value from a JSON attribute', function () {
    this.timeout(10000);

    it('MQTT server: stores the value of the attribute with its type', async () => {
        const suitePort = ++port;
        const adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true });
        (adapter.config as any).jsonValueAttribute = 'value';
        const server = new Server(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 300));

        const emitter = new Client(null, null, {
            url: `127.0.0.1:${suitePort}`,
            clean: true,
            clientId: 'jsonValueClient',
            resubscribe: false,
        });
        await new Promise(resolve => setTimeout(resolve, 500));
        emitter.publish('victron/temperature', '{"value": 21.5}', 0, () => {});
        emitter.publish('victron/other', '{"other": 1}', 0, () => {});
        await new Promise(resolve => setTimeout(resolve, 800));

        const state = await adapter.getForeignStateAsync('mqtt.0.victron.temperature');
        const obj = await adapter.getForeignObjectAsync('mqtt.0.victron.temperature');
        const other = await adapter.getForeignStateAsync('mqtt.0.victron.other');
        emitter.destroy();
        await new Promise<void>(resolve => server.destroy(() => resolve()));

        assert.strictEqual(state?.val, 21.5);
        assert.strictEqual((obj as ioBroker.StateObject)?.common.type, 'number');
        assert.strictEqual(other?.val, '{"other": 1}', 'a payload without the attribute is stored as before');
    });
});

// "Create topics at start" (#402): a created state can be written before anything was received,
// and a client subscribed to its topic gets the value under the configured topic
describe('MQTT server: topics created at start', function () {
    this.timeout(10000);
    const { createConfiguredTopics } = require('../build/lib/common');

    it('MQTT server: a value written to a created state goes out on its topic', async () => {
        const suitePort = ++port;
        const adapter = new Adapter({ port: suitePort, defaultQoS: 0, onchange: true });
        await createConfiguredTopics(adapter, [{ topic: 'plug1/relay/0/command', type: 'string' }], '', false, {});
        const server = new Server(adapter, {});
        await new Promise(resolve => setTimeout(resolve, 300));

        const received: { topic: string; payload: string }[] = [];
        let receiver: any;
        await new Promise<void>(resolve => {
            receiver = new Client(
                isConnected => {
                    if (isConnected) {
                        receiver.subscribe('plug1/#', { qos: 0 });
                        setTimeout(() => resolve(), 300);
                    }
                },
                (topic: string, data: Buffer) => received.push({ topic, payload: data.toString() }),
                { url: `127.0.0.1:${suitePort}`, clean: true, clientId: 'createTopicsClient', resubscribe: false },
            );
        });

        const id = 'mqtt.0.plug1.relay.0.command';
        const state = { val: 'on', ack: false, ts: Date.now(), lc: Date.now(), from: 'system.adapter.test.0', q: 0 };
        await adapter.setForeignStateAsync(id, state as ioBroker.State);
        server.onStateChange(id, state);
        await new Promise(resolve => setTimeout(resolve, 500));
        receiver.destroy();
        await new Promise<void>(resolve => server.destroy(() => resolve()));

        assert.deepStrictEqual(received, [{ topic: 'plug1/relay/0/command', payload: 'on' }]);
    });
});

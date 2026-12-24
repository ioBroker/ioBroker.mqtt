import * as path from 'node:path';
import assert from 'node:assert';
import { createConnection } from 'node:net';
import { tests } from '@iobroker/testing';
import { connect } from 'mqtt';
import MqttServer from './lib/mqttServer';
import MqttClient from './lib/mqttClient';

/**
 * Topic → ID mapping rules, taken 1:1 from the legacy testClient / testServer suites.
 * They cover the leading slash, the own namespace, a topic without any level, whitespace
 * (which becomes "_") and a foreign object that already exists.
 */
const RULES: Record<string, string> = {
    '/mqtt/0/test1': 'mqtt.0.test1',
    'mqtt/0/test2': 'mqtt.0.test2',
    test3: 'mqtt.0.test3',
    'te s t4': 'mqtt.0.te_s_t4',
    'testAdapter/0/testChannel/testState': 'testAdapter.0.testChannel.testState',
    '/testAdapter/0/testChannel/testState': 'testAdapter.0.testChannel.testState',
};

const USER = 'user';
const PASS = 'pass!?#1';

function wait(ms: number): Promise<void> {
    return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/**
 * Polls `fn` until it returns something truthy.
 *
 * @param what Describes the awaited value, used for the timeout error
 * @param fn Returns the value once it is there, a falsy value otherwise
 * @param timeoutMs How long to poll before giving up
 * @returns The value `fn` returned
 */
async function poll<T>(what: string, fn: () => Promise<T | undefined | null>, timeoutMs = 5000): Promise<T> {
    const until = Date.now() + timeoutMs;
    do {
        const value = await fn();
        if (value) {
            return value;
        }
        await wait(100);
    } while (Date.now() < until);

    throw new Error(`${what} did not appear within ${timeoutMs} ms`);
}

/** Collects everything a test MQTT client receives, so a test can await one specific topic. */
class Receiver {
    private received: { topic: string; message: string }[] = [];

    onMessage = (topic: string, message: Buffer): void => {
        this.received.push({ topic, message: message ? message.toString() : '' });
    };

    reset(): void {
        this.received = [];
    }

    /**
     * Counts the received messages of one topic.
     *
     * @param topic The topic to count
     * @returns The number of messages received on this topic
     */
    count(topic: string): number {
        return this.received.filter(m => m.topic === topic).length;
    }

    /**
     * Waits until a message for `topic` was received.
     *
     * @param topic The awaited topic
     * @param timeoutMs How long to wait before giving up
     * @returns The payload as string
     */
    async waitFor(topic: string, timeoutMs = 5000): Promise<string> {
        const hit = await poll(
            `Message for topic "${topic}"`,
            () => Promise.resolve(this.received.find(m => m.topic === topic)),
            timeoutMs,
        );
        return hit.message;
    }
}

/**
 * Connects one of the test MQTT clients and resolves once it is connected.
 *
 * @param name The client id
 * @param port The broker port
 * @param receiver Collects the received messages
 * @returns The connected client
 */
function connectClient(name: string, port: number, receiver: Receiver): Promise<MqttClient> {
    return new Promise<MqttClient>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${name} could not connect to 127.0.0.1:${port}`)), 15000);
        const client: MqttClient = new MqttClient(
            connected => {
                if (connected) {
                    clearTimeout(timer);
                    resolve(client);
                }
            },
            receiver.onMessage,
            { name, url: `127.0.0.1:${port}`, user: USER, pass: PASS },
        );
    });
}

/**
 * Resolves whether something accepts TCP connections on the port.
 *
 * @param port The port on 127.0.0.1
 * @returns true if a connection could be opened
 */
function isListening(port: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
        const socket = createConnection({ port, host: '127.0.0.1' });
        socket.once('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.once('error', () => resolve(false));
    });
}

/**
 * Connects once without reconnecting and reports whether the broker accepted the login.
 *
 * @param port The broker port
 * @param username The user name to log in with
 * @param password The password to log in with
 * @returns true if the broker accepted the connection
 */
function tryLogin(port: number, username: string, password: string): Promise<boolean> {
    return new Promise<boolean>(resolve => {
        const client = connect(`mqtt://127.0.0.1:${port}`, {
            clientId: `login_${Date.now()}`,
            username,
            password,
            reconnectPeriod: 0,
            connectTimeout: 5000,
        });
        let finished = false;
        const done = (accepted: boolean): void => {
            if (!finished) {
                finished = true;
                client.end(true);
                resolve(accepted);
            }
        };
        client.once('connect', () => done(true));
        client.once('error', () => done(false));
        client.once('close', () => done(false));
    });
}

// Test the MQTT adapter with the modern @iobroker/testing integration harness
tests.integration(path.join(__dirname, '..'), {
    allowedExitCodes: [11],

    defineAdditionalTests({ suite }) {
        // Test suite for basic adapter startup in server mode
        suite('MQTT Adapter Server Mode Tests', getHarness => {
            it('Should start adapter in server mode', async function () {
                this.timeout(40000);

                const harness = getHarness();

                // Configure adapter as server
                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'server',
                        port: 11883,
                        bind: '127.0.0.1',
                        user: 'testuser',
                        pass: 'testpass',
                        publish: '',
                        debug: false,
                        onchange: true,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                // Start the adapter
                await harness.startAdapterAndWait();

                // Wait for adapter to fully initialize
                await new Promise<void>(resolve => setTimeout(resolve, 3000));

                // Check if adapter is running
                const connectedState = await harness.states.getStateAsync('system.adapter.mqtt.0.connected');
                assert.ok(connectedState, 'Adapter should be connected');
                assert.strictEqual(connectedState.val, true, 'Adapter should be running');

                // Check if info states exist
                const aliveState = await harness.states.getStateAsync('system.adapter.mqtt.0.alive');
                assert.ok(aliveState, 'Alive state should exist');

                // Check that connection info state was created
                const connectionInfo = await harness.states.getStateAsync('mqtt.0.info.connection');
                assert.ok(connectionInfo, 'Connection info state should exist');
            });

            it('Should answer unknown sendTo commands and "test" without a message', async function () {
                this.timeout(30000);

                // the instance is still running from the test before
                const harness = getHarness();
                const send = (command: string): Promise<unknown> =>
                    new Promise((resolve, reject) => {
                        const timer = setTimeout(() => reject(new Error(`No answer to "${command}"`)), 10000);
                        harness.sendTo('mqtt.0', command, null, response => {
                            clearTimeout(timer);
                            resolve(response);
                        });
                    });

                assert.deepStrictEqual(await send('doesNotExist'), { error: 'Unknown command "doesNotExist"' });
                assert.deepStrictEqual(await send('test'), {
                    error: 'sendTo "test" needs a message like { url, port }',
                });
            });
        });

        // Test suite for client mode with external MQTT server
        suite('MQTT Adapter Client Mode Tests', getHarness => {
            let mqttServer: MqttServer;

            before(async function () {
                this.timeout(10000);

                // Start a test MQTT server on a different port (compiled from test/lib/mqttServer.ts)
                mqttServer = new MqttServer({
                    user: 'testuser',
                    pass: 'testpass',
                    port: 11884,
                });

                // Give server time to start
                await new Promise<void>(resolve => setTimeout(resolve, 2000));
            });

            after(async function () {
                if (mqttServer) {
                    try {
                        await new Promise<void>(resolve => {
                            mqttServer.stop(() => resolve());
                        });
                    } catch (e) {
                        // Ignore errors on cleanup
                        console.log('Error stopping MQTT server:', (e as Error).message);
                    }
                }
            });

            it('Should start adapter in client mode and connect', async function () {
                this.timeout(40000);

                const harness = getHarness();

                // Configure adapter as client
                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'client',
                        url: '127.0.0.1',
                        port: 11884,
                        user: 'testuser',
                        pass: 'testpass',
                        publish: '',
                        debug: false,
                        onchange: true,
                        patterns: '#', // Subscribe to all topics
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                // Start the adapter
                await harness.startAdapterAndWait();

                // Wait for adapter to connect
                await new Promise<void>(resolve => setTimeout(resolve, 5000));

                // Check if adapter is running
                const connectedState = await harness.states.getStateAsync('system.adapter.mqtt.0.connected');
                assert.ok(connectedState, 'Adapter should be connected');
                assert.strictEqual(connectedState.val, true, 'Adapter should be running');

                // Check connection info state exists
                const connectionInfo = await harness.states.getStateAsync('mqtt.0.info.connection');
                assert.ok(connectionInfo, 'Connection info should exist');
            });
        });

        // Ported from the legacy testServer suite (@iobroker/legacy-testing): the adapter acts as
        // the broker and a real js-controller stores the objects/states. This covers what the
        // simulated-adapter unit tests cannot — the object DB, the auto-created folder structure,
        // the encrypted credentials and the adapter process itself.
        suite('MQTT Adapter Server Mode: topic mapping', getHarness => {
            const PORT = 11887;
            const emitterRx = new Receiver();
            const detectorRx = new Receiver();
            let emitter: MqttClient;
            let detector: MqttClient;

            before(async function () {
                this.timeout(90000);

                const harness = getHarness();

                // A foreign state the adapter has to write into instead of creating one of its own
                await harness.objects.setObjectAsync('testAdapter.0.testChannel.testState', {
                    type: 'state',
                    common: { name: 'testState', type: 'string', read: true, write: true, role: 'variable' },
                    native: {},
                });

                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'server',
                        port: PORT,
                        bind: '127.0.0.1',
                        user: USER,
                        pass: PASS,
                        publish: 'mqtt.0.*',
                        debug: false,
                        onchange: false,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                await harness.startAdapterAndWait();
                await wait(2000);

                emitter = await connectClient('Emitter', PORT, emitterRx);
                detector = await connectClient('Detector', PORT, detectorRx);
                await wait(500);
            });

            after(async () => {
                emitter?.stop();
                detector?.stop();
                await wait(500);
            });

            it('MQTT server: the authenticated clients show up in info.connection', async function () {
                this.timeout(15000);
                const harness = getHarness();

                await poll(
                    'info.connection with both clients',
                    async () => {
                        const state = await harness.states.getStateAsync('mqtt.0.info.connection');
                        const val = typeof state?.val === 'string' ? state.val : '';
                        return (val.includes('Emitter') && val.includes('Detector')) || undefined;
                    },
                    10000,
                );
            });

            for (const topic of Object.keys(RULES)) {
                const id = RULES[topic];

                it(`MQTT server: a message on "${topic}" is stored in "${id}"`, async function () {
                    this.timeout(15000);
                    const harness = getHarness();
                    const value = `Roger${Math.round(Math.random() * 100)}`;

                    await new Promise<void>((resolve, reject) =>
                        emitter.publish(topic, value, (err?: Error) => (err ? reject(err) : resolve())),
                    );

                    const obj = await poll<ioBroker.Object>(`Object "${id}"`, () => harness.objects.getObjectAsync(id));
                    assert.strictEqual(obj._id, id);
                    assert.strictEqual(obj.type, 'state');
                    if (topic.includes('mqtt')) {
                        assert.strictEqual(obj.native.topic, topic, 'The object must remember its topic');
                    }

                    const state = await poll(`State "${id}" with value "${value}"`, async () => {
                        const s = await harness.states.getStateAsync(id);
                        return s?.val === value ? s : undefined;
                    });
                    assert.strictEqual(state.ack, true, 'A value from a client is an acknowledged status');
                });
            }

            for (const topic of Object.keys(RULES)) {
                const id = RULES[topic];
                if (!id.includes('mqtt')) {
                    // Only the states covered by the "publish" mask are sent back to the clients
                    continue;
                }

                it(`MQTT server: a change of "${id}" is published as "${topic}"`, async function () {
                    this.timeout(15000);
                    const harness = getHarness();
                    const value = `NewRoger${Math.round(Math.random() * 100)}`;

                    emitterRx.reset();
                    await harness.states.setStateAsync(id, { val: value, ack: false });

                    assert.strictEqual(await emitterRx.waitFor(topic), value);
                });
            }

            it('MQTT server: a message of one client is forwarded to the other one', async function () {
                this.timeout(15000);
                const topic = '/mqtt/0/test1';
                const value = 'AABB';

                detectorRx.reset();
                await new Promise<void>((resolve, reject) =>
                    emitter.publish(topic, JSON.stringify({ val: value, ack: false }), (err?: Error) =>
                        err ? reject(err) : resolve(),
                    ),
                );

                assert.strictEqual(await detectorRx.waitFor(topic), value);
            });

            it('MQTT server: info.connection follows a client reconnect', async function () {
                this.timeout(60000);
                const harness = getHarness();

                emitter.stop();
                detector.stop();

                await poll(
                    'info.connection without the test clients',
                    async () => {
                        const state = await harness.states.getStateAsync('mqtt.0.info.connection');
                        const val = typeof state?.val === 'string' ? state.val : '';
                        return (!val.includes('Emitter') && !val.includes('Detector')) || undefined;
                    },
                    30000,
                );

                emitter = await connectClient('Emitter', PORT, emitterRx);
                detector = await connectClient('Detector', PORT, detectorRx);

                await poll(
                    'info.connection with the test clients again',
                    async () => {
                        const state = await harness.states.getStateAsync('mqtt.0.info.connection');
                        const val = typeof state?.val === 'string' ? state.val : '';
                        return (val.includes('Emitter') && val.includes('Detector')) || undefined;
                    },
                    30000,
                );
            });
        });

        // User and password come from the central credential storage instead of the instance config (#673)
        suite('MQTT Adapter Server Mode: central credentials', getHarness => {
            const PORT = 11891;
            const CREDENTIAL_ID = 'system.credentials.mqttTest';

            before(async function () {
                this.timeout(90000);

                const harness = getHarness();

                // The same structure the admin writes (Settings → Credentials), the password encrypted with the system secret
                await harness.objects.setObjectAsync(CREDENTIAL_ID, {
                    type: 'config',
                    common: { name: 'MQTT test' },
                    native: {
                        type: 'custom',
                        version: 1,
                        encryptedFields: ['password'],
                        login: USER,
                        password: await harness.encryptValue(PASS),
                    },
                });

                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'server',
                        port: PORT,
                        bind: '127.0.0.1',
                        user: '',
                        pass: '',
                        credentialId: CREDENTIAL_ID,
                        publish: 'mqtt.0.*',
                        debug: false,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                await harness.startAdapterAndWait();
                // tryLogin() does not retry, so the broker has to listen before the tests start.
                // It takes a few seconds after the start, longer on slow CI runners.
                await poll(`the broker on port ${PORT}`, () => isListening(PORT), 30000);
            });

            it('MQTT server: accepts the login of the selected credentials', async function () {
                this.timeout(15000);
                assert.strictEqual(await tryLogin(PORT, USER, PASS), true);
            });

            it('MQTT server: refuses a wrong password, so the credentials are really used', async function () {
                this.timeout(15000);
                assert.strictEqual(await tryLogin(PORT, USER, 'wrong'), false);
            });
        });

        // Ported from the legacy testClient suite (@iobroker/legacy-testing): the adapter is a
        // client of an external broker.
        suite('MQTT Adapter Client Mode: topic mapping', getHarness => {
            const PORT = 11889;
            const emitterRx = new Receiver();
            let mqttServer: MqttServer;
            let emitter: MqttClient;

            before(async function () {
                this.timeout(90000);

                const harness = getHarness();

                await harness.objects.setObjectAsync('testAdapter.0.testChannel.testState', {
                    type: 'state',
                    common: { name: 'testState', type: 'string', read: true, write: true, role: 'variable' },
                    native: {},
                });

                // The test broker announces the "testServer/..." topics to every client that
                // connects, which is what the folder test below relies on.
                mqttServer = new MqttServer({ user: USER, pass: PASS, port: PORT });
                await wait(2000);

                emitter = await connectClient('Emitter', PORT, emitterRx);

                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'client',
                        url: '127.0.0.1',
                        port: PORT,
                        user: USER,
                        pass: PASS,
                        publish: 'mqtt.0.*',
                        patterns: '#',
                        debug: false,
                        onchange: false,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                await harness.startAdapterAndWait();
                await wait(3000);
            });

            after(async () => {
                emitter?.stop();
                if (mqttServer) {
                    await new Promise<void>(resolve => mqttServer.stop(() => resolve()));
                }
                await wait(500);
            });

            it('MQTT client: the parent folders of a deep topic are created', async function () {
                this.timeout(20000);
                const harness = getHarness();

                const folder = await poll<ioBroker.Object>('Folder "mqtt.0.testServer"', () =>
                    harness.objects.getObjectAsync('mqtt.0.testServer'),
                );
                assert.strictEqual(folder.type, 'folder');

                const deepFolder = await poll<ioBroker.Object>(
                    'Folder "mqtt.0.testServer.long.test.path.into.ioBroker"',
                    () => harness.objects.getObjectAsync('mqtt.0.testServer.long.test.path.into.ioBroker'),
                );
                assert.strictEqual(deepFolder.type, 'folder');

                const leaf = await poll<ioBroker.Object>('Object of the deep state', () =>
                    harness.objects.getObjectAsync('mqtt.0.testServer.long.test.path.into.ioBroker.connected'),
                );
                assert.strictEqual(leaf.type, 'state');

                const state = await poll('Value of the deep state', async () => {
                    const s = await harness.states.getStateAsync(
                        'mqtt.0.testServer.long.test.path.into.ioBroker.connected',
                    );
                    return s?.val === true ? s : undefined;
                });
                assert.strictEqual(state.val, true);
            });

            for (const topic of Object.keys(RULES)) {
                const id = RULES[topic];

                it(`MQTT client: a message on "${topic}" is stored in "${id}"`, async function () {
                    this.timeout(15000);
                    const harness = getHarness();
                    const value = `Roger${Math.round(Math.random() * 100)}`;

                    await new Promise<void>((resolve, reject) =>
                        emitter.publish(topic, value, (err?: Error) => (err ? reject(err) : resolve())),
                    );

                    const obj = await poll<ioBroker.Object>(`Object "${id}"`, () => harness.objects.getObjectAsync(id));
                    assert.strictEqual(obj._id, id);
                    assert.strictEqual(obj.type, 'state');
                    if (topic.includes('mqtt')) {
                        assert.strictEqual(obj.native.topic, topic, 'The object must remember its topic');
                    }

                    const state = await poll(`State "${id}" with value "${value}"`, async () => {
                        const s = await harness.states.getStateAsync(id);
                        return s?.val === value ? s : undefined;
                    });
                    assert.strictEqual(state.ack, true, 'A value from the broker is an acknowledged status');
                });
            }

            for (const topic of Object.keys(RULES)) {
                const id = RULES[topic];
                if (!id.includes('mqtt')) {
                    continue;
                }

                it(`MQTT client: a change of "${id}" is published as "${topic}"`, async function () {
                    this.timeout(15000);
                    const harness = getHarness();
                    const value = `NewRoger${Math.round(Math.random() * 100)}`;

                    emitterRx.reset();
                    await harness.states.setStateAsync(id, { val: value, ack: false });

                    assert.strictEqual(await emitterRx.waitFor(topic), value);
                });
            }

            it('MQTT client: reconnects after the broker was down', async function () {
                this.timeout(120000);
                const harness = getHarness();

                await new Promise<void>(resolve => mqttServer.stop(() => resolve()));

                await poll(
                    'info.connection === false',
                    async () => {
                        const state = await harness.states.getStateAsync('mqtt.0.info.connection');
                        return (state && !state.val) || undefined;
                    },
                    45000,
                );

                mqttServer = new MqttServer({ user: USER, pass: PASS, port: PORT });

                await poll(
                    'info.connection === true',
                    async () => {
                        const state = await harness.states.getStateAsync('mqtt.0.info.connection');
                        return state?.val || undefined;
                    },
                    45000,
                );
            });
        });
        // #746: in client mode the own namespace is subscribed, and a publish pattern inside it
        // (here "mqtt.0.loop.*") was subscribed a second time. Every state change then arrived
        // twice, the second one was not recognised as an echo, and the value went back and forth
        // between broker and adapter without end.
        suite('MQTT Adapter Client Mode: no echo loop with a publish pattern in the own namespace', getHarness => {
            const PORT = 11890;
            const emitterRx = new Receiver();
            let mqttServer: MqttServer;
            let emitter: MqttClient;

            before(async function () {
                this.timeout(90000);
                const harness = getHarness();

                mqttServer = new MqttServer({ user: USER, pass: PASS, port: PORT });
                await wait(2000);
                emitter = await connectClient('LoopEmitter', PORT, emitterRx);

                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'client',
                        url: '127.0.0.1',
                        port: PORT,
                        user: USER,
                        pass: PASS,
                        publish: 'mqtt.0.loop.*',
                        patterns: '#',
                        doNotSubscribeOwnStates: false,
                        sendAckToo: true,
                        noEchoInterval: 2000,
                        debug: false,
                        onchange: false,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                await harness.startAdapterAndWait();
                await wait(3000);
            });

            after(async () => {
                emitter?.stop();
                if (mqttServer) {
                    await new Promise<void>(resolve => mqttServer.stop(() => resolve()));
                }
                await wait(500);
            });

            it('MQTT client: a received value is stored once and not sent back to the broker', async function () {
                this.timeout(20000);
                const harness = getHarness();

                emitterRx.reset();
                await new Promise<void>((resolve, reject) =>
                    emitter.publish('loop/value', 'ping', (err?: Error) => (err ? reject(err) : resolve())),
                );

                await poll('State "mqtt.0.loop.value"', async () => {
                    const s = await harness.states.getStateAsync('mqtt.0.loop.value');
                    return s?.val === 'ping' ? s : undefined;
                });
                await wait(3000);

                // the broker forwards the message of the emitter once to the emitter itself;
                // every further copy would be an echo of the adapter
                assert.ok(
                    emitterRx.count('loop/value') <= 1,
                    `"loop/value" was received ${emitterRx.count('loop/value')} times`,
                );
            });
        });

        suite('MQTT Adapter Server Mode: "Secure" without certificates', getHarness => {
            const PORT = 11892;

            before(async function () {
                this.timeout(90000);

                const harness = getHarness();
                await harness.changeAdapterConfig('mqtt', {
                    native: {
                        type: 'server',
                        port: PORT,
                        bind: '127.0.0.1',
                        ssl: true,
                        certPublic: '',
                        certPrivate: '',
                        certChained: '',
                        publish: 'mqtt.0.*',
                        debug: false,
                    },
                    common: {
                        enabled: true,
                        loglevel: 'info',
                    },
                });

                await harness.startAdapterAndWait();
            });

            it('MQTT server: keeps running with an error instead of crashing, and does not listen', async function () {
                this.timeout(20000);
                await wait(5000);
                assert.strictEqual(getHarness().didAdapterStop(), false, 'the adapter process has ended');
                assert.strictEqual(await isListening(PORT), false);
            });
        });
    },
});

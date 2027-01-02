import assert from 'node:assert';
import { connect } from 'mqtt';
import Adapter from './lib/adapterSim';

// The compiled adapter under test (build/) ships no type declarations, so load it untyped.
const { healthFindings, trackLogin, REJECTED_FOR } = require('../build/lib/health');
const Server = require('../build/lib/MQTTServer').default;

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const none = { broker: '192.168.1.5', brokerProblem: null, rejectedLogins: {} };

describe('Findings for the system health of admin', function () {
    it('reports nothing while all is well', () => {
        assert.deepStrictEqual(healthFindings(none, NOW), []);
    });

    it('client mode: reports a refused login and a refused certificate of the broker', () => {
        const [login] = healthFindings({ ...none, brokerProblem: 'login' }, NOW);
        assert.deepStrictEqual(
            [login.check, login.severity, login.lens, login.subject, login.link],
            ['brokerRefusedLogin', 'error', 'config', undefined, undefined],
        );
        assert.strictEqual(
            login.message.en,
            'The MQTT broker 192.168.1.5 refuses the user or the password of the mqtt adapter',
        );

        for (const problem of ['certificate', 'clientCertificate']) {
            const [finding] = healthFindings({ ...none, brokerProblem: problem }, NOW);
            assert.strictEqual(finding.check, 'brokerCertificate');
            assert.strictEqual(finding.severity, 'error');
            assert.ok(finding.message.de.includes('192.168.1.5'), finding.message.de);
        }
    });

    it('server mode: remembers refused clients until they log in or stop trying', () => {
        const rejected: Record<string, { ip: string; time: number }> = {};
        trackLogin(rejected, 'sensor-1', '192.168.1.20', false, NOW);
        trackLogin(rejected, 'sensor-2', '192.168.1.21', false, NOW);
        trackLogin(rejected, '', '', false, NOW);

        const findings = healthFindings({ ...none, rejectedLogins: rejected }, NOW + 60_000);
        assert.deepStrictEqual(
            findings.map((f: any) => [f.check, f.severity, f.lens, f.subject]),
            [
                ['clientLoginRejected', 'warning', 'security', 'sensor-1'],
                ['clientLoginRejected', 'warning', 'security', 'sensor-2'],
            ],
        );
        assert.strictEqual(
            findings[0].message.en,
            'The broker of the mqtt adapter refuses the client "sensor-1" (192.168.1.20): wrong user or password',
        );

        // a client that logs in is no longer reported
        trackLogin(rejected, 'sensor-1', '192.168.1.20', true, NOW + 60_000);
        assert.deepStrictEqual(Object.keys(rejected), ['sensor-2']);

        // a client that stopped trying is no longer reported, and forgotten with the next login
        assert.deepStrictEqual(healthFindings({ ...none, rejectedLogins: rejected }, NOW + REJECTED_FOR + 1), []);
        trackLogin(rejected, 'sensor-3', '192.168.1.22', true, NOW + REJECTED_FOR + 1);
        assert.deepStrictEqual(rejected, {});
    });

    it('has every text in every language', () => {
        const findings = [
            ...healthFindings({ ...none, brokerProblem: 'login' }, NOW),
            ...healthFindings({ ...none, brokerProblem: 'certificate' }, NOW),
            ...healthFindings({ ...none, brokerProblem: 'clientCertificate' }, NOW),
            ...healthFindings({ ...none, rejectedLogins: { a: { ip: '1.2.3.4', time: NOW } } }, NOW),
        ];
        assert.strictEqual(findings.length, 4);
        for (const finding of findings) {
            for (const texts of [finding.title, finding.message]) {
                assert.strictEqual(Object.keys(texts).length, 11);
                assert.ok(Object.values(texts).every((text: any) => text && !text.includes('%s')));
            }
        }
    });

    describe('the broker', function () {
        this.timeout(10000);
        const port = 1950;
        let server: any;

        before(done => {
            const adapter = new Adapter({ port, defaultQoS: 0, user: 'user', pass: 'secret' });
            server = new Server(adapter, {});
            setTimeout(done, 300);
        });

        after(done => {
            server.destroy(done);
        });

        /**
         * Connects once and reports whether the broker accepted the login
         *
         * @param password The password to log in with
         */
        function login(password: string): Promise<boolean> {
            return new Promise(resolve => {
                const client = connect(`mqtt://127.0.0.1:${port}`, {
                    clientId: 'sensor-1',
                    username: 'user',
                    password,
                    reconnectPeriod: 0,
                });
                client.on('connect', () => {
                    client.end(true);
                    resolve(true);
                });
                client.on('error', () => {
                    client.end(true);
                    resolve(false);
                });
            });
        }

        it('reports a client with a wrong password until it logs in', async () => {
            assert.strictEqual(await login('wrong'), false);
            assert.deepStrictEqual(Object.keys(server.rejectedLogins), ['sensor-1']);
            assert.strictEqual(server.rejectedLogins['sensor-1'].ip.endsWith('127.0.0.1'), true);

            assert.strictEqual(await login('secret'), true);
            assert.deepStrictEqual(Object.keys(server.rejectedLogins), []);
        });
    });
});

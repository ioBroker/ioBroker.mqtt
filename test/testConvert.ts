import assert from 'node:assert';

// The compiled adapter under test (build/) ships no type declarations, so load it untyped.
const {
    convertMessage,
    convertTopic2id,
    convertID2topic,
    pattern2RegEx,
    parseTopicList,
    findEchoIndex,
    findIdForTopic,
    parseSharedTopic,
    clientId2objectId,
    idPattern2RegEx,
    isValidTopicFilter,
    topicFilter2RegEx,
    plainAddress,
    publishDefaultFix,
    replayMode,
    publishOnSubscribeFix,
    clientCertificateOptions,
    parsePublishMask,
    createConfiguredTopics,
} = require('../build/lib/common');
import AdapterSim from './lib/adapterSim';

// Minimal adapter stub – convertMessage only uses `log` (for the invalid-JSON debug branch).
const adapter = {
    namespace: 'mqtt.0',
    log: { debug() {}, info() {}, warn() {}, error() {} },
} as unknown as ioBroker.Adapter;

describe('Test convert version', function () {
    it('Number', () => {
        assert.deepStrictEqual(convertMessage('data', '233.57', adapter, false), {
            message: 233.57,
            isStateObject: false,
        });
    });

    it('an empty payload is no number (#499)', () => {
        assert.deepStrictEqual(convertMessage('data', '', adapter, false), { message: '', isStateObject: false });
        assert.deepStrictEqual(convertMessage('data', Buffer.from(''), adapter, false), {
            message: '',
            isStateObject: false,
        });
        assert.deepStrictEqual(convertMessage('data', ' ', adapter, false), { message: ' ', isStateObject: false });
    });

    describe('parseCharCodes', () => {
        it('converts valid comma-separated char codes when enabled', () => {
            assert.deepStrictEqual(convertMessage('data', '72,101,108,108,111', adapter, true), {
                message: 'Hello',
                isStateObject: false,
            });
        });

        it('leaves the message untouched when disabled (default)', () => {
            assert.deepStrictEqual(convertMessage('data', '72,101,108,108,111', adapter, false), {
                message: '72,101,108,108,111',
                isStateObject: false,
            });
        });

        it('does not convert large numbers (NUKI regression) even when enabled', () => {
            // "3,0,442236930,1,2" contains values > 255 → must stay a raw string, not become garbage
            assert.deepStrictEqual(convertMessage('data', '3,0,442236930,1,2', adapter, true), {
                message: '3,0,442236930,1,2',
                isStateObject: false,
            });
        });

        it('does not convert when a value is negative even when enabled', () => {
            assert.deepStrictEqual(convertMessage('data', '65,66,67,-1', adapter, true), {
                message: '65,66,67,-1',
                isStateObject: false,
            });
        });

        it('does not convert when a later part is not a number', () => {
            assert.deepStrictEqual(convertMessage('data', '65,66,67,abc', adapter, true), {
                message: '65,66,67,abc',
                isStateObject: false,
            });
        });

        it('accepts the whole 0-255 range when enabled', () => {
            const result = convertMessage('data', '0,128,255', adapter, true);
            assert.strictEqual(result.isStateObject, false);
            assert.strictEqual(result.message, String.fromCharCode(0, 128, 255));
        });
    });

    describe('jsonValueAttribute (#458)', () => {
        const convert = (
            message: string,
            attribute: string,
            parsing: 'full' | 'noStateObjects' | 'none' = 'full',
        ): ReturnType<typeof convertMessage> =>
            convertMessage('data', message, adapter, false, parsing, undefined, attribute);

        it('takes a number from the attribute', () => {
            assert.deepStrictEqual(convert('{"value": 21.5}', 'value'), { message: 21.5, isStateObject: false });
        });
        it('takes a boolean from the attribute', () => {
            assert.deepStrictEqual(convert('{"value": false}', 'value'), { message: false, isStateObject: false });
        });
        it('converts a string of the attribute like a plain payload', () => {
            assert.deepStrictEqual(convert('{"value": "12,5"}', 'value'), { message: 12.5, isStateObject: false });
            assert.deepStrictEqual(convert('{"value": "on"}', 'value'), { message: 'on', isStateObject: false });
        });
        it('keeps the whole payload without the attribute, with null, an object or an array', () => {
            for (const message of ['{"other": 1}', '{"value": null}', '{"value": {"a": 1}}', '{"value": [1, 2]}']) {
                assert.deepStrictEqual(convert(message, 'value'), { message, isStateObject: false });
            }
        });
        it('changes nothing when empty, for invalid JSON and with "none"', () => {
            assert.deepStrictEqual(convert('{"value": 1}', ''), { message: '{"value": 1}', isStateObject: false });
            assert.deepStrictEqual(convert('{"value": 1', 'value'), { message: '{"value": 1', isStateObject: false });
            assert.deepStrictEqual(convert('{"value": 1}', 'value', 'none'), {
                message: '{"value": 1}',
                isStateObject: false,
            });
        });
        it('still takes over an ioBroker state object without the attribute', () => {
            assert.deepStrictEqual(convert('{"val": 3, "ack": true}', 'value'), {
                message: { val: 3, ack: true },
                isStateObject: true,
            });
        });
    });

    describe('payloadParsing', () => {
        const stateJson = '{"val":0,"ack":true}';
        const foreignJson = '{"event":"up","val":0}';

        it('"full" (default) takes over a pure ioBroker state object', () => {
            assert.deepStrictEqual(convertMessage('data', stateJson, adapter, false, 'full'), {
                message: { val: 0, ack: true },
                isStateObject: true,
            });
        });

        it('"full" keeps a JSON with foreign attributes as string', () => {
            assert.deepStrictEqual(convertMessage('data', foreignJson, adapter, false, 'full'), {
                message: foreignJson,
                isStateObject: false,
            });
        });

        it('"noStateObjects" keeps even a pure state object as string', () => {
            assert.deepStrictEqual(convertMessage('data', stateJson, adapter, false, 'noStateObjects'), {
                message: stateJson,
                isStateObject: false,
            });
        });

        it('"noStateObjects" still converts numbers and booleans', () => {
            assert.deepStrictEqual(convertMessage('data', '233.57', adapter, false, 'noStateObjects'), {
                message: 233.57,
                isStateObject: false,
            });
            assert.deepStrictEqual(convertMessage('data', 'true', adapter, false, 'noStateObjects'), {
                message: true,
                isStateObject: false,
            });
        });

        it('"none" keeps numbers, booleans and JSON as string', () => {
            for (const payload of ['233.57', 'true', 'false', stateJson, foreignJson]) {
                assert.deepStrictEqual(convertMessage('data', payload, adapter, false, 'none'), {
                    message: payload,
                    isStateObject: false,
                });
            }
        });

        it('"none" still honours parseCharCodes, because its result is a string too', () => {
            assert.deepStrictEqual(convertMessage('data', '72,101,108,108,111', adapter, true, 'none'), {
                message: 'Hello',
                isStateObject: false,
            });
        });

        it('omitting the parameter behaves like "full"', () => {
            assert.deepStrictEqual(convertMessage('data', stateJson, adapter, false), {
                message: { val: 0, ack: true },
                isStateObject: true,
            });
        });
    });

    describe('convertTopic2id dotToUnderscore', () => {
        it('keeps dots as hierarchy separators when disabled (default)', () => {
            // Wolf heating (ism7mqtt) sends "HK1.Vorlauftemperatur" → dot creates an extra level
            assert.strictEqual(
                convertTopic2id('wolf/HK1.Vorlauftemperatur', false, '', 'mqtt.0'),
                'wolf.HK1.Vorlauftemperatur',
            );
        });

        it('replaces dots in topic names with underscore when enabled', () => {
            assert.strictEqual(
                convertTopic2id('wolf/HK1.Vorlauftemperatur', false, '', 'mqtt.0', true),
                'wolf.HK1_Vorlauftemperatur',
            );
        });

        it('replaces every dot, also with multiple levels and dots', () => {
            assert.strictEqual(convertTopic2id('a/b.c/d.e.f', false, '', 'mqtt.0', true), 'a.b_c.d_e_f');
        });

        it('does not touch a topic without dots when enabled', () => {
            assert.strictEqual(convertTopic2id('a/b/c', false, '', 'mqtt.0', true), 'a.b.c');
        });

        it('still strips the own namespace when enabled', () => {
            assert.strictEqual(convertTopic2id('mqtt/0/a.b', false, '', 'mqtt.0', true), 'a_b');
        });
    });

    describe('pattern2RegEx dotToUnderscore', () => {
        it('an ignored-topic pattern with a dotted name matches the converted id', () => {
            const regex = new RegExp(pattern2RegEx('wolf/HK1.Vorlauftemperatur', adapter, '', true));
            const id = convertTopic2id('wolf/HK1.Vorlauftemperatur', false, '', 'mqtt.0', true);
            assert.strictEqual(regex.test(id), true);
        });

        it('a wildcard pattern still matches an underscore-converted id', () => {
            const regex = new RegExp(pattern2RegEx('wolf/#', adapter, '', true));
            const id = convertTopic2id('wolf/HK1.Vorlauftemperatur', false, '', 'mqtt.0', true);
            assert.strictEqual(regex.test(id), true);
        });
    });

    describe('idPattern2RegEx', () => {
        const matches = (pattern: string, id: string): boolean => new RegExp(idPattern2RegEx(pattern)).test(id);

        it('"+" is exactly one whole level', () => {
            assert.strictEqual(matches('sport.+', 'sport.tennis'), true);
            assert.strictEqual(matches('sport.+', 'sport.tennis.player1'), false);
            assert.strictEqual(matches('sport.+', 'xsport.tennis'), false);
            assert.strictEqual(matches('+', 'sport'), true);
            assert.strictEqual(matches('+', 'sport.tennis'), false);
            assert.strictEqual(matches('+.tennis', 'sport.tennis'), true);
            assert.strictEqual(matches('+.tennis', 'sport.tennisx'), false);
        });

        it('a trailing "#" or "*" matches the parent and everything below', () => {
            assert.strictEqual(matches('sport.#', 'sport'), true);
            assert.strictEqual(matches('sport.#', 'sport.tennis.player1'), true);
            assert.strictEqual(matches('sport.#', 'sports.tennis'), false);
            assert.strictEqual(matches('mqtt.0.*', 'mqtt.0.a.b'), true);
            assert.strictEqual(matches('#', 'anything.at.all'), true);
        });

        it('an exact filter matches only the whole ID', () => {
            assert.strictEqual(matches('a.b', 'a.b'), true);
            assert.strictEqual(matches('a.b', 'xa.b.c'), false);
        });

        it('characters that are special in regular expressions are literal', () => {
            for (const pattern of ['a.(.#', 'b.[x].+', 'c.?', 'd.{1}', 'e.$x', 'f.a|b', 'g.\\']) {
                assert.doesNotThrow(() => new RegExp(idPattern2RegEx(pattern)), pattern);
            }
            assert.strictEqual(matches('b.[x].+', 'b.[x].y'), true);
            assert.strictEqual(matches('b.[x].+', 'b.x.y'), false);
            assert.strictEqual(matches('f.a|b', 'b'), false);
        });
    });

    describe('isValidTopicFilter (MQTT-4.7.1)', () => {
        it('accepts the valid examples of the specification', () => {
            for (const filter of ['#', 'sport/#', '+', '+/tennis/#', 'sport/+/player1', '/+', 'a/(/[x]']) {
                assert.strictEqual(isValidTopicFilter(filter), true, filter);
            }
        });

        it('rejects the invalid examples of the specification and an empty filter', () => {
            for (const filter of ['sport/tennis#', 'sport/tennis/#/ranking', 'sport+', 'a/b+/c', '', 'a\u0000b']) {
                assert.strictEqual(isValidTopicFilter(filter), false, JSON.stringify(filter));
            }
        });
    });

    describe('topicFilter2RegEx (MQTT-4.7)', () => {
        const matches = (filter: string, topic: string): boolean => new RegExp(topicFilter2RegEx(filter)).test(topic);

        it('follows the examples of the specification', () => {
            for (const [filter, topic, expected] of [
                ['sport/tennis/player1/#', 'sport/tennis/player1', true],
                ['sport/tennis/player1/#', 'sport/tennis/player1/score/wimbledon', true],
                ['sport/#', 'sport', true],
                ['sport/#', 'sports', false],
                ['#', 'a/b', true],
                ['sport/tennis/+', 'sport/tennis/player1', true],
                ['sport/tennis/+', 'sport/tennis/player1/ranking', false],
                ['sport/+', 'sport', false],
                ['sport/+', 'sport/', true],
                ['+/+', '/finance', true],
                ['/+', '/finance', true],
                ['+', '/finance', false],
                ['#', '$SYS/a', false],
                ['+/monitor/Clients', '$SYS/monitor/Clients', false],
                ['$SYS/#', '$SYS/monitor/Clients', true],
            ] as [string, string, boolean][]) {
                assert.strictEqual(matches(filter, topic), expected, `${filter} - ${topic}`);
            }
        });

        it('takes all other characters literally', () => {
            assert.strictEqual(matches('a.b/(x)*/+', 'a.b/(x)*/1.2.3'), true);
            assert.strictEqual(matches('a.b/#', 'aXb/c'), false);
        });
    });

    describe('clientId2objectId (#493)', () => {
        // js-controller's adapter.FORBIDDEN_CHARS
        const forbidden = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;

        it('keeps a normal client ID', () => {
            assert.strictEqual(clientId2objectId('evcc_1', forbidden), 'evcc_1');
            assert.strictEqual(clientId2objectId('AHOY-DTU-2099C8', forbidden), 'AHOY-DTU-2099C8');
        });

        it('replaces dots and whitespace so no extra object levels are created', () => {
            assert.strictEqual(clientId2objectId('esp.kitchen sensor', forbidden), 'esp_kitchen_sensor');
        });

        it('replaces binary data and characters not allowed in an object ID', () => {
            assert.strictEqual(clientId2objectId('\u0003\u00037\u0003\uFFFD?>', forbidden), '_7_');
            assert.strictEqual(clientId2objectId('dev*1[2]"3"', forbidden), 'dev_1_2_3_');
        });
    });

    describe('parseTopicList (ignored topics, binary topics)', () => {
        /**
         * Returns whether a state ID matches the parsed list
         *
         * @param list The setting as entered
         * @param id The state ID
         * @param dotToUnderscore Whether dots in topic names are replaced
         */
        function matches(list: string, id: string, dotToUnderscore?: boolean): boolean {
            const { regexes } = parseTopicList(list, adapter, '', dotToUnderscore);
            return regexes.some((regex: RegExp) => regex.test(id));
        }

        it('trims the entries, so a space after the comma does not break the pattern (#429)', () => {
            const { patterns } = parseTopicList('instar.all.alarm.*, homeassistant.* ,  ,', adapter, '');
            assert.deepStrictEqual(patterns, ['instar.all.alarm.*', 'homeassistant.*']);
            assert.strictEqual(matches('a.*, homeassistant.*', 'homeassistant.sensor.temp'), true);
        });

        it('a "*" in the middle matches any levels (#429)', () => {
            assert.strictEqual(matches('evcc.loadpoints.*.planSoc', 'evcc.loadpoints.1.planSoc'), true);
            assert.strictEqual(matches('evcc.loadpoints.*.planSoc', 'mqtt.0.evcc.loadpoints.2.planSoc'), true);
            assert.strictEqual(matches('evcc.loadpoints.*.planSoc', 'evcc.loadpoints.1.mode'), false);
            assert.strictEqual(matches('evcc.site.ext*', 'evcc.site.extMeter'), true);
            assert.strictEqual(matches('evcc.site.ext*', 'evcc.site.grid'), false);
            assert.strictEqual(matches('zigbee.*.image', 'zigbee.lamp.image'), true);
        });

        it('a trailing ".*" also matches the parent, like "#" (MQTT-4.7.1-2)', () => {
            assert.strictEqual(matches('mqtt.0.instar.all.alarm.*', 'mqtt.0.instar.all.alarm'), true);
            assert.strictEqual(matches('mqtt.0.instar.all.alarm.*', 'mqtt.0.instar.all.alarm.x.y'), true);
            assert.strictEqual(matches('mqtt.0.instar.all.alarm.*', 'mqtt.0.instar.all.alarmX'), false);
        });

        it('accepts MQTT topic filters with "#" and "+" (MQTT-4.7.1)', () => {
            assert.strictEqual(matches('instar/+/alarm/#', 'instar.cam_10.alarm'), true);
            assert.strictEqual(matches('instar/+/alarm/#', 'instar.cam_10.alarm.motion'), true);
            assert.strictEqual(matches('instar/+/alarm/#', 'instar.cam.10.alarm'), false);
            assert.strictEqual(matches('#', 'anything.at.all'), true);
        });

        it('matches whole IDs only, not parts of them', () => {
            assert.strictEqual(matches('evcc.site', 'evcc.site'), true);
            assert.strictEqual(matches('evcc.site', 'evcc.siteTitle'), false);
            assert.strictEqual(matches('evcc.site', 'xevcc.site'), false);
        });

        it('an entry without wildcard also matches everything below it', () => {
            assert.strictEqual(matches('evcc', 'evcc.site.title'), true);
            assert.strictEqual(matches('evcc', 'mqtt.0.evcc.loadpoints.1.planSoc'), true);
            assert.strictEqual(matches('homeassistant/sensor', 'homeassistant.sensor.temp'), true);
            assert.strictEqual(matches('evcc', 'evccTitle'), false);
        });

        it('removes dots at the start and the end of an ID pattern', () => {
            assert.strictEqual(matches('.instar.all.alarm.', 'instar.all.alarm.motion'), true);
            assert.strictEqual(matches('.alarm.*', 'instar.all.alarm.motion'), false);
            assert.strictEqual(matches('*.alarm.*', 'instar.all.alarm.motion'), true);
        });

        it('matches the ID with namespace also when dots are replaced by underscores', () => {
            assert.strictEqual(matches('homeassistant/#', 'mqtt.0.homeassistant.sensor_x', true), true);
            assert.strictEqual(matches('wolf/HK1.Vorlauf', 'mqtt.0.wolf.HK1_Vorlauf', true), true);
        });

        it('takes regex characters in a pattern literally', () => {
            assert.strictEqual(matches('dev.a(1)', 'dev.a(1)'), true);
            assert.strictEqual(matches('dev.a(1)', 'dev.a1'), false);
        });

        it('keeps an ID pattern unchanged when dots are replaced by underscores', () => {
            assert.strictEqual(matches('wolf.HK1_Vorlauftemperatur', 'wolf.HK1_Vorlauftemperatur', true), true);
            assert.strictEqual(matches('wolf/HK1.Vorlauftemperatur', 'wolf.HK1_Vorlauftemperatur', true), true);
            assert.strictEqual(matches('wolf/#', 'wolf.HK1_Vorlauftemperatur', true), true);
        });

        it('an empty setting yields no expressions', () => {
            assert.deepStrictEqual(parseTopicList('', adapter, '').regexes, []);
            assert.deepStrictEqual(parseTopicList(undefined, adapter, '').regexes, []);
        });
    });

    describe('findIdForTopic (IDs with characters that are not allowed in a topic)', () => {
        // The Shelly adapter creates IDs like "shelly.0.SHCB-1#3494546B9BEC#1"
        const shellyId = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
        const states = {
            [shellyId]: { val: true } as ioBroker.State,
            'shelly.0.SHCB-1_3494546B9BEC_2.lights.Switch': { val: true } as ioBroker.State,
            'hm-rpc.0.ABC.STATE': { val: true } as ioBroker.State,
        };

        it('resolves a topic back to the ID it was created from', () => {
            const topic = convertID2topic(shellyId, null, 'ferienhaus/', 'mqtt.0', '');
            assert.strictEqual(topic, 'ferienhaus/shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch');
            assert.strictEqual(findIdForTopic(topic, states, 'ferienhaus/', 'mqtt.0', ''), shellyId);
        });

        it('works without a prefix', () => {
            assert.strictEqual(
                findIdForTopic('shelly/0/SHCB-1_3494546B9BEC_1/lights/Switch', states, '', 'mqtt.0', ''),
                shellyId,
            );
        });

        it('resolves an ID containing a space', () => {
            const id = 'javascript.0.My Script.value';
            const topic = convertID2topic(id, null, '', 'mqtt.0', '');
            assert.strictEqual(topic, 'javascript/0/My Script/value');
            assert.strictEqual(findIdForTopic(topic, { [id]: { val: 1 } as ioBroker.State }, '', 'mqtt.0', ''), id);
        });

        it('respects removePrefix', () => {
            const id = 'shelly.0.SHCB-1#3494546B9BEC#1.lights.Switch';
            const topic = convertID2topic(id, null, '', 'mqtt.0', 'shelly.0.');
            assert.strictEqual(topic, 'SHCB-1_3494546B9BEC_1/lights/Switch');
            assert.strictEqual(findIdForTopic(topic, states, '', 'mqtt.0', 'shelly.0.'), id);
        });

        it('does not resolve an ID that survives the conversion', () => {
            // "hm-rpc.0.ABC.STATE" can be restored by convertTopic2id, so it must not be reported
            assert.strictEqual(findIdForTopic('hm-rpc/0/ABC/STATE', states, '', 'mqtt.0', ''), undefined);
        });

        it('returns undefined for an unknown topic', () => {
            assert.strictEqual(findIdForTopic('shelly/0/unknown/lights/Switch', states, '', 'mqtt.0', ''), undefined);
            assert.strictEqual(findIdForTopic('', states, '', 'mqtt.0', ''), undefined);
        });

        it('returns undefined if no state is published', () => {
            assert.strictEqual(findIdForTopic('shelly/0/SHCB-1_3494546B9BEC_1', {}, '', 'mqtt.0', ''), undefined);
        });
    });

    describe('parseSharedTopic (MQTT 5 shared subscriptions)', () => {
        it('splits a shared subscription into share name and filter', () => {
            assert.deepStrictEqual(parseSharedTopic('$share/group/a/b'), { shareName: 'group', filter: 'a/b' });
        });

        it('keeps wildcards in the filter', () => {
            assert.deepStrictEqual(parseSharedTopic('$share/g/sensors/#'), { shareName: 'g', filter: 'sensors/#' });
        });

        it('leaves a normal topic untouched', () => {
            assert.deepStrictEqual(parseSharedTopic('a/b'), { filter: 'a/b' });
            assert.deepStrictEqual(parseSharedTopic('shares/a/b'), { filter: 'shares/a/b' });
        });

        it('is not a shared subscription without a filter', () => {
            assert.deepStrictEqual(parseSharedTopic('$share/group'), { filter: '$share/group' });
            assert.deepStrictEqual(parseSharedTopic('$share/group/'), { filter: '$share/group/' });
        });

        it('rejects an empty share name or one with a wildcard', () => {
            assert.deepStrictEqual(parseSharedTopic('$share//a/b'), { filter: '$share//a/b' });
            assert.deepStrictEqual(parseSharedTopic('$share/gr+up/a'), { filter: '$share/gr+up/a' });
            assert.deepStrictEqual(parseSharedTopic('$share/gr#up/a'), { filter: '$share/gr#up/a' });
        });
    });

    describe('findEchoIndex (loop protection #414)', () => {
        it('suppresses a matching value within the window', () => {
            assert.strictEqual(findEchoIndex([{ val: '"on"', ts: 1000 }], '"on"', 1500, 2000), 0);
        });

        it('does not suppress a different value within the window', () => {
            assert.strictEqual(findEchoIndex([{ val: '"on"', ts: 1000 }], '"off"', 1500, 2000), -1);
        });

        it('does not suppress once the window has passed', () => {
            assert.strictEqual(findEchoIndex([{ val: '"on"', ts: 1000 }], '"on"', 3001, 2000), -1);
        });

        it('suppresses exactly at the window boundary', () => {
            assert.strictEqual(findEchoIndex([{ val: '42', ts: 1000 }], '42', 3000, 2000), 0);
        });

        it('is disabled when the interval is 0', () => {
            assert.strictEqual(findEchoIndex([{ val: '"on"', ts: 1000 }], '"on"', 1000, 0), -1);
        });

        it('returns -1 when nothing was received yet', () => {
            assert.strictEqual(findEchoIndex(undefined, '"on"', 1000, 2000), -1);
            assert.strictEqual(findEchoIndex([], '"on"', 1000, 2000), -1);
        });

        it('suppresses both values when two different values are in flight (#732)', () => {
            const list = [
                { val: '"A"', ts: 1000 },
                { val: '"B"', ts: 1010 },
            ];
            const a = findEchoIndex(list, '"A"', 1020, 2000);
            assert.strictEqual(a, 0);
            list.splice(a, 1);
            const b = findEchoIndex(list, '"B"', 1030, 2000);
            assert.strictEqual(b, 0);
            list.splice(b, 1);
            assert.strictEqual(list.length, 0);
        });

        it('a consumed entry does not suppress a second identical change (#732)', () => {
            const list = [{ val: '"A"', ts: 1000 }];
            const index = findEchoIndex(list, '"A"', 1010, 2000);
            assert.strictEqual(index, 0);
            list.splice(index, 1);
            assert.strictEqual(findEchoIndex(list, '"A"', 1020, 2000), -1);
        });

        it('ignores expired entries and finds a later one with the same value', () => {
            const list = [
                { val: '"A"', ts: 1000 },
                { val: '"A"', ts: 2500 },
            ];
            assert.strictEqual(findEchoIndex(list, '"A"', 3500, 2000), 1);
            assert.strictEqual(findEchoIndex([{ val: '"A"', ts: 1000 }], '"A"', 3500, 2000), -1);
        });

        it('is disabled for several entries when the interval is 0 or undefined', () => {
            const list = [
                { val: '"A"', ts: 1000 },
                { val: '"B"', ts: 1000 },
            ];
            assert.strictEqual(findEchoIndex(list, '"A"', 1000, 0), -1);
            assert.strictEqual(findEchoIndex(list, '"B"', 1000, undefined as unknown as number), -1);
        });
    });
});

describe('plainAddress', () => {
    it('shows an IPv4 client of a dual-stack server as plain IPv4 address', () => {
        assert.strictEqual(plainAddress('::ffff:192.168.1.10'), '192.168.1.10');
    });
    it('keeps IPv4 and real IPv6 addresses', () => {
        assert.strictEqual(plainAddress('192.168.1.10'), '192.168.1.10');
        assert.strictEqual(plainAddress('::1'), '::1');
        assert.strictEqual(plainAddress('::ffff:abcd'), '::ffff:abcd');
        assert.strictEqual(plainAddress(undefined), undefined);
    });
});

describe('publishDefaultFix (#702)', () => {
    it('changes the default mask of a new instance to the own instance and sets the marker', () => {
        assert.deepStrictEqual(publishDefaultFix('mqtt.0.*', 2, 'mqtt.2', false), {
            publish: 'mqtt.2.*',
            publishDefaultChecked: true,
        });
        assert.deepStrictEqual(publishDefaultFix('mqtt.0.*', 2, 'mqtt.2', undefined), {
            publish: 'mqtt.2.*',
            publishDefaultChecked: true,
        });
    });
    it('only sets the marker if the mask is not the default', () => {
        assert.deepStrictEqual(publishDefaultFix('mqtt.2.*,javascript.*', 2, 'mqtt.2', undefined), {
            publishDefaultChecked: true,
        });
        assert.deepStrictEqual(publishDefaultFix('', 2, 'mqtt.2', false), { publishDefaultChecked: true });
    });
    it('keeps "mqtt.0.*" on instance 2 once the marker is set', () => {
        assert.strictEqual(publishDefaultFix('mqtt.0.*', 2, 'mqtt.2', true), null);
    });
    it('does nothing on instance 0 (no restart)', () => {
        assert.strictEqual(publishDefaultFix('mqtt.0.*', 0, 'mqtt.0', false), null);
    });
});

describe('replayMode and publishOnSubscribeFix (#314)', () => {
    it('reads the select and the old checkbox value', () => {
        assert.strictEqual(replayMode('all'), 'all');
        assert.strictEqual(replayMode('retained'), 'retained');
        assert.strictEqual(replayMode('none'), 'none');
        assert.strictEqual(replayMode(true), 'all');
        assert.strictEqual(replayMode('true'), 'all');
        assert.strictEqual(replayMode(false), 'none');
        assert.strictEqual(replayMode(undefined), 'none');
    });
    it('writes the old checkbox value once as the select value', () => {
        assert.deepStrictEqual(publishOnSubscribeFix(true), { publishOnSubscribe: 'all' });
        assert.deepStrictEqual(publishOnSubscribeFix(false), { publishOnSubscribe: 'none' });
        assert.deepStrictEqual(publishOnSubscribeFix('false'), { publishOnSubscribe: 'none' });
        assert.strictEqual(publishOnSubscribeFix('retained'), null);
        assert.strictEqual(publishOnSubscribeFix('all'), null);
    });
});

describe('Namespace of the instance is compared up to the dot', () => {
    it('a topic of instance 10 is not cut as one of instance 1', () => {
        assert.strictEqual(convertTopic2id('mqtt/10/a', false, '', 'mqtt.1'), 'mqtt.10.a');
        assert.strictEqual(convertTopic2id('mqtt/1abc/x', false, '', 'mqtt.1'), 'mqtt.1abc.x');
        assert.strictEqual(convertTopic2id('mqtt/1/a', false, '', 'mqtt.1'), 'a');
    });
    it('an ID of instance 10 keeps its namespace in the topic of instance 1', () => {
        assert.strictEqual(convertID2topic('mqtt.10.a', null, '', 'mqtt.1', ''), 'mqtt/10/a');
        assert.strictEqual(convertID2topic('mqtt.1.a', null, '', 'mqtt.1', ''), 'a');
        assert.strictEqual(convertID2topic('mqtt.10.a', 'mqtt.10.*', '', 'mqtt.1', ''), 'mqtt/10/a');
    });
});

describe('clientCertificateOptions (#202)', () => {
    it('gives nothing without certificate or key', () => {
        assert.strictEqual(clientCertificateOptions(undefined), undefined);
        assert.strictEqual(clientCertificateOptions(null), undefined);
        assert.strictEqual(clientCertificateOptions({ cert: 'C', key: '' }), undefined);
        assert.strictEqual(clientCertificateOptions({ cert: '', key: 'K' }), undefined);
    });
    it('gives certificate and key', () => {
        assert.deepStrictEqual(clientCertificateOptions({ cert: 'C\n', key: 'K' }), { cert: 'C', key: 'K' });
    });
    it('sends the chained certificates along with the certificate, as list or as text', () => {
        assert.deepStrictEqual(clientCertificateOptions({ cert: 'C', key: 'K', ca: ['I1\n', ' ', 'I2'] }), {
            cert: 'C\nI1\nI2',
            key: 'K',
        });
        assert.deepStrictEqual(clientCertificateOptions({ cert: 'C', key: 'K', ca: 'I1' }), {
            cert: 'C\nI1',
            key: 'K',
        });
    });
});

describe('parsePublishMask (#157)', () => {
    const excluded = (mask: string, id: string): boolean =>
        parsePublishMask(mask).exclusions.some((r: RegExp) => r.test(id));

    it('keeps the patterns to subscribe, trimmed and without empty entries', () => {
        assert.deepStrictEqual(parsePublishMask(' javascript.0.* , ,mqtt.0.*').patterns, [
            { pattern: 'javascript.0.*', original: 'javascript.0.*' },
            { pattern: 'mqtt.0.*', original: 'mqtt.0.*' },
        ]);
        assert.deepStrictEqual(parsePublishMask(undefined), { patterns: [], exclusions: [] });
    });
    it('takes MQTT notation as ioBroker notation', () => {
        assert.deepStrictEqual(parsePublishMask('mqtt/0/#').patterns, [{ pattern: 'mqtt.0.*', original: 'mqtt/0/#' }]);
        assert.ok(excluded('!mqtt/0/secret/#', 'mqtt.0.secret.a'));
        assert.ok(!excluded('!mqtt/0/secret/#', 'mqtt.0.secretive'));
    });
    it('an entry with "!" is an exclusion and not subscribed', () => {
        const { patterns, exclusions } = parsePublishMask('javascript.0.*, !javascript.0.private.*, ! hm-rpc.0.x');
        assert.deepStrictEqual(
            patterns.map((p: { pattern: string }) => p.pattern),
            ['javascript.0.*'],
        );
        assert.strictEqual(exclusions.length, 2);
    });
    it('an exclusion with wildcard matches like the publish mask', () => {
        const mask = 'javascript.0.*, !javascript.0.private.*, !*.temp';
        assert.ok(excluded(mask, 'javascript.0.private.a'));
        assert.ok(excluded(mask, 'javascript.0.private.a.b'));
        assert.ok(excluded(mask, 'javascript.0.private'));
        assert.ok(excluded(mask, 'hm-rpc.0.room.temp'));
        assert.ok(!excluded(mask, 'javascript.0.privateer'));
        assert.ok(!excluded(mask, 'javascript.0.public.a'));
        assert.ok(!excluded(mask, 'hm-rpc.0.room.temperature'));
    });
    it('an exclusion without wildcard matches the ID and everything below it, but not a part of a name', () => {
        const mask = '*, !javascript.0.private';
        assert.ok(excluded(mask, 'javascript.0.private'));
        assert.ok(excluded(mask, 'javascript.0.private.a'));
        assert.ok(!excluded(mask, 'javascript.0.privateer'));
    });
    it('takes characters that are special in regular expressions literally', () => {
        assert.ok(excluded('!a.(b).c', 'a.(b).c'));
        assert.ok(!excluded('!a.(b).c', 'a.b.c'));
    });
});

describe('createConfiguredTopics (#402)', () => {
    it('creates the states of the topics with their type and the folders above', async () => {
        const sim = new AdapterSim();
        const created = await createConfiguredTopics(
            sim,
            [
                { topic: 'shellies/plug1/relay/0/command', type: 'string' },
                { topic: '/cmnd/power/', type: 'boolean' },
                { topic: 'dimmer/level', type: 'unknown' },
            ],
            '',
            false,
            {},
        );
        assert.deepStrictEqual(created, [
            'mqtt.0.shellies.plug1.relay.0.command',
            'mqtt.0.cmnd.power',
            'mqtt.0.dimmer.level',
        ]);
        const obj = (await sim.getForeignObjectAsync('mqtt.0.shellies.plug1.relay.0.command')) as ioBroker.StateObject;
        assert.strictEqual(obj.type, 'state');
        assert.strictEqual(obj.common.type, 'string');
        assert.strictEqual(obj.common.write, true);
        assert.strictEqual(obj.native.topic, 'shellies/plug1/relay/0/command');
        assert.strictEqual(
            ((await sim.getForeignObjectAsync('mqtt.0.cmnd.power')) as ioBroker.StateObject).common.type,
            'boolean',
        );
        assert.strictEqual(
            ((await sim.getForeignObjectAsync('mqtt.0.dimmer.level')) as ioBroker.StateObject).common.type,
            'mixed',
            'an unknown type becomes "mixed"',
        );
        assert.strictEqual((await sim.getForeignObjectAsync('mqtt.0.shellies.plug1'))?.type, 'folder');
        assert.strictEqual(await sim.getForeignStateAsync('mqtt.0.cmnd.power'), undefined, 'no value is written');
    });

    it('does not touch an existing state, skips wildcards and empty rows', async () => {
        const sim = new AdapterSim();
        await sim.setForeignObjectAsync('mqtt.0.existing', {
            type: 'state',
            common: { name: 'mine', type: 'number', role: 'value', read: true, write: false },
            native: {},
        });
        const created = await createConfiguredTopics(
            sim,
            [{ topic: 'existing', type: 'string' }, { topic: 'a/+/b' }, { topic: 'a/#' }, { topic: '  ' }, {}],
            '',
            false,
            {},
        );
        assert.deepStrictEqual(created, []);
        const obj = (await sim.getForeignObjectAsync('mqtt.0.existing')) as ioBroker.StateObject;
        assert.strictEqual(obj.common.name, 'mine');
        assert.strictEqual(obj.common.type, 'number');
    });

    it('does nothing without entries', async () => {
        const sim = new AdapterSim();
        assert.deepStrictEqual(await createConfiguredTopics(sim, undefined, '', false, {}), []);
    });
});

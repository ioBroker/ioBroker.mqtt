import type { MqttClientID, MqttPattern, MqttTopic, PayloadParsing } from './types';

const IOBROKER_STATE_PROPERTIES = ['val', 'ack', 'ts', 'q', 'lc', 'from', 'expire', 'user', 'c'];

/**
 * Whether an ID or mask lies in a namespace. Compared up to the next dot, so `mqtt.10.a` is not
 * taken as part of `mqtt.1`.
 *
 * @param text ID or mask, e.g. `mqtt.1.a` or `mqtt.1.*`
 * @param namespace e.g. `mqtt.1`
 * @returns true for the namespace itself and everything below it
 */
function inNamespace(text: string | null | undefined, namespace: string): boolean {
    return !!text && (text === namespace || text.startsWith(`${namespace}.`));
}

export function convertID2topic(
    id: string,
    pattern: MqttPattern | null,
    prefix: string,
    namespace: `${string}.${number}`,
    removePrefix: string,
): string {
    let topic;
    id = (id || '').toString();
    if (id.startsWith(removePrefix)) {
        id = id.substring(removePrefix.length);
    }
    if (inNamespace(pattern, prefix + namespace)) {
        topic = prefix + id;
    } else if (inNamespace(pattern, namespace)) {
        topic = id;
    } else if (prefix && pattern?.startsWith(prefix)) {
        topic = prefix + id; // .substring(namespace.length + 1);
    } else if (id.startsWith(`${namespace}.`)) {
        topic = (prefix || '') + id.substring(namespace.length + 1);
    } else {
        topic = (prefix || '') + id;
    }
    topic = topic.replace(/\./g, '/');
    topic = topic.replace(/[+#]/g, '_');
    return topic;
}

// Characters that do not survive ID → topic → ID: "+"/"#" are replaced with "_" by
// convertID2topic (MQTT wildcards), whitespace by convertTopic2id.
const LOSSY_ID_CHARS = /[+#\s]/;

/**
 * Finds the published state ID a topic was built from, e.g. the Shelly ID
 * "shelly.0.SHCB-1#3494546B9BEC#1" for the topic "shelly/0/SHCB-1_3494546B9BEC_1".
 *
 * `convertTopic2id` cannot restore such an ID, and the `topic2id` cache only holds the mapping
 * once the state has been published — on a miss the value would end up in a newly created state
 * in our own namespace. Only IDs that cannot round-trip are checked, so every other topic keeps
 * being resolved by the normal object lookup.
 *
 * @param topic The received topic (already stripped of a possible "/set" suffix)
 * @param states The states this adapter publishes
 * @param prefix The configured topic prefix
 * @param namespace The adapter namespace
 * @param removePrefix The configured ID prefix to remove
 * @returns The state ID, or undefined if no published state matches
 */
export function findIdForTopic(
    topic: MqttTopic,
    states: Record<string, ioBroker.State>,
    prefix: string,
    namespace: `${string}.${number}`,
    removePrefix: string,
): string | undefined {
    if (!topic) {
        return undefined;
    }
    for (const id of Object.keys(states)) {
        if (!LOSSY_ID_CHARS.test(id)) {
            continue;
        }
        if (convertID2topic(id, null, prefix, namespace, removePrefix) === topic) {
            return id;
        }
    }
    return undefined;
}

/**
 * Splits a MQTT 5 shared subscription filter into its share name and the real topic filter.
 *
 * A shared subscription looks like `$share/{ShareName}/{filter}`; every message matching `filter`
 * goes to exactly one member of the group `ShareName` (MQTT-5.0 4.8.2). The share name must not be
 * empty and must not contain a wildcard or a level separator, otherwise the filter is not a valid
 * shared subscription.
 *
 * @param topic The topic filter of a SUBSCRIBE or UNSUBSCRIBE packet
 * @returns The share name (undefined for a normal subscription) and the filter to match against
 */
export function parseSharedTopic(topic: MqttTopic): { shareName?: string; filter: MqttTopic } {
    if (!topic?.startsWith('$share/')) {
        return { filter: topic };
    }

    const rest = topic.substring('$share/'.length);
    const separator = rest.indexOf('/');

    // "$share/group" without a filter, or an empty share name, is not a shared subscription
    if (separator <= 0 || separator === rest.length - 1) {
        return { filter: topic };
    }

    const shareName = rest.substring(0, separator);
    if (shareName.includes('+') || shareName.includes('#')) {
        return { filter: topic };
    }

    return { shareName, filter: rest.substring(separator + 1) };
}

/*4.7.1.3 Single level wildcard

 The plus sign (‘+’ U+002B) is a wildcard character that matches only one topic level.

 The single-level wildcard can be used at any level in the Topic Filter, including first and last levels. Where it is used it MUST occupy an entire level of the filter [MQTT-4.7.1-3]. It can be used at more than one level in the Topic Filter and can be used in conjunction with the multilevel wildcard.

 Non-normative comment.
 For example, “sport/tennis/+” matches “sport/tennis/player1” and “sport/tennis/player2”, but not “sport/tennis/player1/ranking”. Also, because the single-level wildcard matches only a single level, “sport/+” does not match “sport” but it does match “sport/”.

 Non-normative comment
 ·         “+” is valid
 ·         “+/tennis/#” is valid
 ·         “sport+” is not valid
 ·         “sport/+/player1” is valid
 ·         “/finance” matches “+/+” and “/+”, but not “+”
 */

/**
 * Builds the regular expression text that matches the state IDs of a MQTT topic filter.
 *
 * @param pattern The topic filter, e.g. "sensors/+/temperature" or "evcc/#"
 * @param adapter The adapter (for its namespace)
 * @param prefix The configured topic prefix, removed from the filter
 * @param dotToUnderscore Whether "." in a topic level becomes "_" in the ID
 * @returns The anchored regular expression text
 */
export function pattern2RegEx(
    pattern: MqttPattern,
    adapter: ioBroker.Adapter,
    prefix: string,
    dotToUnderscore?: boolean,
): string {
    return idPattern2RegEx(convertTopic2id(pattern, true, prefix, adapter.namespace, dotToUnderscore));
}

/**
 * Builds the regular expression text for a topic filter that is already written as ioBroker ID
 * ("." between the levels). The result is anchored and every character apart from the wildcards
 * is taken literally, so "(", "[" or "?" in a filter neither break the expression nor widen it.
 *
 * - "+" as a whole level matches exactly one level (MQTT-4.7.1-3)
 * - "#" (or "*") as the last level matches the parent and everything below it (MQTT-4.7.1-2)
 * - "*" inside a level matches any characters (ioBroker notation, kept for existing settings)
 *
 * @param pattern The filter in ID notation, e.g. "sensors.+.temperature" or "evcc.#"
 * @returns The regular expression text, e.g. "^sensors\\.[^.]*\\.temperature$"
 */
export function idPattern2RegEx(pattern: string): string {
    if (pattern === '#' || pattern === '*') {
        return '^.*$';
    }
    const levels = pattern.split('.');
    const last = levels[levels.length - 1];
    const multiLevel = levels.length > 1 && (last === '#' || last === '*');
    if (multiLevel) {
        levels.pop();
    }
    const body = levels
        .map(level =>
            level === '+'
                ? '[^.]*'
                : level
                      .split('*')
                      .map(part => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&'))
                      .join('.*'),
        )
        .join('\\.');

    return `^${body}${multiLevel ? '(\\..*)?' : ''}$`;
}

/**
 * Builds the regular expression that compares a topic filter with a topic, level by level
 * (MQTT-4.7.1-2, MQTT-4.7.1-3). A filter that starts with a wildcard does not match topics that start
 * with "$" (MQTT-4.7.2-1).
 *
 * @param filter A valid topic filter, without "$share/<name>/"
 * @returns The text of the regular expression
 */
export function topicFilter2RegEx(filter: MqttTopic): string {
    const levels = filter.split('/');
    // "a/#" includes the parent level "a"
    const multiLevel = levels[levels.length - 1] === '#';
    if (multiLevel) {
        levels.pop();
    }
    const body = levels.map(level => (level === '+' ? '[^/]*' : level.replace(/[\\^$.*|?()[\]{}]/g, '\\$&'))).join('/');
    const rest = multiLevel ? (levels.length ? '(/.*)?' : '.*') : '';

    return `^${/^[+#]/.test(filter) ? '(?!\\$)' : ''}${body}${rest}$`;
}

/**
 * Checks a topic filter of a SUBSCRIBE: not empty, no U+0000, "#" only as the last level and
 * "+" only as a whole level (MQTT-4.7.1-2, MQTT-4.7.1-3, MQTT-4.7.3-1, MQTT-4.7.3-2).
 *
 * @param filter The topic filter as the client sent it, without "$share/<name>/"
 * @returns Whether the filter may be subscribed to
 */
export function isValidTopicFilter(filter: MqttTopic): boolean {
    if (!filter || filter.includes('\u0000')) {
        return false;
    }
    const levels = filter.split('/');
    return levels.every(
        (level, i) =>
            (!level.includes('#') || (level === '#' && i === levels.length - 1)) &&
            (!level.includes('+') || level === '+'),
    );
}

/**
 * Builds the object ID part for a connected client (`info.clients.<id>`).
 * A MQTT client ID may contain any UTF-8 character, also binary data (#493), but an ioBroker object
 * ID must not: characters that js-controller rejects become "_", like dots and whitespace that would
 * otherwise create extra object levels.
 *
 * @param clientId The MQTT client ID
 * @param forbiddenChars `adapter.FORBIDDEN_CHARS` of js-controller
 * @returns The ID part to use below `info.clients.`
 */
export function clientId2objectId(clientId: string, forbiddenChars: RegExp): string {
    return clientId.replace(forbiddenChars, '_').replace(/[.\s]+/g, '_');
}

/**
 * Converts one entry of a topic list setting ("Ignored topics", "Binary topics") into a regular
 * expression that is matched against a state ID.
 *
 * An entry may be written as MQTT topic filter (`instar/+/alarm/#`) or as ioBroker ID pattern
 * (`mqtt.0.instar.*.alarm.*`). `*` and `#` match any number of characters at any position,
 * `+` matches exactly one level. A trailing `.*` / `/#` also matches the parent itself.
 * An entry without wildcard matches this ID and everything below it, so `evcc` matches `evcc`
 * and `evcc.site`, but not `evccTitle`.
 *
 * @param pattern The entry, already trimmed
 * @param adapter The adapter instance (for the namespace)
 * @param prefix Configured topic prefix
 * @param dotToUnderscore Whether dots in topic names are replaced by underscores
 * @param withNamespace Whether the expression is for the ID with the adapter namespace in front
 * @returns The anchored regular expression source
 */
export function topicListPattern2RegEx(
    pattern: string,
    adapter: ioBroker.Adapter,
    prefix: string,
    dotToUnderscore?: boolean,
    withNamespace?: boolean,
): string {
    // An entry with "/" is a MQTT topic filter and goes through the same conversion as a
    // received topic. An ID pattern is used as is: converting it would turn its dots into "_" when
    // "dotToUnderscore" is enabled, so it could never match. Only dots at the start and the end are
    // removed, as the conversion does it for a topic.
    let id = pattern.includes('/')
        ? convertTopic2id(pattern, true, prefix, adapter.namespace, dotToUnderscore)
        : pattern.replace(/^\.+|\.+$/g, '');
    // The namespace is added after the conversion, otherwise "dotToUnderscore" would change its dots too
    if (withNamespace) {
        id = `${adapter.namespace}.${id}`;
    }

    let regex = '';
    for (const char of id) {
        if (char === '*' || char === '#') {
            regex += '.*';
        } else if (char === '+') {
            regex += '[^.]*';
        } else {
            regex += char.replace(/[\\^$.|?()[\]{}]/g, '\\$&');
        }
    }
    if (/[*#+]/.test(id)) {
        // "a.*" also matches "a" itself, like the MQTT filter "a/#" matches "a"
        regex = regex.replace(/\\\.\.\*$/, '(\\..*)?');
    } else {
        // Without wildcard the entry also covers everything below it ("evcc" works like "evcc.*")
        regex += '(\\..*)?';
    }

    return `^${regex}$`;
}

/**
 * Parses a comma separated topic list setting ("Ignored topics", "Binary topics").
 * Entries are trimmed and empty entries are skipped, so "a.*, b.*" works like "a.*,b.*".
 * Every entry yields two expressions: one for the ID with and one without the namespace.
 *
 * @param list The setting as entered
 * @param adapter The adapter instance (for the namespace)
 * @param prefix Configured topic prefix
 * @param dotToUnderscore Whether dots in topic names are replaced by underscores
 * @returns The entries and the compiled regular expressions
 */
export function parseTopicList(
    list: string | undefined,
    adapter: ioBroker.Adapter,
    prefix: string,
    dotToUnderscore?: boolean,
): { patterns: string[]; regexes: RegExp[] } {
    const patterns = (list || '')
        .split(',')
        .map(pattern => pattern.trim())
        .filter(pattern => pattern);

    const regexes: RegExp[] = [];
    for (const pattern of patterns) {
        if (!pattern.includes('/') && (pattern.startsWith('.') || pattern.endsWith('.'))) {
            adapter.log.warn(
                `Topic pattern "${pattern}" starts or ends with "." and is used as "${pattern.replace(/^\.+|\.+$/g, '')}". ` +
                    `To match a level at any position, write e.g. "*.alarm.*"`,
            );
        }
        regexes.push(
            new RegExp(topicListPattern2RegEx(pattern, adapter, prefix, dotToUnderscore)),
            new RegExp(topicListPattern2RegEx(pattern, adapter, prefix, dotToUnderscore, true)),
        );
    }
    return { patterns, regexes };
}

/**
 * Checks whether a received payload is empty, which is how MQTT deletes a value
 *
 * @param message The payload as received (Buffer) or as string
 * @returns Whether it has no content at all
 */
export function isEmptyPayload(message: unknown): boolean {
    return message === '' || (Buffer.isBuffer(message) && message.length === 0);
}

/**
 * Checks whether a received topic should be ignored
 *
 * @param topic The topic to check
 * @param ignoredTopicsRegexes The ignored topics filter
 * @returns Whether it should be ignored
 */
export function isIgnoredTopic(topic: MqttTopic, ignoredTopicsRegexes: RegExp[]): boolean {
    if (ignoredTopicsRegexes.length === 0) {
        return false;
    }
    for (const regex of ignoredTopicsRegexes) {
        if (regex.test(topic)) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether a received topic must be stored as a file (raw binary payload).
 * Binary states were removed from the js-controller, so binary payloads (e.g. compressed
 * images or map data) are written into the adapter's file storage instead of a state.
 *
 * @param topic The topic (already converted to an ioBroker id) to check
 * @param binaryTopicsRegexes The compiled binary-topics filter
 * @returns Whether the payload should be stored as a file
 */
export function isBinaryTopic(topic: MqttTopic, binaryTopicsRegexes: RegExp[]): boolean {
    for (const regex of binaryTopicsRegexes) {
        if (regex.test(topic)) {
            return true;
        }
    }
    return false;
}

/**
 * Builds the file name (inside the adapter's own file storage) for a binary topic.
 * The slash-separated MQTT topic is used directly as a path, e.g. "valetudo/robot/map".
 * A leading slash and any "." / ".." segments are stripped to keep the path safe.
 *
 * @param topic The MQTT topic
 * @returns A safe relative file path
 */
export function topic2filename(topic: MqttTopic): string {
    return topic
        .replace(/^\/+/, '')
        .split('/')
        .filter(part => part && part !== '.' && part !== '..')
        .join('/');
}

/**
 * Loop protection for client mode (see issue #414).
 *
 * When the adapter stores a message received from the broker as an ioBroker state, that write
 * triggers a state change which — if the adapter also publishes its own namespace — would be sent
 * straight back to the broker. The broker echoes it, the adapter stores it again, and so on: an
 * endless loop. To break it we remember the values written for a state because they were received
 * from the broker (together with a timestamp) and suppress publishing an outgoing value that is
 * one of these received-from-broker values within `intervalMs`. Several values can be in flight for
 * one state, so a short list is kept per state; the caller removes the found entry, so every
 * received value suppresses exactly one echo.
 *
 * @param received The values received from the broker for this id (serialized) with their timestamps, or undefined
 * @param outgoing The value that is about to be published (serialized the same way as the `val` of the entries)
 * @param now The current timestamp in ms
 * @param intervalMs The suppression window in ms; `0` (or a falsy value) disables the protection entirely
 * @returns The index of the first entry the outgoing value is an echo of, or -1 if it must be published
 */
export function findEchoIndex(
    received: { val: string; ts: number }[] | undefined,
    outgoing: string,
    now: number,
    intervalMs: number,
): number {
    if (!intervalMs || !received) {
        return -1;
    }
    return received.findIndex(entry => entry.val === outgoing && now - entry.ts <= intervalMs);
}

export function state2string(val: ioBroker.StateValue | ioBroker.State, sendStateObject?: boolean | null): string {
    if (sendStateObject === undefined || sendStateObject === null) {
        sendStateObject = false;
    }

    if (val && typeof val === 'object') {
        if (val.val === null) {
            return 'null';
        }
        return val.val === null
            ? 'null'
            : val.val === undefined
              ? 'undefined'
              : sendStateObject === true
                ? JSON.stringify(val)
                : val.val.toString();
    }
    return val === null
        ? 'null'
        : val === undefined
          ? 'undefined'
          : sendStateObject === true
            ? JSON.stringify(val)
            : val.toString();
}

export function convertTopic2id(
    topic: MqttTopic,
    dontCutNamespace: boolean,
    prefix: string,
    namespace: `${string}.${number}`,
    dotToUnderscore?: boolean,
): string {
    if (!topic) {
        return topic;
    }

    // Remove own prefix if
    if (prefix && topic.substring(0, prefix.length) === prefix) {
        topic = topic.substring(prefix.length);
    }

    // In MQTT the only level separator is "/" — a "." is a normal character inside a topic level
    // name (e.g. Wolf heating via ism7mqtt sends "HK1.Vorlauftemperatur"). ioBroker however uses
    // "." as its object hierarchy separator, so such a "." would create extra object levels.
    // When enabled, replace every "." in the topic name with "_" so it stays a single level.
    // See issue #413.
    if (dotToUnderscore) {
        topic = topic.replace(/\./g, '_');
    }

    topic = topic.replace(/\//g, '.').replace(/\s/g, '_');
    if (topic[0] === '.') {
        topic = topic.substring(1);
    }
    if (topic[topic.length - 1] === '.') {
        topic = topic.substring(0, topic.length - 1);
    }

    if (!dontCutNamespace && topic.startsWith(`${namespace}.`)) {
        topic = topic.substring(namespace.length + 1);
    }
    // If someone sent a training / we remove it
    if (topic.endsWith('.')) {
        topic = topic.substring(0, topic.length - 1);
    }

    return topic;
}

export async function ensureObjectStructure(
    adapter: ioBroker.Adapter,
    id: string,
    verifiedObjects: Record<string, boolean>,
): Promise<void> {
    if (!id.startsWith(`${adapter.namespace}.`)) {
        return;
    }
    if (verifiedObjects[id] === true) {
        return;
    }
    id = id.substring(adapter.namespace.length + 1);
    let idToCheck = adapter.namespace;

    const idArr = id.split('.');
    idArr.pop(); // the last is created as an object in any way
    verifiedObjects[id] = true;

    for (const part of idArr) {
        idToCheck += `.${part}`;
        if (verifiedObjects[idToCheck] === true) {
            continue;
        }
        verifiedObjects[idToCheck] = true;
        let obj;
        try {
            obj = await adapter.getForeignObjectAsync(idToCheck);
        } catch {
            // ignore
        }
        if (
            obj?.type === 'folder' &&
            obj.native &&
            !obj.native.autocreated &&
            !Object.keys(obj.native).length &&
            obj.common?.name === part
        ) {
            // Object from the very first auto-create try
            // We re-create the object with our reason identifier
            obj = null;
        }

        if (!obj?.common) {
            adapter.log.debug(`Create folder object for ${idToCheck}`);
            try {
                await adapter.setForeignObjectAsync(idToCheck, {
                    type: 'folder',
                    common: {
                        name: part,
                    },
                    native: {
                        autocreated: 'by automatic ensure logic',
                    },
                });
            } catch (err) {
                adapter.log.info(`Can not create parent folder object: ${(err as Error).message}`);
            }
        }
        verifiedObjects[idToCheck] = true;
    }
}

export function convertMessage(
    topic: MqttTopic,
    message: any,
    adapter: ioBroker.Adapter,
    parseCharCodes: boolean,
    payloadParsing: PayloadParsing = 'full',
    clientID?: MqttClientID,
    jsonValueAttribute = '',
):
    | { message: string | number | boolean | Record<string, any>; isStateObject: false }
    | { message: ioBroker.State; isStateObject: true } {
    let type = typeof message;

    if (type !== 'string' && type !== 'number' && type !== 'boolean') {
        message = message ? message.toString('utf8') : 'null';
        type = 'string';
    }

    // Optionally convert "101,124,444,..." to a utf8 string. Off by default: devices like NUKI
    // locks send comma-separated numbers (e.g. "3,0,442236930,1,2") that are not character codes,
    // so interpreting them as such produced garbled values (see issue #550 / PR #551).
    if (type === 'string' && parseCharCodes && message.match(/^\d+,\s?\d+,\s?\d+/)) {
        const parts = message.split(',');
        let str = '';
        let allValidCharCodes = true;
        for (let p = 0; p < parts.length; p++) {
            const charCode = parseInt(parts[p].trim(), 10);
            // Only values that map reliably via String.fromCharCode (0-255, extended ASCII) are accepted.
            if (Number.isNaN(charCode) || charCode < 0 || charCode > 255) {
                allValidCharCodes = false;
                break;
            }
            str += String.fromCharCode(charCode);
        }
        // Only use the converted string if every part was a valid character code; otherwise keep the
        // original message so it can still be parsed as a number / JSON / raw string below.
        if (allValidCharCodes) {
            return { message: str, isStateObject: false };
        }
    }

    // "none": take the payload over exactly as received. `parseCharCodes` is an independent
    // option and is still applied above, because its result is a string too.
    if (payloadParsing === 'none') {
        return { message, isStateObject: false };
    }

    // Devices like Victron send `{"value": 123}` instead of `123` (#458): with the attribute set,
    // its value is taken and converted like a plain payload. A payload without it stays as it was.
    const attribute = jsonValueAttribute.trim();
    if (attribute && type === 'string' && message[0] === '{') {
        let parsed: unknown;
        try {
            parsed = JSON.parse(message);
        } catch {
            parsed = undefined;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && attribute in parsed) {
            const value = (parsed as Record<string, unknown>)[attribute];
            if (typeof value === 'number' || typeof value === 'boolean') {
                return { message: value, isStateObject: false };
            }
            if (typeof value === 'string') {
                return convertMessage(topic, value, adapter, false, payloadParsing, clientID);
            }
            // null, an object or an array: the whole JSON payload is kept, as without the setting
        }
    }

    if (type === 'string') {
        // Try to convert value
        const _val = message.replace(',', '.');

        // isFinite('') is true too, but an empty payload is no number (it was stored as NaN, #499)
        if (_val.trim() !== '' && isFinite(_val)) {
            return { message: parseFloat(_val), isStateObject: false };
        }
        if (message === 'true') {
            return { message: true, isStateObject: false };
        }
        if (message === 'false') {
            return { message: false, isStateObject: false };
        }
    }

    // "noStateObjects": never unpack a JSON payload into an ioBroker state object, keep it as string
    if (type === 'string' && payloadParsing === 'full' && message[0] === '{') {
        try {
            const stateObj: ioBroker.State = JSON.parse(message);
            if (stateObj.val !== undefined) {
                // When object has a "val" attribute, then we check if only valid ioBroker
                // state attributes are included before we handle it as an iobroker state object
                let valid = true;
                for (const attr of Object.keys(stateObj)) {
                    // Just check the known attributes by name, ignore type for now
                    if (!IOBROKER_STATE_PROPERTIES.includes(attr)) {
                        valid = false;
                        break;
                    }
                }
                if (valid) {
                    return { message: stateObj, isStateObject: true };
                }
            }
        } catch {
            if (clientID) {
                adapter.log.debug(`Client [${clientID}] Invalid JSON for "${topic}": ${message}`);
            } else {
                adapter.log.debug(`Invalid JSON for "${topic}": ${message}`);
            }
        }
    }

    return { message, isStateObject: false };
}

/**
 * An IPv4 address the way people know it: a server listening on all addresses reports IPv4 clients as
 * IPv6-mapped addresses ("::ffff:192.168.1.10").
 *
 * @param address the remote address of a socket
 */
export function plainAddress(address: string | undefined): string | undefined {
    return address?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

/**
 * Settings to write once on the first start of an instance (#702).
 * Every new instance gets the default "publish" mask `mqtt.0.*`. On an instance other than 0 this
 * would publish the states of another instance, so on the first start it is changed to the own
 * namespace. The marker `publishDefaultChecked` is set in any case, also when the mask was not
 * changed: a mask `mqtt.0.*` that the user enters later deliberately is then kept.
 *
 * @param publish the configured "publish" mask
 * @param instance number of the instance
 * @param namespace namespace of the instance, e.g. `mqtt.2`
 * @param checked the marker `publishDefaultChecked`
 * @returns the native settings to write (the instance restarts then), or null if there is nothing to do
 */
export function publishDefaultFix(
    publish: string | undefined,
    instance: number | undefined,
    namespace: string,
    checked: boolean | undefined,
): { publish?: string; publishDefaultChecked: true } | null {
    // Instance 0 gets no marker and no restart: for it the default already is its own namespace
    if (checked || !instance) {
        return null;
    }
    return publish === 'mqtt.0.*'
        ? { publish: `${namespace}.*`, publishDefaultChecked: true }
        : { publishDefaultChecked: true };
}

/** What the server sends a client of the values it already has, on SUBSCRIBE and on connect (#314) */
export type ReplayMode = 'all' | 'retained' | 'none';

/**
 * Reads the setting "On subscribe send". Up to 9.3.0 it was the checkbox "Publish states on
 * subscribe", so `true` means `all` and `false` means `none`.
 *
 * @param setting the configured `publishOnSubscribe`
 * @returns the mode to use
 */
export function replayMode(setting: unknown): ReplayMode {
    if (setting === 'all' || setting === 'retained' || setting === 'none') {
        return setting;
    }
    return setting === true || setting === 'true' ? 'all' : 'none';
}

/**
 * The old checkbox value of `publishOnSubscribe` is written once as the new select value, so the
 * settings page shows it and the instance keeps behaving as before (#314).
 *
 * @param setting the configured `publishOnSubscribe`
 * @returns the native setting to write (the instance restarts then), or null if there is nothing to do
 */
export function publishOnSubscribeFix(setting: unknown): { publishOnSubscribe: ReplayMode } | null {
    if (typeof setting === 'boolean' || setting === 'true' || setting === 'false') {
        return { publishOnSubscribe: replayMode(setting) };
    }
    return null;
}

/**
 * The certificate a client presents to a broker that asks for one (#202): the certificate and its
 * private key from the certificates of ioBroker. A chained certificate (the intermediate
 * certificates) is sent along with it, so the broker can build the chain; it does not change which
 * brokers this client trusts.
 *
 * @param certificates the certificates js-controller loaded for the instance
 * @returns the `cert` and `key` options of the TLS connection, or undefined without certificate
 */
export function clientCertificateOptions(
    certificates: ioBroker.Certificates | null | undefined,
): { cert: string; key: string } | undefined {
    if (!certificates?.cert || !certificates.key) {
        return undefined;
    }
    // js-controller hands the chained certificates out as a list, although the type says string
    const chain = certificates.ca as string | string[] | undefined;
    const chained = (Array.isArray(chain) ? chain : chain ? [chain] : []).map(c => c.trim()).filter(Boolean);
    return {
        cert: [certificates.cert.trim(), ...chained].join('\n'),
        key: certificates.key,
    };
}

/**
 * Splits the "publish" mask into the patterns to subscribe and the exclusions (#157).
 *
 * Entries are separated by comma. An entry with "!" in front excludes the states it matches from
 * publishing, e.g. `javascript.0.*, !javascript.0.private.*`. Like "Ignored topics", an exclusion
 * without wildcard also covers everything below it (`!javascript.0.private`). MQTT notation
 * (`mqtt/0/#`) is taken as ioBroker notation (`mqtt.0.*`).
 *
 * @param mask the configured "publish" mask
 * @returns the patterns to subscribe (with the entry as written) and the exclusions
 */
export function parsePublishMask(mask: string | undefined): {
    patterns: { pattern: string; original: string }[];
    exclusions: RegExp[];
} {
    const patterns: { pattern: string; original: string }[] = [];
    const exclusions: RegExp[] = [];
    for (const entry of (mask || '').split(',')) {
        const exclude = entry.trim().startsWith('!');
        const original = entry.trim().replace(/^!\s*/, '');
        if (!original) {
            continue;
        }
        // an ioBroker ID never contains "/", so "mqtt/0/#" has to become "mqtt.0.*" to match anything
        const pattern = original.includes('#') ? original.replace(/\//g, '.').replace(/#/g, '*') : original;
        if (exclude) {
            const regex = idPattern2RegEx(pattern);
            exclusions.push(new RegExp(/[*+]/.test(pattern) ? regex : `${regex.slice(0, -1)}(\\..*)?$`));
        } else {
            patterns.push({ pattern, original });
        }
    }
    return { patterns, exclusions };
}

/** A topic from the setting "Create topics at start" (#402) */
export interface CreateTopicEntry {
    topic?: string;
    type?: string;
}

const CREATE_TOPIC_TYPES: ioBroker.CommonType[] = ['string', 'number', 'boolean', 'mixed'];

/**
 * Creates the states of the topics from the setting "Create topics at start" (#402), so that a
 * topic can be written to before anything was received on it. An existing object is never
 * changed, and no value is written.
 *
 * @param adapter The adapter instance
 * @param entries The rows of the table
 * @param prefix Configured topic prefix
 * @param dotToUnderscore Whether dots in topic names are replaced by underscores
 * @param verifiedObjects Cache of the parent objects that already exist
 * @returns The IDs of the states that were created
 */
export async function createConfiguredTopics(
    adapter: ioBroker.Adapter,
    entries: CreateTopicEntry[] | undefined,
    prefix: string,
    dotToUnderscore: boolean | undefined,
    verifiedObjects: Record<string, boolean>,
): Promise<string[]> {
    const created: string[] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
        const topic = (entry?.topic || '').trim().replace(/^\/+|\/+$/g, '');
        if (!topic) {
            continue;
        }
        if (/[+#*]/.test(topic)) {
            adapter.log.warn(`Create topics at start: "${topic}" contains a wildcard and is skipped`);
            continue;
        }
        const id = `${adapter.namespace}.${convertTopic2id(topic, false, prefix, adapter.namespace, dotToUnderscore)}`;
        const type = CREATE_TOPIC_TYPES.includes(entry.type as ioBroker.CommonType)
            ? (entry.type as ioBroker.CommonType)
            : 'mixed';
        try {
            const existing = await adapter.getForeignObjectAsync(id);
            if (existing && !(existing.type === 'folder' && existing.native?.autocreated)) {
                continue;
            }
            await adapter.setForeignObjectAsync(id, {
                type: 'state',
                common: {
                    name: topic,
                    type,
                    role: 'state',
                    read: true,
                    write: true,
                    desc: 'created from the settings',
                },
                native: { topic },
            });
            await ensureObjectStructure(adapter, id, verifiedObjects);
            created.push(id);
        } catch (err) {
            adapter.log.warn(`Create topics at start: cannot create "${id}": ${(err as Error).message}`);
        }
    }
    if (created.length) {
        adapter.log.info(`Created ${created.length} state(s) from "Create topics at start"`);
    }
    return created;
}

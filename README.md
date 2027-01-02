<img src="admin/mqtt.svg" width="100" height="100">

# ioBroker MQTT

![Number of Installations](https://iobroker.live/badges/mqtt-installed.svg)
![Number of Installations](https://iobroker.live/badges/mqtt-stable.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.mqtt.svg)](https://www.npmjs.com/package/iobroker.mqtt)

![Test and Release](https://github.com/ioBroker/ioBroker.mqtt/workflows/Test%20and%20Release/badge.svg)
[![Translation status](https://weblate.iobroker.net/widgets/adapters/-/mqtt/svg-badge.svg)](https://weblate.iobroker.net/engage/adapters/?utm_source=widget)
[![Downloads](https://img.shields.io/npm/dm/iobroker.mqtt.svg)](https://www.npmjs.com/package/iobroker.mqtt)

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** For more details and for information on how to disable the error reporting, see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)! Sentry reporting is used starting with js-controller 3.0.

## MQ Telemetry Transport for ioBroker (MQTT).

MQTT (formerly Message Queue Telemetry Transport) is a publish-subscribe based "light weight" messaging protocol for use on top of the TCP/IP protocol.
It is designed for connections with remote locations where a "small code footprint" is required and/or network bandwidth is limited.
The Publish-Subscribe messaging pattern requires a message broker. The broker is responsible for distributing messages to interested clients based on the topic of a message.
Historically, the 'MQ' in 'MQTT' came from IBM's MQ message queuing product line.

This adapter uses the MQTT.js library from [https://github.com/adamvr/MQTT.js/](https://github.com/adamvr/MQTT.js/)

## Configuration
- **Mode** - Select "Client (connects to a broker)" (If you want to receive and send messages to another broker) or "Server (is the broker)" if you want to create your own MQTT broker.

### Server settings
- **Use WebSockets** - if parallel to TCP Server, the WebSocket MQTT Server should run.
- **Port** - Port where the server will run (Default 1883). **WebSockets** will always run on port+1 (Default 1884)
- **Secure (SSL)** - If TCP and WebSockets should run as secure server.
- **Authentication settings/Credentials** - Credentials from the central credential storage, see [Credentials](#credentials). If selected, the two fields below are not used.
- **Authentication settings/User** - If authentication is required, you can specify the username. It is suggested to always use SSL with authentication to not send passwords over unsecure connection.  
- **Authentication settings/Password** - Password for user.
- **Mask to publish own states** - Pattern to filter ioBroker states, which will be sent to clients. You can use wildcards to specify a group of messages, e.g., `*.memRss, mqtt.0.*` to get all memory states of all adapters and all states of adapter `mqtt.0`. An entry with `!` in front excludes states, e.g. `javascript.0.*, !javascript.0.private.*`; an exclusion without wildcard also covers everything below it. A new instance shows `mqtt.0.*` here; on its first start this is changed to the own instance (e.g. `mqtt.2.*`)
- **Publish/update only in case of change** - New messages will be sent to a client only if the state value changes. Every message sent by a client is accepted and forwarded to the other clients once, even if the value does not change; that does not depend on this setting.
- **Publish own states on connect** - by every client connection the all known states will be sent to a client (defined by the state mask), to tell him which states the ioBroker has.
- **Send all states again every (s)** - Every this many seconds each client gets the values of its subscriptions again, as on connect, even if they did not change. **Do not replay topics** and *Only retained values* apply, so a command is not executed again. A client that is still receiving the previous round is skipped. 0 (default) = off.
- **On subscribe send** - What a client gets right after it subscribes to a topic: *All known values* (every value ioBroker has), *Only retained values* (like other MQTT brokers, the default for new instances: only values that were published with the "retain" flag or set in ioBroker, so a command that was sent without "retain" is not repeated every time the device reconnects) or *Nothing*. *Only retained values* applies to **Publish own states on connect** too. Up to version 9.3.0 this was the checkbox "Publish states on subscribe": on becomes *All known values*, off becomes *Nothing*.
- **Prefix for all topics** - if set, every sent topic will be prepended with this prefix, e.g., if prefix `iobroker/` all states will have names like `**iobroker**/mqtt/0/connected`
- **Trace output for every message** - Debug outputs.
- **Send states (ack=true) too** - Normally only the states/commands with `ack=false` will be sent to partner. If this flag is set, every state independent of ack will be sent to partner. 
- **Use different topic names for set and get** - if active, so every state will have two topics: `adapter/instance/stateName` and `adapter/instance/stateName/set`. In this case, a topic with `/set` will be used to send non acknowledged commands (ack: false) and topic without `/set` to receive state updates (with ack: true). A client gets the commands it sent back in this mode, but not the values it reported itself (ack: true). A command reaches a client that subscribed to the `/set` topic, e.g. `zwave/+/+/set`. A MQTT 3.1.1 client also gets it if it subscribed only to the topic without `/set`.
- **Delay before sending topics to clients after connect** - Pause between connection and when all topics will be sent to a client (if activated).
- **Send delay** - Interval between packets by sending all topics (if activated). Used only by once after the connection establishment.
- **Force clean session** - Overwrite the client settings and clear or keep the session.
- **Publish messages without "retain" flag** - Send messages to other clients without a retain flag (read more in the next paragraph)
- **Ignored Topics** - You can provide certain topics that will be ignored by the broker. This is useful if you want to reduce some chatty clients. Entries are separated by comma (spaces around the comma are allowed) and can be written as ioBroker ID (`evcc.loadpoints.*.planSoc`, with or without `mqtt.0.`) or as MQTT topic filter (`homeassistant/#`, `instar/+/alarm`). `*` and `#` match any number of characters at any position, `+` exactly one level, and a trailing `.*` or `/#` also matches the parent itself. An entry without wildcard matches this topic and everything below it, but not a part of a name: `evcc` matches `evcc.site`, but not `evccTitle`, and to match a level at any position write `*.alarm.*`. The same rules apply to **Binary topics**.
- **Do not replay topics** - Topics whose stored value is not sent to a client on subscribe (**On subscribe send**, in every mode) or on connect (**Publish own states on connect**). Messages published later are still forwarded. Use it for commands, which must not run again every time a device reconnects, e.g. `*.restart, *.listen`. Same syntax as "Ignored Topics"; empty by default, which changes nothing.

The ioBroker MQTT-Broker in server mode only simulates the behavior of real MQTT-Broker (like Mosquitto), but it is not the same.
Real MQTT-Broker normally does not save the values of the topics and just forwards the message to other subscribed clients.

To force real MQTT-Broker to behave like ioBroker MQTT-Broker, all messages must be sent with the "retain" flag. 
In this case, the values will be stored too.

ioBroker MQTT-Broker always saves the values into the States-DB, so it can be processed by other adapters. 
Because of that, the messages are always published with a retain flag.

If your client has problems with retained messages, you can force ioBroker MQTT-Broker to send messages without a retain flag with `Publish messages without "retain" flag` option.
In this case, the messages will be stored in States-DB anyway. 

If the option `Send states (ack=true) too` is not activated, so you can clear the value of the topic (state) with `ack=true` and the update will not be sent to subscribed clients.
And when the client connects next time, it will not get the last command again.

The JS-Code should look like this: 
```
await setStateAsync('mqtt.0.valetudo.vale.BasicControlCapability.operation.set', 'cleanStart'); // ack=false
await setStateAsync('mqtt.0.valetudo.vale.BasicControlCapability.operation.set', '', true); // ack=true to clear the command
```

### MQTT 5 in server mode

The broker answers every client with the protocol level that client announced, so MQTT 5.0 and
MQTT 3.1.1 clients can use the same instance at the same time. Nothing has to be configured for it.

Supported MQTT 5 features:
- Reason codes on CONNACK, PUBACK, PUBREC, PUBREL, PUBCOMP, SUBACK, UNSUBACK and DISCONNECT. A client that breaks the protocol learns why it is disconnected
- **Payload Format Indicator, Content Type, Response Topic, Correlation Data and User Properties** - are passed on with the message, so clients can also use the request/response pattern of MQTT 5. A value that is changed in ioBroker has none of them
- **Topic aliases** - up to 32 per connection, announced in the CONNACK
- **Subscription option "No Local"** - a client does not get back what it published itself, even when "Use different topic names for set and get" is active. Without this option it gets its own messages like every other subscriber
- **Subscription option "Retain Handling"** - `1` sends the value the broker already has only for a new subscription, not again when the client subscribes to the same filter once more, `2` tells the broker not to send the value it already has on subscribe, which otherwise happens when "Publish own states on connect" is enabled
- **Subscription option "Retain As Published"** - the RETAIN flag of a message forwarded to a MQTT 5 subscriber follows the standard: a value the broker delivers because the subscription was just established is retained, everything forwarded afterwards has RETAIN `0` unless the subscription asked to keep the flag it was published with
- **Clean Start** and **Session Expiry Interval** - replace the "clean session" flag. "Clean Start" begins a new session instead of resuming the old one. The interval says how long the session is kept after the connection ended: `0` (or no value) ends it with the connection, a larger value keeps it for that time, at most 24 hours. The CONNACK names the interval if the broker uses another one than the client asked for, and the client can change it with its DISCONNECT. The "Force clean session" setting still overrules both
- **Stored messages** - a client with a session gets every QoS 1/2 message that clients published while it was offline, at most the last 1000 and at most 10 MB. Of a value that ioBroker changed it gets the current one
- **Payload** - a message of another client arrives exactly as it was published. MQTT 3.1.1 clients get the value that ioBroker made of it, e.g. `1` for `1.0`. What is sent on subscribe is always the current value of the state
- **DISCONNECT with reason code** - with `0x04` the client asks for its last will although it disconnects itself
- **Subscription identifiers** - a client learns on every message which of its subscriptions matched
- **Message Expiry Interval** - a value whose lifetime has passed is no longer handed out on subscribe and is dropped from the queue of an offline client instead of being delivered late. Messages that are still alive carry their remaining lifetime. The ioBroker state itself is never deleted, only the delivery stops
- **Will Delay Interval** - the last will is only published once the delay has passed and the client did not come back, so a short network hiccup does not announce a device as offline. The delay never outlives the session expiry interval
- **Maximum Packet Size** - a message larger than what the client announced it accepts is dropped instead of being sent
- **Receive Maximum** - the broker keeps at most as many QoS 1/2 messages unacknowledged as the client allows and sends the rest once a slot becomes free
- **Shared subscriptions** - several clients subscribe to `$share/<group>/<filter>` and the broker hands every matching message to exactly one of them, round robin. Useful to spread the load over several instances of the same consumer. Groups are independent of each other and of normal subscriptions, so a message can reach one member of every group plus every normal subscriber. A client with a stored session stays in its group while it is offline; it gets messages for later only if no other member is connected. A shared subscription never receives the stored value on subscribe, and combining it with "No Local" is a protocol error, both as the standard requires
- **Enhanced authentication with SCRAM-SHA-256** - see below

### Enhanced authentication (SCRAM-SHA-256)

A MQTT 5 client can authenticate with `SCRAM-SHA-256` (RFC 7677) instead of sending its password.
Nothing has to be configured for it: the method uses the same user name and password as the normal
login, and is offered as soon as those are set. Clients that send user name and password the usual
way keep working unchanged, MQTT 3.1.1 clients included.

Why it is worth using: the password never travels over the connection. The client proves that it
knows the password by signing the whole exchange, and the broker answers with a signature of its
own — so a client also notices when it is talking to a broker that does not know the password, and
a recorded exchange cannot be replayed against the broker later. This is useful whenever the
connection is not TLS protected.

The client only has to set the authentication method to `SCRAM-SHA-256` and put its
`client-first-message` into the authentication data of the CONNECT packet; the adapter answers with
an AUTH packet and completes the exchange. Re-authentication of a connected client is supported too.

Channel binding (`p=...`) is not offered, and a wrong user name is answered exactly like a wrong
password, so the exchange does not reveal which of the two was wrong.

Note the different RETAIN handling per protocol level. MQTT 3.1.1 clients are unchanged: the broker
stores every value in the States DB and publishes with the flag the `Publish messages without
"retain" flag` setting defines, so a reconnecting client finds the last value. MQTT 5 clients get
what the standard prescribes instead, which they can control themselves through "Retain Handling"
and "Retain As Published".

Three more rules of the standard only apply to MQTT 5 clients, because many MQTT 3.1.1 devices rely on
the behaviour of the adapter: a MQTT 3.1.1 client does not get its own messages back (only with
"Publish/update only in case of change" switched off and "Send states (ack=true) too" switched on), after being
offline it gets only the newest message of each topic (a message that was already sent but not
confirmed is repeated before it), and its last will is not published when it connects again while the
broker still considers the old connection alive.

### Client settings
- **Broker address (IP or host name)** - name or ip address of the broker/server. Like `localhost`.
- **Port** - Port of the MQTT broker. By default, 1883
- **Secure (SSL)** - If secure (SSL) connection must be used.
- **Public certificate / Private certificate / Chained certificate** - Only if the broker asks for a client certificate (e.g. mosquitto with `require_certificate true`): the certificate of this client and its private key, selected from the certificates of ioBroker (System settings → Certificates). A chained certificate (the intermediate certificates) is sent along with it. These fields do not change which brokers are trusted: for a broker with a self-signed certificate use **Use Self-Signed-Certificate** with its root certificate, or switch off **Reject unauthorized servers**. Leave them empty if the broker does not ask for a client certificate.
- **Credentials** - Credentials from the central credential storage, see [Credentials](#credentials). If selected, user and password below are not used.
- **User** - if broker required authentication, define here the username.
- **Password** - if the username is not empty, the password must be set. It can be empty.
- **Password confirmation** - repeat here the password.
- **MQTT version** - Protocol level used to connect to the broker: MQTT 5.0 (default for new instances), MQTT 3.1.1 or the legacy MQTT 3.1. If the broker refuses the selected version, the adapter logs a warning and falls back to MQTT 3.1.1.
- **Subscribe patterns** - Subscribe by the pattern. See the chapter "Examples of using wildcards" to define the pattern. '#' to subscribe for all topics. `mqtt/0/#,javascript/#` to subscribe for states of `mqtt.0` and `javascript`. An empty field also subscribes to all topics. The topics are subscribed with the "Default QoS" of the instance; if the broker refuses a subscription, the log shows a warning
- **Do not subscribe** - The adapter subscribes to nothing and only sends ioBroker states to the broker. Use it if ioBroker should only report values
- **Publish/update only in case of change** - Store incoming messages only if the payload differs from the actual stored.
- **Mask to publish own states** - Mask for states, that must be published to broker. '*' - to publish all states. 'io.yr.*,io.hm-rpc.0.*' to publish states of `yr` and `hm-rpc` adapter. An entry with `!` in front is not published, e.g. `*, !system.*, !javascript.0.private.*` publishes everything except these states (also not with "Publish own states on connect"); an exclusion without wildcard also covers everything below it. A new instance shows `mqtt.0.*` here; on its first start this is changed to the own instance (e.g. `mqtt.2.*`)  
- **Publish own states on connect** - Publish all states (defined by the state mask) every time by connection establishment to announce own available states and their values. A state whose object is missing is skipped with a warning.
- **Send all states again every (s)** - Publishes all states (defined by the state mask) again every this many seconds, even if they did not change, e.g. for a broker or a dashboard that forgets values after a while. Nothing is sent while the broker is not connected. 0 (default) = off.
- **Prefix for all topics** - The prefix can be defined for own states. Like `/var/ioBroker/`. Name of topics will be, for example, published with the name `/var/ioBroker/ping/192-168-1-5`.
- **Test connection to the broker** - Press the button to check the connection to broker. Adapter must be enabled before. The test uses the TLS settings of the instance (client certificate, root certificate, "Reject unauthorized servers").
- **Send states (ack=true) too** - Normally only the states/commands with `ack=false` will be sent to partner. If this flag is set, every state independent of ack will be sent to a partner. 
- **Use different topic names for set and get** - if active, so every state will have two topics: `adapter/instance/stateName` and `adapter/instance/stateName/set`. In this case, a topic with `/set` will be used to send non acknowledged commands (ack: false) and topic without `/set` to receive state updates (with ack: true).
- **Send state object as MQTT message** - The client sends the states as parsed string JSON objects to the broker (example parsed string JSON object: `{"val":true,"ack":true,"ts":1584690242021,"q":0,"from":"system.adapter.deconz.0","user":"system.user.admin","lc":1584624242021,"expire":true}`); if not the values `states.val` is sent as a single value (example state.val as single value: `true`)
- **Persistent Session** - When checked, the broker saves the session information of the adapter. This means it tracks which messages have been sent/received by the adapter (only QoS Level 1 and 2) and to which topics the adapter has subscribed. This information survives a disconnect and reconnect of the adapter. This also works with MQTT 5.

### Credentials
Instead of typing user name and password into every instance, they can be stored once in the central
credential storage of ioBroker (admin: Settings → Credentials, admin 7.9.0 or newer) and selected in the
"Authentication settings" of the instance. The ➕ button next to the selector creates new credentials right there.
Choose the form "Login & password": the login is used as the MQTT user name, the password as the MQTT password.
The same credentials can be used by several instances, e.g. by a server instance and by the client instances
that connect to it.

When the selected credentials are changed in the admin, the instance restarts and uses the new values.
If they cannot be read (e.g. because they were deleted), the instance logs an error and does not start,
so a server never runs without authentication by accident.

## Usage

### How to test mqtt client:
- Set mode to `Client (connects to a broker)`.
- Leave port on 1883.
- Set broker address as `broker.mqttdashboard.com`
- To get absolutely all topics(messages), set a pattern to `#`.
- To receive all topics for `/4MS` set pattern to `/4MS/#`
- To receive all topics for `/MS` and `/floorish` set pattern to `/4MS/#, /floorish/#`

### Sending messages
You may send / publish messages on topics using `sendTo` method from your adapter via MQTT adapter, e.g.:

```javascript
/*
 * @param {string}  MQTT instance     Specify MQTT instance to send message through (may be either server or client)
 * @param {string}  action            Action to use (always 'sendMessage2Client' for sending plain messages)
 * @param {object}  payload         
 * @param {string}  payload.topic     Topic to publish message on
 * @param {string}  payload.message   Message to be published on specified topic
 *
 * The topic is published exactly as given: the "Prefix for all topics" is not added.
 * In server mode only the clients subscribed to the topic get the message.
 */
adapter.sendTo('mqtt.0', 'sendMessage2Client', { topic: 'your/topic/here', message: 'your message', retain: true });
```

### Examples of using wildcards
The following examples on the use of wildcards, build on the example provided in topic strings.

- `Sport`
- `Sport/Tennis`
- `Sport/Basketball`
- `Sport/Swimming`
- `Sport/Tennis/Finals`
- `Sport/Basketball/Finals`
- `Sport/Swimming/Finals`

If you want to subscribe to all Tennis topics, you can use the number sign `#`, or the plus sign `+`.

- `Sport/Tennis/#` (this will receive `Sport/Tennis` and `Sport/Tennis/Finals`)
- `Sport/Tennis/+` (this will receive `Sport/Tennis/Finals` but not `Sport/Tennis`)

For JMS topics, if you want to subscribe to all Finals topics, you can use the number sign `#`, or the plus sign `+`.

- `Sport/#/Finals`
- `Sport/+/Finals`

For MQTT topics, if you want to subscribe to all Finals topics, you can use the plus sign `+`.

`Sport/+/Finals`

### Values inside JSON
Some devices send a value wrapped in JSON, e.g. `{"value": 21.5}` instead of `21.5`. Then the state contains the whole JSON text. Enter the name of the attribute in **Value from JSON attribute** (here: `value`), and only `21.5` is stored, as a number. This works in server and client mode and for every topic of the instance.

- A message without this attribute is stored as before.
- If the attribute is `null`, an object or a list, the whole message is stored as before.
- Empty (the default) switches it off. With **Interpretation of the received payload** set to *None* it is not used.

### Create topics at start
A state is normally created when the first message arrives on its topic. To **send** to a topic that never sends anything itself (e.g. the command topic of a device), add it to the table **Create topics at start** in the MQTT settings, with the topic as the device uses it (e.g. `shellies/plug1/relay/0/command`) and a type. The adapter creates the state when it starts; write a value to it, and it is sent on this topic.

- An existing state is not changed, and no value is written.
- Topics with wildcards (`+`, `#`) are skipped with a warning.

### Binary messages
Binary states were **removed in v7.0.1** (breaking change), because binary states are no longer supported by the ioBroker js-controller. The former *"All new topics will be processed as binary"* option and the `common.type = "file"` handling no longer have any effect.

Incoming MQTT payloads are otherwise always decoded as UTF-8 text and stored as a normal `string` / `number` / `boolean` / JSON state. Decoding a **raw binary payload** (e.g. a compressed image or map data such as the Valetudo map) as text would corrupt the non-text bytes, and changing `common.type` to `mixed` does not help because the value is already a string before it is written to the state.

#### Binary topics (stored as files)
To handle real binary payloads, list the affected topics under **"Binary topics (stored as files)"** in the instance settings (comma-separated, wildcards allowed, e.g. `valetudo/+/map,zigbee.*.image`). For every matching topic the adapter:

- writes the raw bytes into the adapter's file storage under `mqtt.<instance>/<topic>` (visible in Admin → Files and served at `/files/mqtt.<instance>/<topic>`), and
- sets the corresponding state (`common.type: "string"`, `role: "url"`, `native.binary: true`) to the file URL, e.g. `/files/mqtt.0/valetudo/robot/map`.

This works in both **client** and **server** mode. When such a state is published again (server mode: forwarded to subscribers; client mode: sent to the broker), the adapter reads the file back and sends the raw bytes, so binary data round-trips losslessly. In `vis` you can bind the state value directly to an `<img src>`.

### Tests
The broker was tested with the following clients:

- http://mitsuruog.github.io/what-mqtt/
- http://mqttfx.jfx4ee.org/
- http://www.eclipse.org/paho/clients/tool/

### Client objects
In server mode, the mqtt broker creates for every connected client the corresponding object in the ioBroker. The object will be created with the name `mqtt.0.info.clients.<clientId>`. The clientId is the unique identifier of the client. Dots, whitespace and characters that are not allowed in an ioBroker object ID (e.g. `*` or binary data) are replaced by `_`. A device that connects without client ID gets one from the broker (`auto-…`); as this ID changes with every connection, its object is named after the IP address of the device instead.

If a device connects again with the same client ID while its old connection is still open, the old connection is closed. Every client ID can only be used by one connection at a time. If the new connection comes from another IP address, a warning is logged: two devices that use the same client ID keep disconnecting each other.

You can disable the creation of the client objects in the instance settings. (**Do not create client objects**)

Objects of clients that have not been connected for some days are removed automatically (**Remove client objects after**, default 7 days, `0` = never). This matters for devices that use a new client ID for every connection: without it, they leave a new object behind each time. The cleanup runs when the instance starts and then once a day. Objects for which you have switched on logging (e.g. History or InfluxDB) are kept.

### Messages with QoS 1 and 2
In server mode, a message with QoS 1 or 2 that a client has not confirmed is sent again when the client connects again and keeps its session, not while the connection stands. It is then marked as a duplicate, so the client can recognize it. This applies to MQTT 3.1.1 and MQTT 5. A client that has switched off keep alive (`0`) and does not confirm a message within 20 seconds is disconnected, because the adapter cannot tell otherwise that the connection is dead.

<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->

## Changelog
### **WORK IN PROGRESS**
- (@Schimi1983) **Breaking changes in server mode:** subscriptions and messages follow the MQTT standard, details in the entries below. Please check the subscriptions of your devices. Client mode is not affected
- (@Schimi1983) Updated the WebSocket library `ws`, which fixes two vulnerabilities (CVE-2026-162250, CVE-2026-162251). With WebSockets and SSL in server mode, a client could block the instance without a login
- (@Apollon77) Revised all texts and the translations
- (@Schimi1983) The page of the adapter on iobroker.net shows the current documentation
- (@Schimi1983) Completed the translations of the settings in Spanish, French, Italian, Dutch, Polish and Portuguese
- (@Schimi1983) The port in the settings can no longer be higher than 65535
- (@Schimi1983) `sendTo` with an unknown command, or with `test` without a message, is answered with an error instead of not at all
- (@GermanBluefox) Redundant pair of js-controller: supports the mode `warm`. The instance already runs on the second host and takes over within a few seconds, without a port or a connection before that
- (@Schimi1983) Server mode, MQTT 5: a client that connects with "Clean Start" gets a new session. Before, it still received the messages and subscriptions of its old one
- (@Schimi1983) Server mode, MQTT 5: a session is kept as long as the client asked for (session expiry interval), at most 24 hours as before. Before, it was always kept for 24 hours
- (@Schimi1983) Server mode, MQTT 5: the last will is published after a DISCONNECT with reason code 0x04, and a delayed one also when the client starts a new session. A DISCONNECT can change how long the session is kept
- (@Schimi1983) Server mode, MQTT 5: a message with QoS 1 or 2 that is too large for the client no longer blocks the following messages
- (@Schimi1983) Server mode: a client with a stored session gets every message it missed after the reconnect. Before, about half of them could stay behind when the client acknowledged quickly, new messages could overtake the old ones, and the first message of a new topic was not stored
- (@Schimi1983) Server mode, MQTT 5: the message expiry interval, the "Receive Maximum" and the subscription identifiers also apply to the messages of a stored session, and an expired value is no longer sent to later subscribers
- (@Schimi1983) Server mode, MQTT 5: a faulty CONNECT is rejected with the reason, and a malformed or too large packet ends the connection with a DISCONNECT that names the reason
- (@Schimi1983) Server mode: the last will was sent as "[object Object]" when the connection broke right after the login, and a will delay above 24.8 days was never sent
- (@Schimi1983) Server mode: a connection that was taken over by a new one could stay open when the device was no longer reachable
- (@Schimi1983) Server mode: a subscription with `+` also gets topics with a dot in that level, e.g. `sensors/+/temp` gets `sensors/192.168.1.5/temp`. `+/+/+` no longer gets topics with only one level, `s/1/+` no longer gets `s/1.2`, and `#` no longer gets topics that start with `$` (they need their own subscription, e.g. `$SYS/#`)
- (@Schimi1983) Server mode: `*` in a subscription is an ordinary character like in every other broker, no longer a wildcard. With a prefix, a subscription that starts with `+` or `#` is compared with the whole topic, prefix included
- (@Schimi1983) Server mode: states whose ID contains `#`, `+` or spaces (e.g. of the Shelly adapter) also reach clients with a wildcard subscription
- (@Schimi1983) Server mode: a topic without a value or with an empty text is no longer sent as an empty message on subscribe, on connect or with "Send all states again", because that means "deleted" in MQTT. A change to an empty text is still sent
- (@Schimi1983) Server mode: the stored value that a client published is sent on subscribe with at most the QoS it was published with. Values from ioBroker keep the QoS of the subscription
- (@Schimi1983) Server mode: with "Publish/update only in case of change" switched off, messages between clients are forwarded at once and with the QoS they were published with, also without "Send states (ack=true) too". Before, that setting was needed as well
- (@Schimi1983) Server mode, MQTT 5: shared subscriptions (`$share/...`) continue after a reconnect, a message for offline members is stored only once, and the same filter can be subscribed normally and in several groups
- (@Schimi1983) Server mode, MQTT 5: "No Local" no longer holds back changes made in ioBroker shortly after an own message, and "Publish own states on connect" respects "Retain Handling"
- (@Schimi1983) Server mode, MQTT 5: a client that sends packets the standard does not allow is disconnected with the reason, and a message that is dropped (ignored or too long topic) is no longer confirmed as delivered
- (@Schimi1983) Server mode, MQTT 5: a message of another client arrives exactly as it was published, e.g. `1.0` and not `1`
- (@Schimi1983) Server mode, "Use different topic names for set and get": a MQTT 5 client gets commands only if its subscription matches the topic with `/set`, and a command for an offline client is delivered on the topic with `/set`, like for a connected one
- (@Schimi1983) Server mode: a topic with `+` or `#` in its name is forwarded with `_` instead, and `sendMessage2Client` refuses such a topic. Other clients end the connection when they receive one
- (@Schimi1983) Server mode, MQTT 5: content type, payload format, response topic, correlation data and user properties of a message reach the subscribers
- (@Schimi1983) Server mode, MQTT 5: a client gets its own messages back like with every other broker, unless it subscribes with "No Local". Nothing changes for MQTT 3.1.1 clients
- (@Schimi1983) Server mode, MQTT 5: an offline client gets all messages that were published in the meantime (at most 1000 and 10 MB) instead of only the newest one per topic, and the last will is published when a new connection takes over the old one. Nothing changes for MQTT 3.1.1
- (@Schimi1983) Server mode: a topic that is stored as file also reaches offline clients with a stored session, and new subscribers if it was published as retained
- (@Schimi1983) Server mode, WebSocket: the subprotocol `mqtt` is confirmed when a client offers several ones

### 9.6.0 (2026-12-18)
- (@GermanBluefox) Reports to the system health of admin 8.4: a broker that refuses the login or a certificate (client mode) and clients with a wrong login (server mode)
- (@GermanBluefox) Server mode: a message sent with `sendMessage2Client` (e.g. the Blockly block "MQTT message") now reaches only the clients subscribed to its topic, not every connected client. Before, e.g. Tasmota devices answered "unknown command" to topics of other devices, and several LED stripes reacted to a message for one of them

### 9.5.2 (2026-12-15)
- (@Schimi1983) Server mode: "Secure" without selected certificates no longer crashes the adapter again and again; it logs a clear error and does not start the server

### 9.5.1 (2026-12-14)
- (@Schimi1983) Client mode: fixed an endless loop since 9.4.0 when a "publish" pattern lies inside the own instance (e.g. `mqtt.0.devices.*`) and own states are subscribed: received values were sent back to the broker again and again, until the adapter ran out of memory (#746)

### 9.5.0 (2026-12-12)
- (@Schimi1983) Server mode: MQTT over WebSocket now uses the WebSocket support of `ws` directly instead of the outdated package `websocket-stream`, which pulled in an old `ws` with known security issues. Nothing changes for users

### 9.5.0-alpha.0 (2026-12-12)
- (@Schimi1983) Server mode: no more warnings "setTimeout called, but adapter is shutting down" when the instance stops while devices are connected
- (@Schimi1983) New setting "Value from JSON attribute": for devices that send e.g. `{"value": 21.5}`, only the value of this attribute is stored (empty = off, the default) (#458)
- (@Schimi1983) New table "Create topics at start": the states of these topics are created when the instance starts, so a command topic can be written to before anything was received on it (#402)
- (@Schimi1983) New instances start with *Only retained values* for "On subscribe send" (like other MQTT brokers, so a command is not repeated on every reconnect) and, in client mode, with MQTT 5.0 (falls back to 3.1.1 if the broker does not support it). Existing instances keep their settings (#735)

[Older changelogs can be found there](CHANGELOG_OLD.md)

## License

The MIT License (MIT)

Copyright (c) 2014-2027, bluefox <dogafox@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

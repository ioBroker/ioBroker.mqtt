# Older changes
## 9.5.0 (2026-12-12)
- (@Schimi1983) Server mode: MQTT over WebSocket now uses the WebSocket support of `ws` directly instead of the outdated package `websocket-stream`, which pulled in an old `ws` with known security issues. Nothing changes for users

## 9.5.0-alpha.0 (2026-12-12)
- (@Schimi1983) Server mode: no more warnings "setTimeout called, but adapter is shutting down" when the instance stops while devices are connected
- (@Schimi1983) New setting "Value from JSON attribute": for devices that send e.g. `{"value": 21.5}`, only the value of this attribute is stored (empty = off, the default) (#458)
- (@Schimi1983) New table "Create topics at start": the states of these topics are created when the instance starts, so a command topic can be written to before anything was received on it (#402)
- (@Schimi1983) New instances start with *Only retained values* for "On subscribe send" (like other MQTT brokers, so a command is not repeated on every reconnect) and, in client mode, with MQTT 5.0 (falls back to 3.1.1 if the broker does not support it). Existing instances keep their settings (#735)

## 9.4.0 (2026-12-10)
- (@Schimi1983) Server mode: less CPU load with many states. Sending many values to an MQTT 5 client that is slow to confirm them no longer counts its whole queue for every message (20000 values took about 2 s before). A state without object is looked up in the database at most once a minute, no longer for every client and every change; a state of this instance is sent right away when its object is created
- (@GermanBluefox, @Schimi1983) Server mode: a message that changes the type of its state (e.g. `x` after `1`) no longer gets overtaken by the next message of the topic. Before, `1`, `x`, `2` sent quickly one after the other were written and forwarded as `1`, `2`, `x`, so the state ended with the older value, and a burst on a new topic could make the type flip instead of becoming "mixed"
- (@GermanBluefox) Client: loop protection (#414) also works when the state change arrives before setState resolved (js-controller 8) and with several values in flight (#732)
- (@GermanBluefox) New setting "Send all states again every (s)" (0 = off, the default). Client mode publishes all states of the state mask again in this interval, even if they did not change. Server mode sends every client the values of its subscriptions again, as on connect; "Do not replay topics" and *Only retained values* apply. A round that the broker never confirms does not stop the following ones (#371)
- (@GermanBluefox) "Mask to publish own states": an entry with `!` in front excludes states from publishing, e.g. `*, !system.*, !javascript.0.private.*`. Excluded states are not sent on a change, and in client mode also not with "Publish all states at start". Entries without `!` work as before (#157)
- (@GermanBluefox) Client mode: a broker that requires a client certificate (e.g. mosquitto with `require_certificate true`) can be used. The fields "Public certificate", "Private certificate" and "Chained certificate" are now also shown in client mode with "Secure" on. "Test connection" uses the TLS settings of the instance (client certificate, root certificate, "Reject unauthorized servers"); before it ignored them. If the broker refuses the client because of its certificate, the log says which setting helps (#202)
- (@GermanBluefox) Server mode, QoS 1/2: MQTT 3.1.1 clients no longer get an unconfirmed message again every 2 seconds while the connection stands, only after a reconnect with a kept session, as MQTT 5 clients and as with mosquitto. Over TCP a message is not lost while the connection stands; the repetition mostly hit slow clients, which then confirmed it twice. A client that switched off keep alive (0) is disconnected when a message stays unconfirmed for 20 seconds, now also with MQTT 5, so its session sends the message after the reconnect (#715)
- (@GermanBluefox) Server mode: a forwarded message no longer gets a higher QoS than it was published with, e.g. a QoS 0 message reaches a QoS 2 subscription with QoS 0 (before it was always sent with the QoS of the subscription). Values from ioBroker and the values sent on subscribe or connect keep the QoS of the subscription. If several subscriptions of a client match a topic, the client gets one message with the highest QoS of them, with MQTT 5 it carries the identifiers of all of them, and "No Local" / "Retain As Published" take all of them into account. A QoS 0 message kept for an offline client is sent once after the reconnect instead of at every reconnect (#715)
- (@Schimi1983) Client mode: messages that arrive quickly one after the other on a new topic are all written, in the order they came; before, only the first one was written and the others were lost. If the object of a topic cannot be created, the next message tries again instead of the topic staying blocked until a restart
- (@Schimi1983) Server mode: messages that a client sends quickly one after the other to a new topic are written in the order they came; before, the first one could overwrite the later ones. Topics of instance 10 and higher (e.g. `mqtt/10/a`) are no longer taken for topics of instance 1. A "publish" mask in MQTT notation like `mqtt/0/#` now works (`mqtt.0.*`), and a `sendTo` without topic or ID is answered with an error instead of breaking the message handling
- (@NurPech) Server mode: new setting "Do not replay topics". The stored value of the listed topics is not sent to a client on subscribe or on connect, so a command published once (e.g. `restart`) is not executed again every time the device reconnects. Messages published later are still forwarded. The list is empty by default and nothing changes then (#709)
- (@Schimi1983) Client mode: the topics are subscribed with the "Default QoS" (before always QoS 0), and a refused subscription is logged. "Publish all states at start" no longer stops at the first state without object. "Persistent session" now also works with MQTT 5. The adapter no longer installs a process-wide handler for uncaught errors, which in compact mode swallowed the errors of all adapters in the same process
- (@Schimi1983) Server mode: the checkbox "Publish states on subscribe" becomes the select "On subscribe send" with *All known values* (as before with the checkbox on, stays the default), *Only retained values* (MQTT standard: a value that a client published without "retain", e.g. a command, is no longer sent again on subscribe or with "Publish own states on connect") and *Nothing*. The existing setting is taken over. MQTT 5 "Retain Handling 1" is supported, and a second wildcard subscription no longer sends the values of the other subscriptions of the client again. The instance creates its own folder for files, which they need to be stored (#314, #709)
- (@Schimi1983) Server mode, QoS 1/2: MQTT 5 clients no longer get a message again while the connection stands, only after a reconnect with a kept session. After the client confirmed a QoS 2 message with PUBREC, only the PUBREL is repeated instead of the whole message. A message is marked as a duplicate only when it is really sent again. A QoS 2 message that a client sends twice, and a repeated PUBREL, are confirmed again instead of being ignored, so the client does not repeat them forever. Two QoS 2 messages completed at the same moment could deliver one twice and keep the other one in the queue
- (@Schimi1983) Server mode: a client that sends nothing for 1.5 times its keep alive is now disconnected even if the broker keeps sending to it, and WebSocket clients are checked too (before they had no timeout at all). A connection that does not log in within 30 seconds is closed. When the instance stops, open connections are closed at once instead of after a 2 second wait

## 9.3.0 (2026-11-17)
- (@GermanBluefox) Client mode reconnects after the broker refused the login (CONNACK error), e.g. while the broker is still starting (#703)
- (@Schimi1983) Client mode: new setting "Do not subscribe" to only send ioBroker states to the broker; an empty pattern field still subscribes to all topics (#319)
- (@Schimi1983) Server mode: a client that refuses the certificate (e.g. mosquitto without the CA certificate) is logged with a readable reason instead of the raw OpenSSL message. Timers use the adapter's own timer functions, which are cleared automatically when the instance stops (repository checker)
- (@Schimi1983) The default publish mask `mqtt.0.*` of a new instance is changed to the own instance only on the first start. A mask `mqtt.0.*` entered later on purpose (e.g. on `mqtt.2`) is kept. After the update every instance except `mqtt.0` restarts once (#702)
- (@GermanBluefox) Objects of the adapter (`info.connection`, `info.lastSession`, client objects) are created with `extendObject` instead of `setObject`, so settings on them (e.g. History) are kept. `@iobroker/testing` updated, the Blockly build script moved to `scripts/` (repository checker, #665)

## 9.2.0 (2026-11-08)
- (@Schimi1983) Server mode: objects of clients that have not been connected for 7 days are removed (setting "Remove client objects after", 0 = never), so devices with a new client ID per connection no longer leave one object behind each time. A connect or disconnect only writes the client states that change instead of all of them (#518)
- (@Schimi1983) Server mode: client objects with logging switched on (e.g. History or InfluxDB) are no longer removed by the cleanup, and the cleanup reads all client objects in one query
- (@Schimi1983) Server mode: MQTT over secure WebSocket (SSL + WebSocket) accepts clients again (broken since 6.1.3), and a failed TLS connection is logged with the likely reason (e.g. the client does not trust the certificate or does not use TLS). Client mode: the same connection error is logged only once instead of on every reconnect, certificate errors get a hint which setting helps (#341)
- (@Schimi1983) Server mode: subscriptions are checked and matched as the MQTT specification says. A topic filter with a character like `(` or `[` no longer stops the adapter, `+` matches exactly one level (`temp/+` no longer delivers `sensors/0/temp/x`), invalid filters such as `a/#/b` or `sport+` are refused, and after unsubscribing from a filter with wildcards its topics are no longer delivered. A packet that cannot be processed closes only the connection of that client
- (@GermanBluefox) Client mode: the keep alive can be set in the admin, the default is 60 seconds instead of 1000 (existing instances with 1000 are changed to 60). A lost broker was noticed only after about 25 minutes (#339, #508)
- (@GermanBluefox) Client mode: an empty payload is no longer stored as `NaN`, and a deleted state or a value of null is sent as an empty payload instead of the string "null", like in server mode since 8.1.5 (#499)
- (@GermanBluefox) Client mode: the debug log of sent messages no longer shows the prefix, which is not added (and never was) to topics of `sendMessage2Client` (#448)
- (@GermanBluefox) Server mode with "different topic names for set and get": a command reaches clients that subscribed to its `/set` topic, e.g. Z-Wave JS UI (#494), and a client no longer gets back the value it reported itself (ack=true) (#349)
- (@GermanBluefox) Server mode: a topic that changes its type (e.g. number and text) becomes "mixed" and stays so, instead of changing the type of its object with every message (#340)

## 9.1.0 (2026-11-03)
- (copilot) Adapter requires node.js >= 22.19.0 now
- (@Schimi1983) Server mode: a client with many unacknowledged messages no longer slows the broker down. Since 8.1.5, every new message to such a client searched the whole queue again for each packet ID still in use, which took up to half a second per message and could drive the CPU load to 100 %
- (@Schimi1983) Server mode: connections are handled as the MQTT specifications require (#687). A new connection with the client ID of a connected client closes the old one (MQTT 5: "session taken over"); a rejected login no longer ends the session of the connected client. Clients without client ID get a unique ID (`auto-…`) instead of sharing one; this is refused for MQTT 3.1 and for MQTT 3.1.1 with "clean session" off. An unsupported protocol version is answered with "unacceptable protocol version". A second CONNECT or any packet before CONNECT closes the connection
- (@GermanBluefox) Server mode: a client without client ID keeps one object `info.clients.<IP address>` instead of leaving a new `info.clients.auto-…` object behind on every connection. A takeover of a client ID from another IP address is logged as a warning (two devices with the same client ID). If the instance forces clean sessions, an empty client ID with "clean session" off is accepted

## 9.0.2 (2026-10-30)
* (@Schimi1983) Server mode: a client ID with characters that are not allowed in an object ID (e.g. binary data or `*`) no longer fails with "Cannot update client objects: Error: Invalid ID"; such characters become `_` in `info.clients.<clientId>` (#493)
* (@Schimi1983) Log level of messages that come for every subscription or published state is debug instead of info: `subscribes on`, `unsubscribes on`, `publishOnSubscribe` (server) and `send2Server`, `Publishing state` (client) (#481)
* (@Schimi1983) State roles as defined by ioBroker: new states created from topics get `state` instead of the undefined role `variable`, binary topics `text.url` instead of `url`, `info.lastSession` `json`, and `info.connection` in io-package `indicator.connected`. Existing objects keep their role

## 9.0.1 (2026-10-30)
* (@Schimi1983) **Breaking change** - Ignored topics and binary topics: entries are trimmed, so a space after the comma no longer breaks an entry, and a `*` in the middle of an entry (e.g. `evcc.loadpoints.*.planSoc`) matches any levels. An entry has to match the whole ID: an entry without wildcard matches this ID and everything below it, but no longer every ID that contains it (`alarm` no longer matches `instar.all.alarm.motion`, write `*.alarm.*`). Please check both settings after the update (#429)
* (@GermanBluefox) Ignored topics and binary topics: a MQTT topic filter (e.g. `homeassistant/#`) also matches the ID with namespace when "Replace dots in topic names with underscore" is enabled. Dots at the start or the end of an ID entry are removed with a warning in the log. The help text in the settings describes the syntax
* (@GermanBluefox) User name and password can be taken from the central credential storage of ioBroker (Settings → Credentials), so the same credentials can be used by several instances. Requires admin 7.9.0 or newer (#673)
* (@GermanBluefox) Client mode: "Test connection" passes user name and password as options, so special characters in them no longer break the connection URL
* (@Schimi1983) Server mode: a client ID with characters that are not allowed in an object ID (e.g. binary data or `*`) no longer fails with "Cannot update client objects: Error: Invalid ID"; such characters become `_` in `info.clients.<clientId>` (#493)
* (@Schimi1983) Log level of messages that come for every subscription or published state is debug instead of info: `subscribes on`, `unsubscribes on`, `publishOnSubscribe` (server) and `send2Server`, `Publishing state` (client) (#481)

## 8.1.5 (2026-10-27)
* (@Schimi1983) Server mode: every QoS 1/2 message sent to a client now gets its own packet identifier. Before, all messages used the same ID, so acknowledgements could not be matched and messages were retransmitted endlessly
* (@GermanBluefox) Server mode: the packet identifiers of a client and of the broker are kept apart. A QoS 2 message of a client was dropped as duplicate when the broker had a message with the same identifier in flight to it. After the counter wrapped, an identifier still in flight is not handed out again, and an unacknowledged message keeps its identifier when it is sent again after a reconnect
* (@GermanBluefox) Server mode: a deleted value (empty payload) and a value of `null` are sent as empty payload instead of `"null"` or `"NaN"`, so a client that deletes its retained topics does not get values back. A received empty payload sets the state to `null` and keeps its type (#682)
* (@GermanBluefox) The default of "Maximum topic name length" is 255 characters for new instances (was 100). The warning about a too long topic names this setting and comes only once per topic (#560)
* (@GermanBluefox) Client mode: a reconnect attempt no longer reports the connection as established (#508)

## 8.1.4 (2026-10-27)
* (@GermanBluefox) Fixed: after the object of a topic was deleted while the instance was running, the next messages wrote the state without object - the object is created again now

## 8.1.3 (2026-10-14)
* (@GermanBluefox) In server mode the occupied TCP ports are reported to js-controller 8 (`registerUsedResource`)

## 8.1.2 (2026-10-13)
* (@GermanBluefox) Adapted the integration tests to @iobroker/testing 6, which encrypts the password itself

## 8.1.1 (2026-10-13)
* (@GermanBluefox) Admin 7.6.20+ is required. Added missing translations. Compact mode no longer can exit the whole host process

## 8.1.0 (2026-09-06)
* (@GermanBluefox) Added the option "Interpretation of the received payload": besides the previous behavior ("Full") a received message can now be stored without unpacking a JSON into an ioBroker state object ("Numbers and booleans only"), or completely unparsed as string ("None")

## 8.0.1 (2026-08-28)
* (@GermanBluefox) The Blockly block is now built from TypeScript sources in `src-blockly/` into `admin/blockly.js`, with the translations in `src-blockly/i18n/`
* (@GermanBluefox) Fixed: the Blockly block produced no code at all in newer Blockly editors. Since Blockly 10 a generator has to be registered in `Blockly.JavaScript.forBlock`, and the editor migrates its own generators there before it loads an adapter's block

## 8.0.0 (2026-08-28)
* (@GermanBluefox) Added MQTT 5.0 support. In server mode every client is answered with the protocol level it announced, so MQTT 5 and MQTT 3.1.1 clients can share one instance. Includes Reason codes, topic aliases, the subscription options "No Local", "Retain Handling" and "Retain As Published", subscription identifiers, message expiry, will delay, maximum packet size, receive maximum, shared subscriptions and the session expiry interval. MQTT 3.1.1 clients are not affected by the new rules
* (@GermanBluefox) Client mode: the MQTT version (3.1 / 3.1.1 / 5.0) can now be selected. If the broker refuses it, the adapter falls back to MQTT 3.1.1
* (@GermanBluefox) Added MQTT 5 enhanced authentication with SCRAM-SHA-256 (RFC 7677) in server mode. The password is no longer sent over the connection; both sides prove that they know it. It uses the configured user name and password, needs no configuration and does not change anything for clients that log in the usual way
* (@GermanBluefox) Fixed: a rejected login could lose its CONNACK, because the socket was torn down before the answer had left it. The client saw a closed connection instead of the reason
* (@GermanBluefox) Replaced the unmaintained `mqtt-connection` package with an own connection layer on `mqtt-packet`, which removes a second, outdated copy of `mqtt-packet` from the dependency tree

## 7.1.3 (2026-08-28)
* (@Tarvion) Fixed: a value received for a topic that was published from a state ID containing "#", "+" or a space (e.g. the Shelly IDs like `shelly.0.SHCB-1#3494546B9BEC#1`) is now written back to that state instead of creating a new state in the adapter's own namespace
* (@GermanBluefox) Fixed: the resolution above now also corrects an instance that already carries the wrongly created `mqtt.<n>.*` state from an earlier version. Such a state was published at the start and claimed the topic before any message arrived. It is logged once as a leftover and can be deleted

## 7.1.2 (2026-07-26)
* (@GermanBluefox) Added a "Replace dots in topic names with underscore" setting to keep MQTT topics that contain dots (e.g. Wolf heating via ism7mqtt) as a single object level (#413)
* (@GermanBluefox) Client mode: added loop protection so a value just received from the broker is not published straight back, plus a new "Do not subscribe to own states" option (#414)

## 7.1.1 (2026-07-08)
* (@Marc-Berg) Fixed: Publish only on change issue

## 7.1.0 (2026-07-03)
* (@GermanBluefox) Added a "Binary topics" setting to store raw binary payloads (e.g. Valetudo map, camera images) as files instead of corrupting them as UTF-8 strings (#573)

## 7.0.2 (2026-07-02)
* (@Apollon77) Added an optional "Parse comma-separated numbers as character codes" setting (disabled by default) to prevent garbled values from devices like NUKI locks
* (@GermanBluefox) Migrated the test suite to TypeScript

## 7.0.1 (2026-07-01)
* (@Apollon77) Optimized client state generation logic to prevent load issues
* (@Apollon77) Optimized detection of incoming data as ioBroker states 
* (@GermanBluefox) Breaking change: removed binary states
* (@GermanBluefox) Migrated to TypeScript
* (@GermanBluefox) Breaking change: a minimal supported Node.js version is 22
* (@Marc-Berg) Fixed some errors
* (@driemekasten) Fixed the reject unresolved topic ids with SUBACK failure

## 6.1.4 (2025-05-07)
* (@GermanBluefox) Allowed disabling the client objects creation
* (@GermanBluefox) Create client objects with timeout (1s) to prevent memory leaks

## 6.1.3 (2025-05-04)
* (@Code-X77) Corrected TLS communication
* (@GermanBluefox) Packages updated

## 6.1.2 (2024-09-04)
* (@GermanBluefox) Corrected error if the client has no ID

## 6.1.1 (2024-08-29)
* (bluefox) Added information about connected clients in the server mode

## 6.0.2 (2024-08-13)
* (bluefox) Added a space to the connection string for better readability

## 6.0.1 (2024-08-06)
* (foxriver76) remove binary state handling as these are no longer existing
* (klein0r) handle the messages as a state object if properties are valid

## 6.0.0 (2024-07-13)
* Breaking Changes: NodeJS >= 18.x and js-controller >= 5 are required
* (klein0r) Fixed blockly definitions

## 5.2.0 (2024-01-08)
* (ticaki) fixed: confirm onMessage()
* (orpheus55) Added the authentication validation to request processing
* (theimo1221) Added an option to filter certain topics

## 5.1.0 (2023-10-11)
* (bluefox) Added security check if the server is available from the internet without protection

## 5.0.0 (2023-09-18)
* (klein0r) Added blockly block for custom messages (sendMessage2Client)
* (klein0r) Added retain flag for sendMessage2Client
* (klein0r) Removed support for Admin 4 UI (materialize)
* (bluefox) Minimal supported node.js version is 16

## 4.1.1 (2023-03-22)
* (Apollon77) Fixed the regex on subscribing of server clients to only match wanted states
* (Apollon77) Prepare for future js-controller versions

## 4.0.7 (2022-06-28)
* (Apollon77/kleinOr) Removed unneeded dependency

## 4.0.6 (2022-06-19)
* (bluefox) Corrected sentry issue

## 4.0.4 (2022-05-30)
* (Apollon77) lower log-level for log messages about messages with unknown message IDs to info

## 4.0.3 (2022-05-17)
* (bluefox) Corrected publish states on start by client

## 4.0.2 (2022-05-17)
* (bluefox) Added possibility to publish own states as a client, additionally to `mqtt.x`

## 4.0.1 (2022-05-13)
* (Apollon77) Fixed Number detection for values

## 4.0.0 (2022-05-12)
* (bluefox) BREAKING CHANGE: in client mode only "mqtt.X.*" states will be subscribed
* (bluefox) BREAKING CHANGE: in server mode by empty "publish" setting no states will be subscribed. Early all states were subscribed
* (bluefox) Added a new option: All new topics will be processed as binary

## 3.0.6 (2022-04-25)
* (Apollon77) Allows using some special characters like # in client passwords
* (Apollon77) Corrected handing of `QoS 2` messages
* (Apollon77) Implement resend support of `pubrec`
* (Apollon77) When resending a package set the dup flag as required by specs
* (Apollon77) Added more debug for special debug mode

## 3.0.5 (2022-04-07)
* (bluefox) BREAKING CHANGE: password is now stored encrypted, and so must be set anew after update!

## 2.7.4 (2022-03-18)
* (Apollon77) Updated MQTT library dependency

## 2.7.3 (2022-03-11)
* (Apollon77) Further optimization of automatic folder creation

## 2.7.2 (2022-03-11)
* (Apollon77) Optimized the automatic folder creation and allow to automatically overwrite these objects when needed

## 2.7.0 (2022-03-09)
* (Apollon77) Prevented Client or server to overwrite the own `info.connection` state
* (Apollon77) replaced # and + characters by _ when publishing a value because these characters are forbidden when publishing for most brokers

## 2.6.2 (2022-03-03)
* (Apollon77) If data types of objects change during an adapter run, adjust datatype of `mqtt.X.*` objects to "mixed" to prevent issues

## 2.6.1 (2022-02-25)
* (Apollon77) Fixed object structure sync for server usage

## 2.6.0 (2022-02-25)
* (Apollon77) Updated objects if data type changes also for "client" usage
* (Apollon77) Updated mqtt library
* (Apollon77) Created a folder object structure if objects do not exist in the adapter namespace

## 2.5.0 (2022-02-24)
* (uwesimon/Apollon77) fixed test connection with MQTTs
* (uwesimon/Apollon77) ReconnectTimeout is now handled in seconds, so default is 10s instead of 10ms
* (Apollon77) Corrected `info.connection` object default values

## 2.4.1 (2021-11-08)
* (MichaelDvP) Added wildcard regex for "/#"

## 2.4.0 (2021-05-09)
* (Apollon77) only remember the last message per topic for offline clients that subscribed the topics when using persistent sessions
* (Apollon77) only remember last wills for clients that subscribed the topics
* (Apollon77) on "disconnect" message do not send last will as defined by specs
* (Apollon77) set a new messageId when sending remembered messages
* (Apollon77) Added small delay after subscribe before sending out topic values
* (Apollon77) optimized for js-controller 3.3
* (foxriver76) prevented errors in js-controller 3.3 and detect datatype changes for objects

## 2.3.5 (2021-02-27)
* (Apollon77) js-controller 2.0 is now required at least
* (arteck) changed default subscribe to `mqtt.0.*`

## 2.3.4 (2021-01-25)
* (Apollon77) Caught errors when setting states (Sentry IOBROKER-MQTT-1F)

## 2.3.3 (2021-01-21)
* (Apollon77) Caught errors when setting states (Sentry IOBROKER-MQTT-1D)

## 2.3.2 (2021-01-13)
* (Apollon77) Checked configured server port and reset to 1883 if invalid (Sentry IOBROKER-MQTT-1B)
* (Apollon77) Caught error when server cannot be started (Sentry IOBROKER-MQTT-1C)

## 2.3.1 (2020-12-30)
* (FunCyRanger) Added option to ignore SSL validation errors

## 2.1.14 (2020-11-30)
* (Apollon77) Prevented a crash case (Sentry IOBROKER-MQTT-11)

## 2.1.13 (2020-11-16)
* (Apollon77) Prevented a crash case (Sentry IOBROKER-MQTT-Q)

## 2.1.12 (2020-11-08)
* (Apollon77) Crash cases prevented (Sentry IOBROKER-MQTT-M)

## 2.1.10 (2020-10-30)
* (Apollon77) Crash cases prevented (Sentry IOBROKER-MQTT-G)
* (Apollon77) prevent errors on MQTT connection test

## 2.1.9 (2020-09-17)
* (Apollon77) Crash cases prevented (Sentry IOBROKER-MQTT-E, IOBROKER-MQTT-F)

## 2.1.8 (2020-08-24)
* (Apollon77) Crash case prevented on unsubscribing (Sentry IOBROKER-MQTT-D)

## 2.1.7 (2020-08-02)
* (Apollon77) handled invalid mqtt server settings better (Sentry IOBROKER-MQTT-9)

## 2.1.6 (2020-08-02)
* (Apollon77) Try to prevent creation of objects with invalid IDs
* (Apollon77) checked that state is set before accessing it (Sentry IOBROKER-MQTT-2)
* (Apollon77) Better handle disconnection cases (Sentry IOBROKER-MQTT-3, IOBROKER-MQTT-6)

## 2.1.5 (2020-07-26)
* (Apollon77) try to prevent crashes on not existing state values
* (Apollon77) Sentry added for crash reporting with js-controller 3.x+

## 2.1.4 (2020-06-20)
* (Apollon77) websocket does not have setTimeout method
* (NorbGH) prevented messageID overflow

## 2.1.3 (2020- 05-17)
* (bluefox) Caught some errors

## 2.1.2 (2020-03-02)
* (foxriver76) removed usage of getMessage
* (mbecker) send states as an object in client mode

## 2.1.1 (2019-07-27)
* (bluefox) Added an option to overwrite the client "clean session" settings

## 2.1.0 (2019-05-02)
* (Zefau) Added an option to send the message using messagebox
* (Zefau) Fixed error with logging on `pubrec`

## 2.0.6 (2019-01-16)
* (SchumyHao) Added Chinese support

## 2.0.5 (2019-01-12)
* (simatec) Support for Compact mode

## 2.0.4 (2018-12-01)
* (Apollon77) Subscribe to topics after connect

## 2.0.3 (2018-08-11)
* (bluefox) Prefix in the server was corrected

## 2.0.2 (2018-08-09)
* (bluefox) Behavior of "set" topics was changed

## 2.0.1 (2018-07-06)
* (bluefox) Double prefix by the client was fixed

## 2.0.0 (2018-03-05)
* (bluefox) broke node.js 4 support
* (bluefox) removed mqtt-stream-server
* (bluefox) partial mqtt5 support

## 1.5.0 (2018-03-05)
* (bluefox) The patch for wifi-iot removed
* (bluefox) the mqtt library updated
* (bluefox) implement QoS>0

## 1.4.2 (2018-01-30)
* (bluefox) Admin3 settings was corrected

## 1.4.1 (2018-01-13)
* (bluefox) Converted error is caught
* (bluefox) Ready for admin3

## 1.3.3 (2017-10-15)
* (bluefox) Fixed sending of QOS=2 if server

## 1.3.2 (2017-02-08)
* (bluefox) Fixed convert of UTF8 payloads
* (bluefox) optional fix for a chunking problem

## 1.3.1 (2017-02-02)
* (bluefox) Updated mqtt packages
* (bluefox) added Interval before send topics by connection and send interval settings
* (bluefox) reorganise configuration dialog

## 1.3.0 (2017-01-07)
* (bluefox) Updated mqtt packages
* (bluefox) configurable client ID

## 1.2.5 (2016-11-24)
* (bluefox) Fixed server publishing

## 1.2.4 (2016-11-13)
* (bluefox) additional debug output

## 1.2.1 (2016-11-06)
* (bluefox) fixed the publish on start

## 1.2.0 (2016-09-27)
* (bluefox) implementation of LWT for server
* (bluefox) updated mqtt package version

## 1.1.2 (2016-09-13)
* (bluefox) fixed authentication in server

## 1.1.1 (2016-09-12)
* (bluefox) do not parse JSON states, that do not have the attribute `val` to support other systems

## 1.1.0 (2016-07-23)
* (bluefox) added new setting: Use different topic names for a set and get

## 1.0.4 (2016-07-19)
* (bluefox) converted values like `+58,890` into numbers too

## 1.0.3 (2016-05-14)
* (cdjm) changed client protocolID

## 1.0.2 (2016-04-26)
* (bluefox) updated mqtt module

## 1.0.1 (2016-04-25)
* (bluefox) Fixed translations in admin

## 1.0.0 (2016-04-22)
* (bluefox) Fixed error with direct publish in server

## 0.5.0 (2016-03-15)
* (bluefox) fixed web sockets
* (bluefox) fixed SSL

## 0.4.2 (2016-02-10)
* (bluefox) created the object `info.connection`
* (bluefox) added reconnection tests

## 0.4.1 (2016-02-04)
* (bluefox) fixed error with states creation

## 0.4.0 (2016-01-27)
* (bluefox) added tests
* (bluefox) client and server run

## 0.3.1 (2016-01-14)
* (bluefox) changed creation of states by client

## 0.3.0 (2016-01-13)
* (bluefox) try to fix event emitter

## 0.2.15 (2015-11-23)
* (Pmant) fixed publish on subscribing

## 0.2.14 (2015-11-21)
* (bluefox) fixed error with wrong variable names

## 0.2.13 (2015-11-20)
* (Pmant) fixed error with wrong variable name

## 0.2.12 (2015-11-14)
* (Pmant) send last known value on subscription (server)

## 0.2.11 (2015-10-17)
* (bluefox) set maximal length of topic name
* (bluefox) converted `true` and `false` to boolean values

## 0.2.10 (2015-09-16)
* (bluefox) protected against empty topics

## 0.2.8 (2015-05-17)
* (bluefox) do not ty to parse JSON objects

## 0.2.7 (2015-05-16)
* (bluefox) fixed test button

## 0.2.6 (2015-05-16)
* (bluefox) fixed names if from mqtt adapter

## 0.2.5 (2015-05-15)
* (bluefox) subscribe to all states if no mask defined

## 0.2.4 (2015-05-14)
* (bluefox) added state `clients` to server with the list of clients

## 0.2.3 (2015-05-14)
* (bluefox) fixed some errors

## 0.2.2 (2015-05-13)
* (bluefox) fixed some errors with sendOnStart and fix flag sendAckToo

## 0.2.0 (2015-05-13)
* (bluefox) translations and rename config sendNoAck=>sendAckToo
* (bluefox) lets create server not only on localhost

## 0.1.8 (2015-05-13)
* (bluefox) fixed topic names in server mode
* (bluefox) implemented subscribe
* (bluefox) update mqtt package

## 0.1.7 (2015-03-24)
* (bluefox) created objects if new state received
* (bluefox) updated mqtt library

## 0.1.6 (2015-03-04)
* (bluefox) just update index.html

## 0.1.5 (2015-01-02)
* (bluefox) fix error if state deleted

## 0.1.4 (2015-01-02)
* (bluefox) support for npm install

## 0.1.2 (2014-11-28)
* (bluefox) support for npm install

## 0.1.1 (2014-11-22)
* (bluefox) support for new naming concept

## 0.1.0 (2014-10-23)
* (bluefox) Updated readme
* (bluefox) Support of authentication for server and client
* (bluefox) Support of prefix for own topics

## 0.0.2 (2014-10-19)
* (bluefox) support of server (actual no authentication)

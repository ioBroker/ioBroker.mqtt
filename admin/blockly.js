// GENERATED FILE - do not edit.
// Source: src-blockly/blockly.ts - rebuild with `npm run build:blockly`.
"use strict";
(() => {
  // src-blockly/helpers.ts
  var Blockly = window.Blockly;
  function instanceOptions() {
    const options = [];
    const instances = window.main?.instances;
    if (instances) {
      for (let i = 0; i < instances.length; i++) {
        const m = /^system\.adapter\.mqtt\.(\d+)$/.exec(instances[i]);
        if (m) {
          options.push([`mqtt.${parseInt(m[1], 10)}`, `.${parseInt(m[1], 10)}`]);
        }
      }
    }
    if (!options.length) {
      for (let n = 0; n <= 4; n++) {
        options.push([`mqtt.${n}`, `.${n}`]);
      }
    }
    options.unshift([Blockly.Translate("mqtt_anyInstance"), ""]);
    return options;
  }
  function registerGenerator(type, generator) {
    if (Blockly.JavaScript.forBlock) {
      Blockly.JavaScript.forBlock[type] = generator;
    } else {
      Blockly.JavaScript[type] = generator;
    }
  }

  // src-blockly/blocks/sendMessage.ts
  var Blockly2 = window.Blockly;
  function installSendMessage() {
    Blockly2.Sendto.blocks.mqtt_sendmessage = `<block type="mqtt_sendmessage">
  <field name="INSTANCE"></field>
  <field name="RETAIN">FALSE</field>
  <value name="TOPIC">
    <shadow type="text">
      <field name="TEXT">your/topic/here</field>
    </shadow>
  </value>
  <value name="MESSAGE">
    <shadow type="text">
      <field name="TEXT">your message</field>
    </shadow>
  </value>
</block>`;
    Blockly2.Blocks.mqtt_sendmessage = {
      init: function() {
        this.appendDummyInput("INSTANCE").appendField(Blockly2.Translate("mqtt_sendmessage")).appendField(new Blockly2.FieldDropdown(instanceOptions()), "INSTANCE");
        this.appendValueInput("TOPIC").appendField(Blockly2.Translate("mqtt_topic"));
        this.appendValueInput("MESSAGE").appendField(Blockly2.Translate("mqtt_message"));
        this.appendDummyInput("RETAIN").appendField(Blockly2.Translate("mqtt_retain")).appendField(new Blockly2.FieldCheckbox("FALSE"), "RETAIN");
        this.setInputsInline(false);
        this.setPreviousStatement(true, null);
        this.setNextStatement(true, null);
        this.setColour(Blockly2.Sendto.HUE);
        this.setTooltip(Blockly2.Translate("mqtt_tooltip"));
        this.setHelpUrl(Blockly2.Translate("mqtt_help"));
      }
    };
    registerGenerator("mqtt_sendmessage", (block) => {
      const instance = block.getFieldValue("INSTANCE");
      const topic = Blockly2.JavaScript.valueToCode(block, "TOPIC", Blockly2.JavaScript.ORDER_ATOMIC);
      const message = Blockly2.JavaScript.valueToCode(block, "MESSAGE", Blockly2.JavaScript.ORDER_ATOMIC);
      const field = block.getFieldValue("RETAIN");
      const retain = field === true || field === "TRUE" || field === "true";
      return `sendTo('mqtt${instance}', 'sendMessage2Client', { topic: ${topic}, message: ${message}, retain: ${retain} });
`;
    });
  }

  // src-blockly/i18n/de.json
  var de_default = {
    mqtt_anyInstance: "Alle Instanzen",
    mqtt_message: "Nachricht",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "MQTT-Nachricht",
    mqtt_tooltip: "Veröffentlicht eine Nachricht auf einem frei wählbaren Topic",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/en.json
  var en_default = {
    mqtt_anyInstance: "All instances",
    mqtt_message: "Message",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "MQTT Message",
    mqtt_tooltip: "Publishes a message on a freely chosen topic",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/es.json
  var es_default = {
    mqtt_anyInstance: "Todas las instancias",
    mqtt_message: "Mensaje",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Mensaje MQTT",
    mqtt_tooltip: "Publica un mensaje en un topic elegido libremente",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/fr.json
  var fr_default = {
    mqtt_anyInstance: "Toutes les instances",
    mqtt_message: "Message",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Message MQTT",
    mqtt_tooltip: "Publie un message sur un topic choisi librement",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/it.json
  var it_default = {
    mqtt_anyInstance: "Tutte le istanze",
    mqtt_message: "Messaggio",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Messaggio MQTT",
    mqtt_tooltip: "Pubblica un messaggio su un topic a scelta",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/nl.json
  var nl_default = {
    mqtt_anyInstance: "Alle instanties",
    mqtt_message: "Bericht",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "MQTT-bericht",
    mqtt_tooltip: "Publiceert een bericht op een vrij te kiezen topic",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/pl.json
  var pl_default = {
    mqtt_anyInstance: "Wszystkie instancje",
    mqtt_message: "Wiadomość",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Wiadomość MQTT",
    mqtt_tooltip: "Publikuje wiadomość w dowolnie wybranym topiku",
    mqtt_topic: "Topik"
  };

  // src-blockly/i18n/pt.json
  var pt_default = {
    mqtt_anyInstance: "Todas as instâncias",
    mqtt_message: "Mensagem",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Mensagem MQTT",
    mqtt_tooltip: "Publica uma mensagem em um topic escolhido livremente",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/ru.json
  var ru_default = {
    mqtt_anyInstance: "Все экземпляры",
    mqtt_message: "Сообщение",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Сообщение MQTT",
    mqtt_tooltip: "Публикует сообщение в произвольный Topic",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/uk.json
  var uk_default = {
    mqtt_anyInstance: "Усі екземпляри",
    mqtt_message: "Повідомлення",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "Повідомлення MQTT",
    mqtt_tooltip: "Публікує повідомлення в довільно вибраний Topic",
    mqtt_topic: "Topic"
  };

  // src-blockly/i18n/zh-cn.json
  var zh_cn_default = {
    mqtt_anyInstance: "所有实例",
    mqtt_message: "消息",
    mqtt_retain: "Retain",
    mqtt_sendmessage: "MQTT 消息",
    mqtt_tooltip: "在自由选择的 Topic 上发布消息",
    mqtt_topic: "Topic"
  };

  // src-blockly/words.ts
  var Blockly3 = window.Blockly;
  var LANGUAGES = {
    de: de_default,
    en: en_default,
    es: es_default,
    fr: fr_default,
    it: it_default,
    nl: nl_default,
    pl: pl_default,
    pt: pt_default,
    ru: ru_default,
    uk: uk_default,
    "zh-cn": zh_cn_default
  };
  var DOCS = "https://github.com/ioBroker/ioBroker.mqtt/blob/master/docs";
  function installWords() {
    Blockly3.Translate || (Blockly3.Translate = function(word, lang) {
      lang || (lang = window.systemLang);
      const entry = Blockly3.Words?.[word];
      return entry ? entry[lang || "en"] || entry.en : word;
    });
    const words = {};
    for (const [lang, texts] of Object.entries(LANGUAGES)) {
      for (const [word, text] of Object.entries(texts)) {
        if (text) {
          (words[word] || (words[word] = {}))[lang] = text;
        }
      }
    }
    Object.assign(Blockly3.Words, words);
    Blockly3.Words.mqtt_help = {
      en: `${DOCS}/en/README.md`,
      de: `${DOCS}/de/README.md`
    };
  }

  // src-blockly/blockly.ts
  installWords();
  installSendMessage();
})();

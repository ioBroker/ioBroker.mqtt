/**
 * What the adapter reports to the system health of admin 8.4 (message `getHealth`,
 * `common.supportedMessages.health`): only what the adapter knows itself. A finding is a condition, not an
 * event: it is reported as long as it is true, and admin drops it when it is no longer reported.
 */

type Languages = 'en' | 'de' | 'ru' | 'pt' | 'nl' | 'fr' | 'it' | 'es' | 'pl' | 'uk' | 'zh-cn';
type Texts = Record<Languages, string>;

/** One finding, as admin wants it */
export interface HealthFinding {
    check: string;
    severity: 'error' | 'warning' | 'info';
    lens?: 'running' | 'config' | 'devices' | 'security' | 'recovery' | 'tidy';
    subject?: string;
    title: Texts;
    message: Texts;
    link?: string;
}

/**
 * Client mode: why the broker did not accept the last connection.
 * `login` - wrong user or password, `certificate` - the certificate of the broker is not trusted,
 * `clientCertificate` - the broker wants a client certificate or refuses the one of the adapter
 */
export type BrokerProblem = 'login' | 'certificate' | 'clientCertificate';

/** Server mode: a client whose login was refused, the last time */
export interface RejectedLogin {
    ip: string;
    time: number;
}

/** What the adapter knows, see {@link healthFindings} */
export interface HealthInput {
    /** Client mode: the broker, e.g. `192.168.1.5` */
    broker?: string;
    /** Client mode: why the broker did not accept the last connection, `null` once connected */
    brokerProblem: BrokerProblem | null;
    /** Server mode: clients whose login was refused, by client id */
    rejectedLogins: Record<string, RejectedLogin>;
}

/**
 * A client refused within this time still tries: MQTT clients connect again every few seconds or minutes.
 * A client that stopped trying is no longer reported.
 */
export const REJECTED_FOR = 10 * 60_000;

const LANGUAGES: Languages[] = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

const TEXTS: Record<string, Texts> = {
    brokerRefusedLoginTitle: {
        en: 'Logins that are rejected',
        de: 'Abgelehnte Anmeldungen',
        ru: 'Отклонённые входы',
        pt: 'Logins rejeitados',
        nl: 'Geweigerde aanmeldingen',
        fr: 'Connexions refusées',
        it: 'Accessi rifiutati',
        es: 'Inicios de sesión rechazados',
        pl: 'Odrzucone logowania',
        uk: 'Відхилені входи',
        'zh-cn': '被拒绝的登录',
    },
    login: {
        en: 'The MQTT broker %s refuses the user or the password of the mqtt adapter',
        de: 'Der MQTT-Broker %s lehnt den Benutzer oder das Passwort des mqtt-Adapters ab',
        ru: 'MQTT-брокер %s отклоняет пользователя или пароль адаптера mqtt',
        pt: 'O broker MQTT %s recusa o utilizador ou a palavra-passe do adaptador mqtt',
        nl: 'De MQTT-broker %s weigert de gebruiker of het wachtwoord van de mqtt-adapter',
        fr: "Le broker MQTT %s refuse l'utilisateur ou le mot de passe de l'adaptateur mqtt",
        it: "Il broker MQTT %s rifiuta l'utente o la password dell'adattatore mqtt",
        es: 'El broker MQTT %s rechaza el usuario o la contraseña del adaptador mqtt',
        pl: 'Broker MQTT %s odrzuca użytkownika lub hasło adaptera mqtt',
        uk: 'MQTT-брокер %s відхиляє користувача або пароль адаптера mqtt',
        'zh-cn': 'MQTT 代理 %s 拒绝了 mqtt 适配器的用户名或密码',
    },
    brokerCertificateTitle: {
        en: 'Certificates that are not accepted',
        de: 'Nicht akzeptierte Zertifikate',
        ru: 'Непринятые сертификаты',
        pt: 'Certificados não aceites',
        nl: 'Niet geaccepteerde certificaten',
        fr: 'Certificats non acceptés',
        it: 'Certificati non accettati',
        es: 'Certificados no aceptados',
        pl: 'Nieakceptowane certyfikaty',
        uk: 'Неприйняті сертифікати',
        'zh-cn': '未被接受的证书',
    },
    certificate: {
        en: 'The mqtt adapter does not trust the certificate of the MQTT broker %s: for a self-signed certificate enter its root certificate, or switch off "Reject unauthorized servers"',
        de: 'Der mqtt-Adapter vertraut dem Zertifikat des MQTT-Brokers %s nicht: bei einem selbst signierten Zertifikat dessen Stammzertifikat eintragen oder "Nicht autorisierte Server ablehnen" ausschalten',
        ru: 'Адаптер mqtt не доверяет сертификату MQTT-брокера %s: для самоподписанного сертификата укажите его корневой сертификат или отключите «Отклонить неавторизованные серверы»',
        pt: 'O adaptador mqtt não confia no certificado do broker MQTT %s: para um certificado autoassinado indique o seu certificado raiz ou desative "Rejeitar servidores não autorizados"',
        nl: 'De mqtt-adapter vertrouwt het certificaat van de MQTT-broker %s niet: vul bij een zelfondertekend certificaat het basiscertificaat in of schakel "Ongeautoriseerde servers weigeren" uit',
        fr: "L'adaptateur mqtt ne fait pas confiance au certificat du broker MQTT %s : pour un certificat auto-signé, indiquez son certificat racine ou désactivez « Rejeter les serveurs non autorisés »",
        it: 'L\'adattatore mqtt non si fida del certificato del broker MQTT %s: per un certificato autofirmato inserisci il suo certificato radice oppure disattiva "Rifiuta server non autorizzati"',
        es: 'El adaptador mqtt no confía en el certificado del broker MQTT %s: para un certificado autofirmado indique su certificado raíz o desactive "Rechazar servidores no autorizados"',
        pl: 'Adapter mqtt nie ufa certyfikatowi brokera MQTT %s: dla certyfikatu z podpisem własnym podaj jego certyfikat główny lub wyłącz „Odrzuć nieautoryzowane serwery”',
        uk: 'Адаптер mqtt не довіряє сертифікату MQTT-брокера %s: для самопідписаного сертифіката вкажіть його кореневий сертифікат або вимкніть «Відхиляти неавторизовані сервери»',
        'zh-cn': 'mqtt 适配器不信任 MQTT 代理 %s 的证书：如为自签名证书，请填写其根证书，或关闭“拒绝未经授权的服务器”',
    },
    clientCertificate: {
        en: 'The MQTT broker %s requires a client certificate or refuses the one of the mqtt adapter',
        de: 'Der MQTT-Broker %s verlangt ein Client-Zertifikat oder lehnt das des mqtt-Adapters ab',
        ru: 'MQTT-брокер %s требует клиентский сертификат или отклоняет сертификат адаптера mqtt',
        pt: 'O broker MQTT %s exige um certificado de cliente ou recusa o do adaptador mqtt',
        nl: 'De MQTT-broker %s vereist een clientcertificaat of weigert dat van de mqtt-adapter',
        fr: "Le broker MQTT %s exige un certificat client ou refuse celui de l'adaptateur mqtt",
        it: "Il broker MQTT %s richiede un certificato client o rifiuta quello dell'adattatore mqtt",
        es: 'El broker MQTT %s exige un certificado de cliente o rechaza el del adaptador mqtt',
        pl: 'Broker MQTT %s wymaga certyfikatu klienta lub odrzuca certyfikat adaptera mqtt',
        uk: 'MQTT-брокер %s вимагає клієнтський сертифікат або відхиляє сертифікат адаптера mqtt',
        'zh-cn': 'MQTT 代理 %s 要求客户端证书，或拒绝了 mqtt 适配器的证书',
    },
    clientLoginRejectedTitle: {
        en: 'MQTT clients with a wrong login',
        de: 'MQTT-Clients mit falscher Anmeldung',
        ru: 'MQTT-клиенты с неверным входом',
        pt: 'Clientes MQTT com login incorreto',
        nl: 'MQTT-clients met een verkeerde aanmelding',
        fr: 'Clients MQTT avec une connexion incorrecte',
        it: 'Client MQTT con accesso errato',
        es: 'Clientes MQTT con un inicio de sesión incorrecto',
        pl: 'Klienci MQTT z błędnym logowaniem',
        uk: 'MQTT-клієнти з неправильним входом',
        'zh-cn': '登录信息错误的 MQTT 客户端',
    },
    clientLoginRejected: {
        en: 'The broker of the mqtt adapter refuses the client "%s" (%s): wrong user or password',
        de: 'Der Broker des mqtt-Adapters weist den Client "%s" (%s) ab: falscher Benutzer oder falsches Passwort',
        ru: 'Брокер адаптера mqtt отклоняет клиента "%s" (%s): неверный пользователь или пароль',
        pt: 'O broker do adaptador mqtt recusa o cliente "%s" (%s): utilizador ou palavra-passe incorretos',
        nl: 'De broker van de mqtt-adapter weigert de client "%s" (%s): verkeerde gebruiker of verkeerd wachtwoord',
        fr: 'Le broker de l\'adaptateur mqtt refuse le client "%s" (%s) : utilisateur ou mot de passe incorrect',
        it: 'Il broker dell\'adattatore mqtt rifiuta il client "%s" (%s): utente o password errati',
        es: 'El broker del adaptador mqtt rechaza el cliente "%s" (%s): usuario o contraseña incorrectos',
        pl: 'Broker adaptera mqtt odrzuca klienta "%s" (%s): błędny użytkownik lub hasło',
        uk: 'Брокер адаптера mqtt відхиляє клієнта "%s" (%s): неправильний користувач або пароль',
        'zh-cn': 'mqtt 适配器的代理拒绝了客户端 "%s" (%s)：用户名或密码错误',
    },
};

/**
 * A text in all languages, with `%s` replaced by the values in their order
 *
 * @param texts the text in all languages
 * @param values what replaces `%s`
 */
function fill(texts: Texts, ...values: string[]): Texts {
    const result = {} as Texts;
    for (const lang of LANGUAGES) {
        let i = 0;
        result[lang] = texts[lang].replace(/%s/g, () => values[i++] ?? '');
    }
    return result;
}

/**
 * Server mode: remembers how the login of a client ended. A refused client is reported for a while, a client
 * that logs in is no longer reported.
 *
 * @param rejected the refused clients, by client id; changed here
 * @param clientId the client id, or the address of the client if the broker assigned the id
 * @param ip the address of the client
 * @param accepted the login was accepted
 * @param now the current time, in ms
 */
export function trackLogin(
    rejected: Record<string, RejectedLogin>,
    clientId: string,
    ip: string,
    accepted: boolean,
    now: number = Date.now(),
): void {
    for (const id of Object.keys(rejected)) {
        if (now - rejected[id].time > REJECTED_FOR) {
            delete rejected[id];
        }
    }
    if (!clientId) {
        return;
    }
    if (accepted) {
        delete rejected[clientId];
    } else {
        rejected[clientId] = { ip, time: now };
    }
}

/**
 * The findings of the adapter now
 *
 * @param input what the adapter knows
 * @param now the current time, in ms
 */
export function healthFindings(input: HealthInput, now: number = Date.now()): HealthFinding[] {
    const findings: HealthFinding[] = [];
    const broker = input.broker || '';
    // the settings of the instance: admin links there without a link
    if (input.brokerProblem === 'login') {
        findings.push({
            check: 'brokerRefusedLogin',
            severity: 'error',
            lens: 'config',
            title: TEXTS.brokerRefusedLoginTitle,
            message: fill(TEXTS.login, broker),
        });
    } else if (input.brokerProblem) {
        findings.push({
            check: 'brokerCertificate',
            severity: 'error',
            lens: 'config',
            title: TEXTS.brokerCertificateTitle,
            message: fill(TEXTS[input.brokerProblem], broker),
        });
    }
    for (const [clientId, rejection] of Object.entries(input.rejectedLogins)) {
        if (now - rejection.time > REJECTED_FOR) {
            continue;
        }
        findings.push({
            check: 'clientLoginRejected',
            severity: 'warning',
            lens: 'security',
            subject: clientId,
            title: TEXTS.clientLoginRejectedTitle,
            message: fill(TEXTS.clientLoginRejected, clientId, rejection.ip),
        });
    }
    return findings;
}

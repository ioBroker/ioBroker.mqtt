export interface AdapterConfig {
    prefix?: string;
    sendInterval?: number;
    publishOnSubscribe?: boolean | 'all' | 'retained' | 'none';
    sendOnStartInterval?: number | boolean;
    defaultQoS?: 0 | 1 | 2;
    extraSet?: boolean;
    debug?: boolean;
    onchange?: boolean;
    port?: number;
    ssl?: boolean;
    webSocket?: boolean;
    certificates?: { cert: string; key: string; ca?: string | string[] } | null;
    rejectUnauthorized?: boolean;
    certPublic?: string;
    // Additional fields consumed by the adapter-under-test (MQTTClient / MQTTServer)
    url?: string;
    connectTimeout?: number;
    clientId?: string;
    retransmitInterval?: number;
    retransmitCount?: number;
    ignoreNewObjects?: boolean;
    ignoredTopics?: string;
    binaryTopics?: string;
    publishAllOnStart?: boolean;
    protocolVersion?: 3 | 4 | 5;
    user?: string;
    pass?: string;
    maxTopicLength?: number;
    doNotCreateClientObjects?: boolean;
    removeClientsAfterDays?: number;
    reconnectPeriod?: number;
    noSubscriptions?: boolean;
    noRetain?: boolean;
    patterns?: string;
    persistent?: boolean;
}

export default class AdapterSimulator {
    namespace: string;
    config: AdapterConfig;
    /** Same expression as js-controller's `adapter.FORBIDDEN_CHARS` */
    readonly FORBIDDEN_CHARS = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;
    log: {
        debug: (text: string) => void;
        info: (text: string) => void;
        warn: (text: string) => void;
        error: (text: string) => void;
    };

    #objects: Record<string, ioBroker.Object> = Object.create(null);
    #states: Record<string, ioBroker.State> = Object.create(null);
    #files: Record<string, Buffer> = Object.create(null);

    constructor(config?: AdapterConfig) {
        this.namespace = 'mqtt.0';

        this.config = {
            prefix: '',
            sendInterval: 100,
            publishOnSubscribe: false,
            sendOnStartInterval: false,
            defaultQoS: 1,
            extraSet: false,
            debug: true,
            onchange: false,
            port: 1883,
            ssl: false,
            webSocket: false,
            certificates: null,
            ...(config || {}),
        };

        this.log = {
            debug: (text: string) => console.log(`[${new Date().toISOString()} ${text}`),
            info: (text: string) => console.log(`[${new Date().toISOString()} ${text}`),
            warn: (text: string) => console.warn(`[${new Date().toISOString()} ${text}`),
            error: (text: string) => console.error(`[${new Date().toISOString()} ${text}`),
        };
    }

    setState(
        id: string,
        state: ioBroker.State | ioBroker.StateValue,
        ack?: boolean | ioBroker.SetStateCallback,
        cb?: ioBroker.SetStateCallback,
    ): void {
        if (!id.startsWith(`${this.namespace}.`)) {
            id = `${this.namespace}.${id}`;
        }

        return this.setForeignState(id, state, ack, cb);
    }

    setForeignState(
        id: string,
        state: ioBroker.State | ioBroker.StateValue,
        ack?: boolean | ioBroker.SetStateCallback,
        cb?: ioBroker.SetStateCallback,
    ): void {
        if (typeof ack === 'function') {
            cb = ack;
            ack = undefined;
        }

        let stateObj: ioBroker.State;
        if (typeof state !== 'object') {
            stateObj = { val: state, ack: ack || false } as ioBroker.State;
        } else {
            stateObj = state as ioBroker.State;
        }
        stateObj.ts = Date.now();
        stateObj.ack = !!stateObj.ack;

        this.#states[id] = stateObj;
        cb?.(null);
    }

    getState(id: string, cb?: ioBroker.GetStateCallback): void {
        if (!id.startsWith(`${this.namespace}.`)) {
            id = `${this.namespace}.${id}`;
        }

        return this.getForeignState(id, cb);
    }

    getForeignState(id: string, cb?: ioBroker.GetStateCallback): void {
        cb?.(null, this.#states[id]);
    }

    getStatesAsync(pattern: string): Promise<Record<string, ioBroker.State>> {
        if (!pattern.startsWith(`${this.namespace}.`)) {
            pattern = `${this.namespace}.${pattern}`;
        }

        if (pattern.endsWith('*')) {
            pattern = pattern.substring(0, pattern.length - 1);
        }

        return new Promise(resolve => {
            const result: Record<string, ioBroker.State> = {};
            for (const id in this.#states) {
                if (id.startsWith(pattern)) {
                    result[id] = this.#states[id];
                }
            }
            resolve(result);
        });
    }

    getStateAsync(id: string): Promise<ioBroker.State | null | undefined> {
        return new Promise((resolve, reject) =>
            this.getState(id, (err, state) => (err ? reject(err) : resolve(state))),
        );
    }

    setStateAsync(id: string, val: ioBroker.State | ioBroker.StateValue, ack?: boolean): Promise<string | undefined> {
        return new Promise((resolve, reject) =>
            this.setState(id, val, ack, (err, stateId) => (err ? reject(err) : resolve(stateId))),
        );
    }

    getForeignStateAsync(id: string): Promise<ioBroker.State | null | undefined> {
        return new Promise((resolve, reject) =>
            this.getForeignState(id, (err, state) => (err ? reject(err) : resolve(state))),
        );
    }

    setForeignStateAsync(id: string, state: ioBroker.State | ioBroker.StateValue, ack?: boolean): Promise<void> {
        return new Promise((resolve, reject) =>
            this.setForeignState(id, state, ack, err => (err ? reject(err) : resolve())),
        );
    }

    getObject(id: string, cb?: ioBroker.GetObjectCallback): void {
        if (!id.startsWith(`${this.namespace}.`)) {
            id = `${this.namespace}.${id}`;
        }

        return this.getForeignObject(id, cb);
    }

    delForeignObjectAsync(id: string): Promise<void> {
        // like js-controller: the state of a deleted state object goes with it
        this.deleteObject(id);
        return Promise.resolve();
    }

    extendForeignObjectAsync(id: string, obj: Partial<ioBroker.Object>): Promise<{ id: string }> {
        const existing = (this.#objects[id] || {}) as any;
        this.#objects[id] = {
            ...existing,
            ...obj,
            common: { ...existing.common, ...(obj as any).common },
            native: { ...existing.native, ...(obj as any).native },
            _id: id,
        } as ioBroker.Object;
        return Promise.resolve({ id });
    }

    setObject(id: string, obj: ioBroker.SettableObject, cb?: ioBroker.SetObjectCallback): void {
        if (!id.startsWith(`${this.namespace}.`)) {
            id = `${this.namespace}.${id}`;
        }

        return this.setForeignObject(id, obj, cb);
    }

    setObjectAsync(id: string, obj: ioBroker.SettableObject): Promise<{ id: string } | undefined> {
        return new Promise(resolve => this.setObject(id, obj, (err, resObj) => resolve(resObj)));
    }

    extendObjectAsync(id: string, obj: Partial<ioBroker.Object>): Promise<{ id: string }> {
        if (!id.startsWith(`${this.namespace}.`)) {
            id = `${this.namespace}.${id}`;
        }
        // like js-controller: undefined values are not stored
        return this.extendForeignObjectAsync(id, JSON.parse(JSON.stringify(obj)));
    }

    extendObject(id: string, obj: Partial<ioBroker.Object>, cb?: ioBroker.SetObjectCallback): void {
        void this.extendObjectAsync(id, obj).then(res => cb?.(null, res));
    }

    getForeignObject(id: string, cb?: ioBroker.GetObjectCallback): void {
        cb?.(null, this.#objects[id]);
    }

    getForeignObjectAsync(id: string): Promise<ioBroker.Object | null | undefined> {
        return new Promise(resolve => this.getForeignObject(id, (err, obj) => resolve(obj)));
    }

    getForeignObjectsAsync(pattern: string, type?: string): Promise<Record<string, ioBroker.Object>> {
        const prefix = pattern.endsWith('*') ? pattern.substring(0, pattern.length - 1) : pattern;
        const result: Record<string, ioBroker.Object> = {};
        for (const id in this.#objects) {
            if (
                (pattern.endsWith('*') ? id.startsWith(prefix) : id === prefix) &&
                (!type || this.#objects[id].type === type)
            ) {
                result[id] = this.#objects[id];
            }
        }
        return Promise.resolve(result);
    }

    getObjectAsync(id: string): Promise<ioBroker.Object | null | undefined> {
        return new Promise(resolve => this.getObject(id, (err, obj) => resolve(obj)));
    }

    setForeignObject(id: string, obj: ioBroker.SettableObject, cb?: ioBroker.SetObjectCallback): void {
        const stored = JSON.parse(JSON.stringify(obj)) as ioBroker.Object;
        stored._id = id;
        this.#objects[id] = stored;
        cb?.();
    }

    setForeignObjectAsync(id: string, obj: ioBroker.SettableObject): Promise<void> {
        return new Promise(resolve => this.setForeignObject(id, obj, () => resolve()));
    }

    writeFileAsync(adapterName: string, path: string, data: Buffer | string): Promise<void> {
        this.#files[`${adapterName}/${path}`] = Buffer.isBuffer(data) ? data : Buffer.from(data);
        return Promise.resolve();
    }

    readFileAsync(adapterName: string, path: string): Promise<{ file: Buffer | string; mimeType?: string }> {
        const data = this.#files[`${adapterName}/${path}`];
        if (data === undefined) {
            return Promise.reject(new Error(`File not found: ${adapterName}/${path}`));
        }
        return Promise.resolve({ file: data, mimeType: 'application/octet-stream' });
    }

    /** Test helper: returns the raw bytes stored for a file (or undefined). */
    getStoredFile(adapterName: string, path: string): Buffer | undefined {
        return this.#files[`${adapterName}/${path}`];
    }

    /** Test helper: deletes an object together with its state, like js-controller does */
    deleteObject(id: string): void {
        delete this.#objects[id];
        delete this.#states[id];
    }

    clearAll(): void {
        this.#objects = Object.create(null);
        this.#states = Object.create(null);
        this.#files = Object.create(null);
    }

    setTimeout(func: (...args: any[]) => void, time: number, ...args: any[]): NodeJS.Timeout {
        return setTimeout(func, time, ...args);
    }

    clearTimeout(timer: NodeJS.Timeout): void {
        clearTimeout(timer);
    }

    setInterval(func: (...args: any[]) => void, time: number, ...args: any[]): NodeJS.Timeout {
        return setInterval(func, time, ...args);
    }

    clearInterval(timer: NodeJS.Timeout): void {
        clearInterval(timer);
    }
}

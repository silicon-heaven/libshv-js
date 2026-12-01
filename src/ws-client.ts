import {minimatch} from 'minimatch';
import {accessLevelFromAccessString} from './access.js';
import {
    ChainPackReader,
    CHAINPACK_PROTOCOL_TYPE,
    ChainPackWriter,
    toChainPack,
} from './chainpack.js';
import {
    CponWriter,
    OneLiners,
    type CponReader,
    CPON_PROTOCOL_TYPE,
    toCpon,
} from './cpon.js';
import {PackContext} from './cpcontext.js';
import {
    ERROR_MESSAGE,
    ErrorCode,
    ERROR_CODE,
    type RpcMessage,
    isSignal,
    isRequest,
    type RpcRequest,
    isResponse,
    ERROR_DATA,
    type ErrorMap,
    RPC_MESSAGE_METHOD,
    RPC_MESSAGE_SHV_PATH,
    RPC_MESSAGE_REQUEST_ID,
    RPC_MESSAGE_PARAMS,
    RPC_MESSAGE_ERROR,
    RPC_MESSAGE_RESULT,
    RPC_MESSAGE_CALLER_IDS,
    type RpcResponseValue,
    RPC_MESSAGE_DELAY,
    RPC_MESSAGE_ABORT,
    type RpcSignal,
    type RpcResponse,
    RPC_MESSAGE_ACCESS_LEVEL,
    RPC_MESSAGE_USER_ID,
} from './rpcmessage.js';
import {
    type RpcValue,
    type Null,
    type Int,
    type IMap,
    type ShvMap,
    makeMap,
    makeIMap,
    RpcValueWithMetaData,
    makeMetaMap,
    Double,
} from './rpcvalue.js';
import {resolveRI, type RIGetter} from './utils.js';

const maxLogBytes = 8 * 1024;
const logLimitReached = new RangeError('CPON log limit reached');
const requestAborted = Symbol('requestAborted');

class LogPackContext extends PackContext {
    override putByte(byte: number) {
        if (this.length === maxLogBytes) {
            throw logLimitReached;
        }

        super.putByte(byte);
    }
}

export const formatRpcMessageForLog = (message: RpcMessage, datagramBytes: number, direction: 'received' | 'sent') => {
    const writer = new CponWriter(undefined, OneLiners.No, new LogPackContext());
    const decoder = new TextDecoder();
    try {
        writer.write(message);
    } catch (error) {
        if (error !== logLimitReached) {
            throw error;
        }

        const prefix = decoder.decode(writer.ctx.buffer(), {stream: true});
        const bytesPerMiB = 1024 ** 2;
        const size = datagramBytes < bytesPerMiB ? `${datagramBytes} B` : `${(datagramBytes / bytesPerMiB).toFixed(1)} MiB`;
        return `${prefix}… [truncated; ${size} ${direction}]`;
    }

    return decoder.decode(writer.ctx.buffer());
};

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_PING_INTERVAL = 30 * 1000;

const defaultParseMessage = (rpcVal: RpcValue): RpcMessage => {
    // Assume rpcVal is a valid RpcMessage - no runtime validation
    const rpcMsg = rpcVal as RpcMessage;
    return rpcMsg;
};

const dataToRpcValue = (buff: ArrayBuffer) => {
    const rd: ChainPackReader | CponReader = new ChainPackReader(buff);
    rd.readUIntData();
    const proto = rd.ctx.getByte();
    switch (proto) {
        case CHAINPACK_PROTOCOL_TYPE:
            break;
        case CPON_PROTOCOL_TYPE:
            throw new Error('CPON protocol type is not supported anymore');
        default:
            throw new Error(`Unsupported protocol type ${proto}`);
    }

    const rpcVal = rd.read();
    return rpcVal;
};

type SubscriptionCallback = (path: string, signal: string, param?: RpcValue) => void;

type ResultOrError<T = RpcValue> = T | Error;

type RpcResponseResolver = (rpc_msg: ResultOrError) => void;

type Subscription = {
    subscriber: string;
    path: string;
    signal: string | undefined;
    callback: SubscriptionCallback;
};

type Login = {
    type: 'PLAIN';
    user: string;
    password: string;
} | {
    type: 'TOKEN';
    token: string;
};

type WsClientOptionsCommon = {
    logDebug: (...args: string[]) => void;
    wsUri: string;
    parseMessage?: (rpcVal: RpcValue) => RpcMessage;
};

export class RequestHandler {
    constructor(public options: {
        result: Promise<RpcValue>;
        onAbort?: () => void;
        onProgressQuery?: () => number | Promise<number>;
    }) {
        // nothing
    }
}

export const validateLsParam = (param: RpcValue): param is string | undefined => param === undefined || typeof param === 'string';

export const validateDirParam = (param: RpcValue): param is string | boolean | undefined => param === undefined || typeof param === 'string' || typeof param === 'boolean';

export type DirEntry = IMap<{
    [DIR_NAME]: string;
    [DIR_FLAGS]: number;
    [DIR_PARAM]: string | Null;
    [DIR_RESULT]: string | Null;
    [DIR_ACCESS]: Int;
    [DIR_SIGNALS]: ShvMap<Record<string, string | Null>>;
    [DIR_EXTRA]: ShvMap;
}>;

export type DirResult = DirEntry[];

export type MethodHandler = {
    paramValidator?: (param: RpcValue) => boolean;
    handler: (shvPath: string, method: string, params: RpcValue, delay: (progress: number) => void) => Promise<RpcValue> | RpcValue | RequestHandler;
};

export type WsClientOptionsLogin<MethodHandlerType = MethodHandler> = WsClientOptionsCommon & {
    mountPoint?: string;
    login: Login;
    timeout?: number;
    pingInterval?: number;
    onConnected: () => void;
    onConnectionFailure: (error: Error) => void;
    onDisconnected: () => void;
    onRequest: (shvPath: string) => {
        ls: (shvPath: string) => string[] | Promise<string[]>;
        dirEntries: Array<{entry: DirEntry} & MethodHandlerType>;
    } | undefined;
};

export type WsClientOptionsWorkflows = WsClientOptionsCommon & {
    onWorkflows: (workflows: RpcValue) => void;
    onWorkflowsFailed: () => void;
};

export type WsClientOptions<MethodHandlerType> = WsClientOptionsLogin<MethodHandlerType> | WsClientOptionsWorkflows;

type LsResult = string[];
export enum DirFlags {
    Reserved = 1,
    Getter = 2,
    Setter = 4,
    LargeResultHint = 8,
    NotIdempotent = 16,
    RequiresClientId = 32,
}
export const DIR_NAME = 1;
export const DIR_FLAGS = 2;
export const DIR_PARAM = 3;
export const DIR_RESULT = 4;
export const DIR_ACCESS = 5;
export const DIR_SIGNALS = 6;
export const DIR_EXTRA = 63;

class RpcError extends Error {
    constructor(readonly err_info: ErrorMap) {
        const errorCodeToMessage = (code: ErrorMap[typeof ERROR_CODE]) => {
            switch (code) {
                case ErrorCode.InvalidRequest: return 'InvalidRequest';
                case ErrorCode.MethodNotFound: return 'MethodNotFound';
                case ErrorCode.InvalidParams: return 'InvalidParams';
                case ErrorCode.InternalError: return 'InternalError';
                case ErrorCode.ParseError: return 'ParseError';
                case ErrorCode.MethodCallTimeout: return 'MethodCallTimeout';
                case ErrorCode.MethodCallCancelled: return 'MethodCallCancelled';
                case ErrorCode.MethodCallException: return 'MethodCallException';
                case ErrorCode.Unknown: return 'Unknown';
                case ErrorCode.LoginRequired: return 'LoginRequired';
                case ErrorCode.UserIDRequired: return 'UserIDRequired';
                case ErrorCode.NotImplemented: return 'NotImplemented';
                default: return 'Unknown RpcError';
            }
        };

        super(err_info[ERROR_MESSAGE] ?? `${errorCodeToMessage(err_info[ERROR_CODE])} (${err_info[ERROR_CODE]})`);
    }

    data() {
        return this.err_info[ERROR_DATA];
    }
}

const makeErrInfo = (errInfoOrMsg: ErrorMap | string, code: ErrorCode) => {
    if (typeof errInfoOrMsg === 'object') {
        return errInfoOrMsg;
    }

    return makeIMap({
        [ERROR_CODE]: code,
        [ERROR_MESSAGE]: errInfoOrMsg,
        [ERROR_DATA]: undefined,
    });
};

const createErrorClass = (code: ErrorCode) => class extends RpcError {
    constructor(errInfoOrMsg: ErrorMap | string) {
        super(makeErrInfo(errInfoOrMsg, code));
    }
};

/* eslint-disable @typescript-eslint/naming-convention -- We want class names like this */
export const InvalidRequest = createErrorClass(ErrorCode.InvalidRequest);
export const MethodNotFound = createErrorClass(ErrorCode.MethodNotFound);
export const InvalidParams = createErrorClass(ErrorCode.InvalidParams);
export const InternalError = createErrorClass(ErrorCode.InternalError);
export const ParseError = createErrorClass(ErrorCode.ParseError);
export const MethodCallTimeout = createErrorClass(ErrorCode.MethodCallTimeout);
export const MethodCallCancelled = createErrorClass(ErrorCode.MethodCallCancelled);
export const MethodCallException = createErrorClass(ErrorCode.MethodCallException);
export const Unknown = createErrorClass(ErrorCode.Unknown);
export const LoginRequired = createErrorClass(ErrorCode.LoginRequired);
export const UserIDRequired = createErrorClass(ErrorCode.UserIDRequired);
export const NotImplemented = createErrorClass(ErrorCode.NotImplemented);
/* eslint-enable @typescript-eslint/naming-convention */

const makeTimeout = (ms: number, resolve: RpcResponseResolver) => setTimeout(() => {
    resolve(new MethodCallTimeout(makeIMap({
        [ERROR_CODE]: ErrorCode.MethodCallTimeout,
        [ERROR_MESSAGE]: `Shv call timeout after: ${ms} msec.`,
        [ERROR_DATA]: undefined,
    })));
}, ms);

class RpcRequestPromise<Result> extends Promise<Result> {
    constructor(executor: (resolve: (value: Result | PromiseLike<Result>) => void, reject: (reason?: unknown) => void) => void, public readonly abort: () => void, public readonly progressQuery: () => void) {
        super(executor);
    }
}

export type CallRpcMethodOptions = {
    delayCallback?: (progress: number) => void;
    requestUserId?: boolean;
    beforeSendHook?: (rpcMessage: RpcRequest) => RpcRequest;
    explicitNullParam?: boolean;
};

export enum ShvApiVersion {
    V2,
    V3,
}

export const pathMatchesSubscription = (subscriptionPath: string, signalPath: string, apiVersion: ShvApiVersion) => {
    if (apiVersion === ShvApiVersion.V2) {
        // SHV2 path matching works as if there were a globstar at the end of the path (i.e. it just checks the prefix).
        // Users of the library might still add the globstart at the end, so we'll remove it for them, so that they do
        // not have to worry about this.
        const recursivePathPrefix = subscriptionPath.endsWith('/**') ? subscriptionPath.slice(0, -3) : subscriptionPath;
        const remainder = signalPath.slice(recursivePathPrefix.length);
        return signalPath.startsWith(recursivePathPrefix) && (remainder.length === 0 || remainder.startsWith('/'));
    }

    // SHV3 globstar at the end allows for no fragments at the end, so we'll check both.
    const recursivePathPrefix = subscriptionPath.endsWith('/**') ? subscriptionPath.slice(0, -3) : undefined;
    return (recursivePathPrefix !== undefined && minimatch(signalPath, recursivePathPrefix)) || minimatch(signalPath, subscriptionPath);
};

class WsClient {
    private requestId = 1;
    private pingTimerId: ReturnType<typeof globalThis.setInterval> | undefined = undefined;
    private rpcHandlers: Array<{
        resolve: RpcResponseResolver;
        delayCallback?: (progress: number) => void;
        timeout_handle: ReturnType<typeof globalThis.setTimeout>;
    }> = [];

    private readonly requestHandlers = new Map<number, RequestHandler>();
    private readonly requestAborters = new Map<number, () => void>();
    private readonly activeRequestHandlers = new Set<RequestHandler>();
    private readonly activeRequestAborters = new Set<() => void>();
    private readonly subscriptions: Subscription[] = [];
    private readonly websocket: WebSocket;
    private readonly options: WsClientOptions<MethodHandler>;
    private readonly timeout: number;
    private shvApiVersion: ShvApiVersion | undefined = undefined;
    private pendingWebSocketData = new Uint8Array(0);

    private readonly abortPendingRequests = () => {
        const aborters = [...this.activeRequestAborters];
        const requestHandlers = [...this.activeRequestHandlers];

        this.activeRequestAborters.clear();
        this.activeRequestHandlers.clear();
        this.requestAborters.clear();
        this.requestHandlers.clear();

        for (const aborter of aborters) {
            aborter();
        }

        for (const requestHandler of requestHandlers) {
            if (requestHandler.options.onAbort !== undefined) {
                try {
                    requestHandler.options.onAbort();
                } catch (error: unknown) {
                    console.warn('Failed to abort a pending RPC request:', error);
                }
            }
        }
    };

    constructor(options: WsClientOptions<MethodHandler>) {
        if (typeof options !== 'object') {
            throw new TypeError('No options object supplied');
        }

        this.options = options;
        this.timeout = 'timeout' in options && options.timeout !== undefined ? options.timeout : DEFAULT_TIMEOUT;

        this.websocket = new WebSocket(options.wsUri);
        this.websocket.binaryType = 'arraybuffer';

        const handleSignal = async (signal: RpcSignal) => {
            const apiVersion = await this.getShvApiVersion();
            for (const sub of this.subscriptions) {
                const shvPath = signal.meta[RPC_MESSAGE_SHV_PATH];
                const signalName = signal.meta[RPC_MESSAGE_METHOD];

                if (pathMatchesSubscription(sub.path, shvPath, apiVersion) && signalName === sub.signal) {
                    sub.callback(shvPath, signalName, signal.value[RPC_MESSAGE_PARAMS]);
                }
            }
        };

        // eslint-disable-next-line complexity
        const handleRequest = async (request: RpcRequest) => {
            if (!('onRequest' in this.options)) {
                return;
            }

            const requestId = request.meta[RPC_MESSAGE_REQUEST_ID];
            const respond = (value: RpcResponseValue) => {
                this.sendRpcMessage(new RpcValueWithMetaData(
                    makeMetaMap({
                        [RPC_MESSAGE_CALLER_IDS]: request.meta[RPC_MESSAGE_CALLER_IDS],
                        [RPC_MESSAGE_REQUEST_ID]: requestId,
                    }),
                    value,
                ));
            };

            const sendDelay = (progress: number) => {
                respond(makeIMap({
                    [RPC_MESSAGE_DELAY]: new Double(progress),
                }));
            };

            // eslint-disable-next-line unicorn/no-computed-property-existence-check
            if (RPC_MESSAGE_ABORT in request.value) {
                const requestHandler = this.requestHandlers.get(requestId);

                if (request.value[RPC_MESSAGE_ABORT]) {
                    const aborter = this.requestAborters.get(requestId);
                    if (aborter !== undefined) {
                        aborter();
                    } else {
                        console.warn(`Request ${requestId} aborter not found, maybe it has been aborted already`);
                    }

                    if (requestHandler?.options.onAbort !== undefined) {
                        requestHandler.options.onAbort();
                    }
                }

                if (!request.value[RPC_MESSAGE_ABORT] && requestHandler?.options.onProgressQuery !== undefined) {
                    const progress = requestHandler.options.onProgressQuery();
                    sendDelay(progress instanceof Promise ? await progress : progress);
                }

                return;
            }

            const requestHandlerState: {requestHandler?: RequestHandler} = {};
            try {
                const shvPath = request.meta[RPC_MESSAGE_SHV_PATH];
                const methodName = request.meta[RPC_MESSAGE_METHOD];
                const unhandledMethod = () => {
                    throw new MethodNotFound(`No such path '${shvPath}' or method '${methodName}' or insufficient access rights.`);
                };

                const accessLevel = request.meta[RPC_MESSAGE_ACCESS_LEVEL];
                if (accessLevel === undefined) {
                    unhandledMethod();
                    return;
                }

                const methods = this.options.onRequest(shvPath);
                if (methods === undefined) {
                    unhandledMethod();
                    return;
                }

                const methodDefinition = ((): MethodHandler & {entry: DirEntry} | undefined => {
                    const dirEntry = makeIMap({
                        [DIR_NAME]: 'dir',
                        [DIR_FLAGS]: 0,
                        [DIR_PARAM]: 'DirParam',
                        [DIR_RESULT]: 'DirResult',
                        [DIR_ACCESS]: accessLevelFromAccessString('bws'),
                        [DIR_SIGNALS]: makeMap({}),
                        [DIR_EXTRA]: makeMap({}),
                    });
                    const lsEntry = makeIMap({
                        [DIR_NAME]: 'ls',
                        [DIR_FLAGS]: 0,
                        [DIR_PARAM]: 'LsParam',
                        [DIR_RESULT]: 'LsResult',
                        [DIR_ACCESS]: accessLevelFromAccessString('bws'),
                        [DIR_SIGNALS]: makeMap({}),
                        [DIR_EXTRA]: makeMap({}),
                    });
                    switch (methodName) {
                        case 'dir':
                            return {
                                entry: dirEntry,
                                paramValidator: validateDirParam,
                                handler(_shvPath, _method, param) {
                                    const methodsResult = [dirEntry, lsEntry, ...methods.dirEntries.map(method => method.entry)];
                                    switch (true) {
                                        case typeof param === 'string':
                                            return methodsResult.find(method => method[DIR_NAME] === param) ?? false;
                                        case typeof param === 'boolean':
                                        case param === undefined:
                                            console.log('methodsResult', '=', methodsResult);
                                            return methodsResult;
                                    }
                                },
                            };
                        case 'ls':
                            return {
                                entry: lsEntry,
                                paramValidator: validateLsParam,
                                handler(shvPath) {
                                    return methods.ls(shvPath);
                                },
                            };
                        default:
                            return methods.dirEntries.find(method => method.entry[DIR_NAME] === methodName);
                    }
                })();

                if (methodDefinition === undefined) {
                    unhandledMethod();
                    return;
                }

                if (accessLevel < methodDefinition.entry[DIR_ACCESS]) {
                    unhandledMethod();
                    return;
                }

                const requestParam = request.value[RPC_MESSAGE_PARAMS];
                if (methodDefinition.paramValidator !== undefined && !methodDefinition.paramValidator(requestParam)) {
                    throw new InvalidParams(`Unexpected param '${shvPath}:${methodName}': ${toCpon(requestParam)}`);
                }

                let result = methodDefinition.handler(
                    shvPath,
                    methodName,
                    requestParam,
                    sendDelay,
                );

                if (result instanceof RequestHandler) {
                    requestHandlerState.requestHandler = result;
                    this.requestHandlers.set(requestId, result);
                    this.activeRequestHandlers.add(result);
                    result = result.options.result;
                }

                const {promise: abortedPromise, resolve: requestAborter} = Promise.withResolvers<typeof requestAborted>();
                const aborter = () => {
                    requestAborter(requestAborted);
                };

                this.requestAborters.set(requestId, aborter);
                this.activeRequestAborters.add(aborter);
                const resultOrAborted = await Promise.race([result, abortedPromise]).finally(() => {
                    if (this.requestAborters.get(requestId) === aborter) {
                        this.requestAborters.delete(requestId);
                    }

                    this.activeRequestAborters.delete(aborter);
                });

                if (resultOrAborted !== requestAborted) {
                    const resultOrError = makeIMap({
                        [RPC_MESSAGE_RESULT]: resultOrAborted,
                    });
                    respond(resultOrError);
                }
            } catch (error: unknown) {
                const sendError = (error: RpcError) => {
                    respond(makeIMap({
                        [RPC_MESSAGE_ERROR]: error.err_info,
                    }));
                };

                switch (true) {
                    case error instanceof RpcError:
                        sendError(error);
                        break;
                    case error instanceof Error:
                        sendError(new InternalError(error.message));
                        break;
                    default:
                        sendError(new InternalError('Unknown error'));
                        break;
                }
            } finally {
                const {requestHandler} = requestHandlerState;
                if (requestHandler !== undefined && this.requestHandlers.get(requestId) === requestHandler) {
                    this.requestHandlers.delete(requestId);
                }

                if (requestHandler !== undefined) {
                    this.activeRequestHandlers.delete(requestHandler);
                }
            }
        };

        const handleResponse = (response: RpcResponse) => {
            const requestId = response.meta[RPC_MESSAGE_REQUEST_ID];

            if (this.rpcHandlers[requestId] === undefined) {
                return;
            }

            const handler = this.rpcHandlers[requestId];
            clearTimeout(handler.timeout_handle);

            // eslint-disable-next-line unicorn/no-computed-property-existence-check
            if (RPC_MESSAGE_DELAY in response.value) {
                if (handler.delayCallback !== undefined) {
                    handler.delayCallback(response.value[RPC_MESSAGE_DELAY].value);
                }

                handler.timeout_handle = makeTimeout(this.timeout, handler.resolve);
                return;
            }

            handler.resolve((() => {
                // eslint-disable-next-line unicorn/no-computed-property-existence-check
                if (RPC_MESSAGE_ERROR in response.value) {
                    const code = response.value[RPC_MESSAGE_ERROR][ERROR_CODE] as unknown;
                    // eslint-disable-next-line @typescript-eslint/naming-convention
                    const ErrorTypeCtor = (() => {
                        switch (code) {
                            case ErrorCode.InvalidRequest: return InvalidRequest;
                            case ErrorCode.MethodNotFound: return MethodNotFound;
                            case ErrorCode.InvalidParams: return InvalidParams;
                            case ErrorCode.InternalError: return InternalError;
                            case ErrorCode.ParseError: return ParseError;
                            case ErrorCode.MethodCallTimeout: return MethodCallTimeout;
                            case ErrorCode.MethodCallCancelled: return MethodCallCancelled;
                            case ErrorCode.MethodCallException: return MethodCallException;
                            case ErrorCode.Unknown: return Unknown;
                            case ErrorCode.LoginRequired: return LoginRequired;
                            case ErrorCode.UserIDRequired: return UserIDRequired;
                            case ErrorCode.NotImplemented: return NotImplemented;
                            default: return Unknown;
                        }
                    })();

                    return new ErrorTypeCtor(response.value[RPC_MESSAGE_ERROR]);
                }

                // eslint-disable-next-line unicorn/no-computed-property-existence-check
                if (RPC_MESSAGE_RESULT in response.value) {
                    return response.value[RPC_MESSAGE_RESULT];
                }

                // At this point, the RpcResponse either has:
                // - no keys, which means that the response has an implicit Null result.
                // - has some unknown keys, in which case we will produce an error for the client.
                // https://silicon-heaven.github.io/shv-doc/rpcmessage.html#response
                const rpcMessageKeys = Object.keys(response.value);
                if (rpcMessageKeys.length !== 0) {
                    return new NotImplemented(`Got an RpcResponse with unsupported keys: ${rpcMessageKeys.join(' ')}`);
                }
            })());
            // eslint-disable-next-line @typescript-eslint/no-array-delete, @typescript-eslint/no-dynamic-delete
            delete this.rpcHandlers[requestId];
        };

        // eslint-disable-next-line @typescript-eslint/strict-void-return
        this.websocket.addEventListener('message', async (evt: MessageEvent<ArrayBuffer>) => {
            const incomingData = new Uint8Array(evt.data);
            this.pendingWebSocketData = Uint8Array.from([...this.pendingWebSocketData, ...incomingData]);
            const pendingHandlers: Array<Promise<void>> = [];

            for (const datagram of this.extractWebSocketDatagrams()) {
                const rpcVal = dataToRpcValue(datagram);
                const parseMessage = this.options.parseMessage ?? defaultParseMessage;
                const rpcMsg = parseMessage(rpcVal);
                this.logDebug(`message received: ${formatRpcMessageForLog(rpcMsg, datagram.byteLength, 'received')}`);

                if (isSignal(rpcMsg)) {
                    pendingHandlers.push(handleSignal(rpcMsg));
                } else if (isRequest(rpcMsg)) {
                    pendingHandlers.push(handleRequest(rpcMsg));
                } else if (isResponse(rpcMsg)) {
                    handleResponse(rpcMsg);
                }
            }

            await Promise.all(pendingHandlers);
        });

        this.websocket.addEventListener('error', evt => {
            console.log('Websocket ERROR', evt);
            this.logDebug('Websocket ERROR');
        });

        this.websocket.addEventListener('close', this.abortPendingRequests);

        if ('onWorkflows' in this.options) {
            this.workflowsProcedure(this.options);
        } else {
            this.loginProcedure(this.options);
        }
    }

    private extractWebSocketDatagrams() {
        const datagrams: ArrayBuffer[] = [];
        let offset = 0;

        while (offset < this.pendingWebSocketData.length) {
            const reader = new ChainPackReader(this.pendingWebSocketData.slice(offset).buffer);
            let length: number;
            try {
                length = reader.readUIntData();
            } catch (error) {
                if (error instanceof RangeError) {
                    break;
                }

                throw error;
            }

            const prefixLength = reader.ctx.index;
            if (this.pendingWebSocketData.length - offset - prefixLength < length) {
                break;
            }

            const end = offset + prefixLength + length;
            datagrams.push(this.pendingWebSocketData.slice(offset, end).buffer);
            offset = end;
        }

        this.pendingWebSocketData = this.pendingWebSocketData.slice(offset);
        return datagrams;
    }

    private workflowsProcedure(options: WsClientOptionsWorkflows) {
        let workflowsObtained = false;
        this.websocket.addEventListener('open', () => {
            this.options.logDebug('Websocket CONNECTED');
            const handleConnectionError = (error: Error) => {
                this.logDebug('FAILURE: couldn\'t retrieve workflows', error.message);
                options.onWorkflowsFailed();
            };

            this.callRpcMethod(undefined, 'workflows').then(response => {
                if (response instanceof Error) {
                    handleConnectionError(response);
                    return;
                }

                workflowsObtained = true;
                options.onWorkflows(response);

                this.close();
            }).catch(() => {
                options.onWorkflowsFailed();
            });
        });

        this.websocket.addEventListener('close', () => {
            this.logDebug('Websocket DISCONNECTED');
            if (!workflowsObtained) {
                options.onWorkflowsFailed();
            }
        });
    }

    private loginProcedure(options: WsClientOptionsLogin) {
        this.websocket.addEventListener('open', () => {
            this.options.logDebug('Websocket CONNECTED');

            const makeLoginParams = (loginMap: ShvMap) => makeMap({
                login: loginMap,
                options: makeMap({
                    device: typeof options.mountPoint === 'string' ? makeMap({mountPoint: options.mountPoint}) : undefined,
                }),
            });

            this.callRpcMethod(undefined, 'hello').then(response => {
                if (response instanceof Error) {
                    return response;
                }

                const makeLoginMap = () => {
                    switch (options.login.type) {
                        case 'PLAIN':
                            return makeMap({
                                password: options.login.password,
                                type: options.login.type,
                                user: options.login.user,
                            });
                        case 'TOKEN':
                            return makeMap({
                                token: options.login.token,
                                type: options.login.type,
                            });
                    }
                };

                return this.callRpcMethod(undefined, 'login', makeLoginParams(makeLoginMap()));
            }).then(response => {
                if (response instanceof Error) {
                    this.logDebug('FAILURE: couldn\'t perform initial handshake:', response.message);
                    options.onConnectionFailure(response);
                    return;
                }

                this.logDebug('SUCCESS: connected to shv broker');
                options.onConnected();
                this.pingTimerId = setInterval(() => {
                    this.sendPing();
                }, options.pingInterval ?? DEFAULT_PING_INTERVAL);
            }).catch(() => {
                this.logDebug('FAILURE: couldn\' connected to shv broker');
            });
        });

        this.websocket.addEventListener('close', () => {
            this.logDebug('Websocket DISCONNECTED');
            this.subscriptions.length = 0;
            options.onDisconnected();
            clearInterval(this.pingTimerId);
        });
    }

    /* eslint-disable unicorn/prefer-options-parameter -- This is fine, we want optional params. There's is also explicitNullParam. */
    callRpcMethod(shvPath: '.broker/currentClient', method: 'accessGrantForMethodCall', params: [string, string], options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError<string>>;
    callRpcMethod(shvPath: '.broker/currentClient', method: 'accessLevelForMethodCall', params: [string, string], options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError<number>>;
    callRpcMethod(shvPath: string | undefined, method: 'dir', params?: RpcValue, options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError<DirResult>>;
    callRpcMethod(shvPath: string | undefined, method: 'ls', params?: RpcValue, options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError<LsResult>>;
    callRpcMethod(shvPath: string | undefined, method: string, params?: RpcValue, options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError>;
    callRpcMethod(shvPath: string | undefined, method: string, params?: RpcValue, options?: CallRpcMethodOptions): RpcRequestPromise<ResultOrError> {
    /* eslint-enable unicorn/prefer-options-parameter */
        const rqId = this.requestId++;
        const makeRq = (value: IMap) => new RpcValueWithMetaData(makeMetaMap({
            [RPC_MESSAGE_CALLER_IDS]: undefined,
            [RPC_MESSAGE_REQUEST_ID]: rqId,
            [RPC_MESSAGE_METHOD]: method ?? '',
            [RPC_MESSAGE_SHV_PATH]: shvPath ?? '',
            ...(options?.requestUserId === true && {[RPC_MESSAGE_USER_ID]: ''}),
        }), value);

        // We will not add an explicit null as a param unless the user requests it. Receivers of RpcCalls should
        // generally handle a missing param the same as if the param was Null.
        const paramRaw = params !== undefined || (options?.explicitNullParam ?? false) ? {
            [RPC_MESSAGE_PARAMS]: params,
        } : {};
        let rq: RpcRequest = makeRq(makeIMap(paramRaw));

        if (options?.beforeSendHook !== undefined) {
            rq = options.beforeSendHook(rq);
        }

        this.sendRpcMessage(rq);

        const promise = new RpcRequestPromise<ResultOrError>(resolve => {
            this.rpcHandlers[rqId] = {
                resolve,
                timeout_handle: makeTimeout(this.timeout, resolve),
                ...(options?.delayCallback !== undefined && {delayCallback: options.delayCallback}),
            };
        }, () => {
            this.sendRpcMessage(makeRq(makeIMap({
                [RPC_MESSAGE_ABORT]: true,
            })));
        }, () => {
            this.sendRpcMessage(makeRq(makeIMap({
                [RPC_MESSAGE_ABORT]: false,
            })));
        });

        return promise;
    }

    sendRpcMessage(rpcMsg: RpcMessage) {
        if (this.websocket.readyState !== WebSocket.OPEN) {
            return;
        }

        const msgData = new Uint8Array(toChainPack(rpcMsg));

        const wr = new ChainPackWriter();
        wr.writeUIntData(msgData.length + 1);
        const dgram = new Uint8Array(wr.ctx.length + 1 + msgData.length);
        let ix = 0;
        for (let i = 0; i < wr.ctx.length; i++) {
            dgram[ix++] = wr.ctx.data[i];
        }

        dgram[ix++] = CHAINPACK_PROTOCOL_TYPE;

        for (const msgDatum of msgData) {
            dgram[ix++] = msgDatum;
        }

        this.logDebug('sending rpc message:', formatRpcMessageForLog(rpcMsg, dgram.byteLength, 'sent'));
        this.websocket.send(dgram.buffer);
    }

    async getShvApiVersion() {
        if (this.shvApiVersion === undefined) {
            const lsResult = await this.callRpcMethod('.broker', 'ls');
            if (lsResult instanceof Error) {
                console.warn('Cannot detect SHV API version. Using version 2 as a fallback.');
                this.shvApiVersion = ShvApiVersion.V2;
            } else if (lsResult.includes('client')) {
                this.shvApiVersion = ShvApiVersion.V3;
            } else {
                this.shvApiVersion = ShvApiVersion.V2;
            }
        }

        return this.shvApiVersion;
    }

    async subscribe(subscriber: string, riGetter: RIGetter, callback: SubscriptionCallback) {
        const ri = await resolveRI(riGetter);
        const path = ri.path();
        const signal = ri.signal();
        if (this.subscriptions.some(val => val.subscriber === subscriber && val.path === path && val.signal === signal)) {
            this.logDebug(`Already subscribed ${path}:${signal} for subscriber ${subscriber}`);
            return;
        }

        // If this path:signal has not been subscribed on the broker, do it now
        if (this.subscriptions.every(val => !(val.path === path && val.signal === signal))) {
            switch (await this.getShvApiVersion()) {
                case ShvApiVersion.V2: {
                    const result = await this.callRpcMethod('.broker/app', 'subscribe', makeMap({signal, path}));
                    if (result instanceof Error) {
                        this.logDebug(`Couldn't subscribe to ${path}, ${signal}`);
                    }

                    if (result instanceof Error) {
                        this.logDebug(`Couldn't subscribe to ${path}, ${signal}`);
                        return;
                    }

                    break;
                }

                case ShvApiVersion.V3: {
                    const result = await this.callRpcMethod('.broker/currentClient', 'subscribe', [ri.asString(), undefined]);

                    if (result instanceof Error) {
                        this.logDebug(`Couldn't subscribe to ${path}, ${signal}`);
                        return;
                    }

                    break;
                }
            }
        }

        this.subscriptions.push({
            subscriber,
            path,
            signal,
            callback,
        });
    }

    async unsubscribe(subscriber: string, riGetter: RIGetter) {
        const ri = await resolveRI(riGetter);
        const path = ri.path();
        const signal = ri.signal();
        const idx = this.subscriptions.findIndex(val => val.subscriber === subscriber && val.path === path && val.signal === signal);
        if (idx === -1) {
            this.logDebug(`No such subscription ${path}:${signal} for subscriber ${subscriber}`);
            return;
        }

        this.subscriptions.splice(idx, 1);
        // Unsubscribe on the broker only if there are no other subscriptions of this path:signal
        if (this.subscriptions.some(val => val.path === path && val.signal === signal)) {
            return;
        }

        switch (await this.getShvApiVersion()) {
            case ShvApiVersion.V2: {
                const result = await this.callRpcMethod('.broker/app', 'unsubscribe', makeMap({signal, path}));
                if (result instanceof Error) {
                    this.logDebug(`Couldn't unsubscribe ${path}, ${signal}`);
                }

                break;
            }

            case ShvApiVersion.V3: {
                const result = await this.callRpcMethod('.broker/currentClient', 'unsubscribe', makeMap({ri: ri.asString(), ttl: undefined}));
                if (result instanceof Error) {
                    this.logDebug(`Couldn't unsubscribe ${path}, ${signal}`);
                }

                break;
            }
        }
    }

    sendPing() {
        this.callRpcMethod('.app', 'ping').catch((error: unknown) => {
            console.log('Failed to send ping:', error);
        });
    }

    accessGrantForMethodCall(path: string, method: string) {
        return this.callRpcMethod('.broker/currentClient', 'accessGrantForMethodCall', [path, method]);
    }

    accessLevelForMethodCall(path: string, method: string) {
        return this.callRpcMethod('.broker/currentClient', 'accessLevelForMethodCall', [path, method]);
    }

    close() {
        this.websocket.close();
    }

    protected logDebug(...args: string[]) {
        if (this.options.logDebug === undefined) {
            return;
        }

        this.options.logDebug(...args);
    }
}

export {WsClient};

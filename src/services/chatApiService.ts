import { ChatApiResponse, ChatHistoryItem } from './chatbot.models';
import { firebaseAuthHelper } from './firebaseAuth.helper';

export type WsChatEvent =
    | { type: 'session'; session_id: string }
    | { type: 'message'; role: string; content: string }
    | { type: 'token'; token: string }
    | { type: 'done'; message: string; service?: any; followUpChips?: string[]; showHumanHandoff?: boolean }
    | { type: 'error'; message: string };

export interface WsStreamCallbacks {
    onSession?: (sessionId: string) => void;
    onToken: (token: string) => void;
    onDone: (resp: ChatApiResponse) => void;
    onError: (err: Error) => void;
    onClose?: () => void;
    onOpen?: () => void;
}

const WS_RECONNECT_ATTEMPTS = 3;
const WS_RECONNECT_DELAY_MS = 2000;

export class ChatApiService {
    private static readonly API_BASE =
        (process.env.NEXT_PUBLIC_API_BASE ?? '/').replace(/\/$/, '');

    private static readonly WS_BASE = (() => {
        let base = process.env.NEXT_PUBLIC_WS_BASE ?? '';

        if (base.startsWith('http://')) {
            base = base.replace('http://', 'ws://');
        } else if (base.startsWith('https://')) {
            base = base.replace('https://', 'wss://');
        }

        if (typeof window !== 'undefined' && window.location.hostname === 'localhost') {
            base = base.replace(/^wss:/, 'ws:');
        }

        return base.replace(/\/$/, '');
    })();

    private static readonly WS_ENABLED =
        process.env.NEXT_PUBLIC_WS_ENABLED === 'true';

    private static ws: WebSocket | null = null;
    private static sendQueue: string[] = [];
    private static reconnectCount = 0;
    private static activeCallbacks: WsStreamCallbacks | null = null;
    private static activeClientId: string | null = null;

    private static async buildHeaders(): Promise<Record<string, string>> {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        try {
            const token = await firebaseAuthHelper.getIdToken();
            if (token) headers['Authorization'] = `Bearer ${token}`;
        } catch (err) {
            console.warn('[ChatApiService] auth token unavailable', err);
        }
        return headers;
    }

    private static normalizeLang(lang: string): string {
        const map: Record<string, string> = {
            english: 'en', hindi: 'hi', tamil: 'ta', telugu: 'te',
        };
        return map[lang.toLowerCase()] ?? lang.toLowerCase();
    }

    static getClientId(): string {
        const KEY = 'pockit_chat_client_id';
        let cid = localStorage.getItem(KEY);
        if (!cid) {
            cid = typeof window.crypto?.randomUUID === 'function'
                ? window.crypto.randomUUID()
                : 'cid-' + Math.random().toString(36).slice(2, 12);
            localStorage.setItem(KEY, cid);
        }
        return cid;
    }

    private static shapeResponse(json: any): ChatApiResponse {
        return {
            message: json?.message ?? json?.content ?? json?.reply ?? '',
            service: json?.service ?? null,
            followUpChips: json?.followUpChips ?? [],
            showHumanHandoff: !!json?.showHumanHandoff,
        };
    }

    static async getResponse(
        message: string,
        lang: string,
        history: ChatHistoryItem[],
    ): Promise<ChatApiResponse> {
        const body = {
            message,
            lang: ChatApiService.normalizeLang(lang),
            history,
            clientId: ChatApiService.getClientId(),
        };

        const res = await fetch(`${ChatApiService.API_BASE}/api/v1/chat`, {
            method: 'POST',
            headers: await ChatApiService.buildHeaders(),
            body: JSON.stringify(body),
        });

        if (!res.ok) throw new Error(`Chat API error ${res.status}`);
        return ChatApiService.shapeResponse(await res.json());
    }

    static async getHistory(sessionId: string): Promise<ChatApiResponse[]> {
        const res = await fetch(
            `${ChatApiService.API_BASE}/api/v1/history/${sessionId}`,
            { headers: await ChatApiService.buildHeaders() },
        );
        if (!res.ok) throw new Error(`History fetch error ${res.status}`);
        return res.json();
    }

    static async connectWebSocket(
        clientId: string,
        callbacks: WsStreamCallbacks,
    ): Promise<() => void> {
        if (!ChatApiService.WS_ENABLED) {
            console.warn('[WS] WebSocket disabled (NEXT_PUBLIC_WS_ENABLED != "true")');
            return () => { };
        }

        ChatApiService.activeCallbacks = callbacks;
        ChatApiService.activeClientId = clientId;
        ChatApiService.reconnectCount = 0;

        await ChatApiService._openSocket(clientId, callbacks);

        return () => {
            ChatApiService.reconnectCount = WS_RECONNECT_ATTEMPTS;
            ChatApiService.activeCallbacks = null;
            ChatApiService.activeClientId = null;
            ChatApiService.closeWebSocket();
        };
    }

    private static async _openSocket(
        clientId: string,
        callbacks: WsStreamCallbacks,
    ): Promise<void> {
        ChatApiService.closeWebSocket();

        let initialGreetingSwallowed = false;

        let token = '';
        try {
            token = await firebaseAuthHelper.getIdToken();
        } catch (err) {
            console.warn('[WS] Could not fetch auth token', err);
        }

        let url = `${ChatApiService.WS_BASE}/api/v1/ws/chat/${encodeURIComponent(clientId)}`;
        if (token) {
            url += `?token=${encodeURIComponent(token)}`;
        }
        console.log('[WS] Connecting →', url);
        const ws = new WebSocket(url);
        ChatApiService.ws = ws;

        ws.onopen = () => {
            console.log('[WS] Connected');
            ChatApiService.reconnectCount = 0;

            callbacks.onOpen?.();

            if (token) {
                ws.send(JSON.stringify({
                    type: 'auth',
                    token: token,
                }));
            }

            while (ChatApiService.sendQueue.length > 0) {
                const queued = ChatApiService.sendQueue.shift()!;
                ws.send(queued);
            }
        };

        ws.onclose = (ev) => {
            console.log('[WS] Closed', ev.code, ev.reason);
            callbacks.onClose?.();
            ChatApiService.ws = null;

            const shouldReconnect =
                ChatApiService.activeCallbacks !== null &&
                ChatApiService.activeClientId !== null &&
                ChatApiService.reconnectCount < WS_RECONNECT_ATTEMPTS &&
                ev.code !== 1000 &&
                ev.code !== 1008;

            if (shouldReconnect) {
                ChatApiService.reconnectCount++;
                console.log(
                    `[WS] Reconnecting (attempt ${ChatApiService.reconnectCount}/${WS_RECONNECT_ATTEMPTS}) in ${WS_RECONNECT_DELAY_MS}ms…`,
                );
                setTimeout(() => {
                    if (ChatApiService.activeCallbacks && ChatApiService.activeClientId) {
                        ChatApiService._openSocket(
                            ChatApiService.activeClientId,
                            ChatApiService.activeCallbacks,
                        );
                    }
                }, WS_RECONNECT_DELAY_MS);
            }
        };

        ws.onerror = (ev) => {
            console.warn('[WS] Error', ev);
            callbacks.onError(new Error('WebSocket connection error'));
        };

        ws.onmessage = (ev: MessageEvent) => {
            let data: WsChatEvent;
            try {
                data = JSON.parse(ev.data as string);
            } catch {
                callbacks.onError(new Error('Invalid WS message format'));
                return;
            }

            switch (data.type) {
                case 'session':
                    console.log('[WS] Session established:', data.session_id);
                    callbacks.onSession?.(data.session_id);
                    break;

                case 'message':
                    if (data.role === 'assistant') {
                        if (!initialGreetingSwallowed) {
                            initialGreetingSwallowed = true;
                            console.log('[WS] Initial backend greeting suppressed');
                            break;
                        }
                        callbacks.onDone(ChatApiService.shapeResponse({ message: data.content }));
                    }
                    break;

                case 'token':
                    callbacks.onToken(data.token);
                    break;

                case 'done':
                    callbacks.onDone(ChatApiService.shapeResponse(data));
                    break;

                case 'error':
                    callbacks.onError(new Error(data.message ?? 'Unknown WS error'));
                    break;

                default:
                    console.warn('[WS] Unknown event type:', (data as any).type);
            }
        };
    }

    static sendWebSocketMessage(
        message: string,
        lang: string,
        history: ChatHistoryItem[],
    ): void {
        const payload = JSON.stringify({
            message,
            lang: ChatApiService.normalizeLang(lang),
            history,
            clientId: ChatApiService.getClientId(),
        });

        const ws = ChatApiService.ws;

        if (!ws) {
            console.warn('[WS] No socket — cannot send');
            return;
        }

        if (ws.readyState === WebSocket.CONNECTING) {
            console.log('[WS] Socket still connecting — queuing message');
            ChatApiService.sendQueue.push(payload);
            return;
        }

        if (ws.readyState === WebSocket.OPEN) {
            ws.send(payload);
            return;
        }

        console.warn('[WS] Socket not open (state:', ws.readyState, ') — cannot send');
    }

    static isWebSocketOpen(): boolean {
        return ChatApiService.ws?.readyState === WebSocket.OPEN;
    }

    static isWebSocketConnecting(): boolean {
        return ChatApiService.ws?.readyState === WebSocket.CONNECTING;
    }

    static closeWebSocket(): void {
        if (ChatApiService.ws) {
            ChatApiService.ws.close(1000, 'Client closed');
            ChatApiService.ws = null;
        }
        ChatApiService.sendQueue = [];
    }
}

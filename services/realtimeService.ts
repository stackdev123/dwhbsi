import type { PlantCode } from '../types.ts';
import { apiFetch, getMemoryToken } from './authService.ts';

export interface RealtimeDbChangeEvent {
  plantCode: PlantCode;
  table: string;
  eventType: string;
  module?: string | null;
  timestamp: number;
}

type DbChangeHandler = (event: RealtimeDbChangeEvent) => void;

class PlantRealtimeConnection {
  private plantCode: PlantCode | null = null;
  private abortController: AbortController | null = null;
  private listeners = new Set<DbChangeHandler>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private active = false;

  public subscribe(plantCode: PlantCode, handler: DbChangeHandler): () => void {
    if (this.plantCode !== plantCode) {
      this.disconnect();
      this.plantCode = plantCode;
      this.active = true;
      this.connectStream(plantCode);
    }

    this.listeners.add(handler);

    return () => {
      this.listeners.delete(handler);
      if (this.listeners.size === 0) {
        this.disconnect();
      }
    };
  }

  public disconnect(): void {
    this.active = false;
    this.plantCode = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        // ignore
      }
      this.abortController = null;
    }
  }

  private async connectStream(plantCode: PlantCode): Promise<void> {
    if (!this.active || this.plantCode !== plantCode) return;

    const controller = new AbortController();
    this.abortController = controller;

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'X-Requested-With': 'DWH-MultiPlant',
    };
    const token = getMemoryToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const response = await fetch(`/api/plants/${plantCode}/events`, {
        method: 'GET',
        headers,
        credentials: 'include',
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`SSE HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (this.active && this.plantCode === plantCode) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() || '';

        for (const chunk of chunks) {
          if (!chunk.trim() || chunk.startsWith(':')) continue;
          const lines = chunk.split('\n');
          let eventName = 'message';
          let dataRaw = '';
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataRaw += line.slice(5).trim();
            }
          }
          if (eventName === 'db_change' && dataRaw) {
            try {
              const parsed = JSON.parse(dataRaw) as RealtimeDbChangeEvent;
              if (parsed.plantCode === this.plantCode) {
                this.listeners.forEach((fn) => fn(parsed));
              }
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
      }
    } catch {
      // Aborted or disconnected (e.g., serverless timeout or offline)
    }

    if (this.active && this.plantCode === plantCode && !controller.signal.aborted) {
      this.reconnectTimer = setTimeout(() => {
        this.connectStream(plantCode);
      }, 5000);
    }
  }
}

const singletonConnection = new PlantRealtimeConnection();

export const realtimeService = {
  subscribeToPlant: (plantCode: PlantCode, handler: DbChangeHandler): (() => void) =>
    singletonConnection.subscribe(plantCode, handler),

  disconnectAll: (): void => singletonConnection.disconnect(),

  sendPresenceHeartbeat: async (plantCode: PlantCode): Promise<{ username: string; role: string }[]> => {
    try {
      const res = await apiFetch<{ users: { username: string; role: string }[] }>(
        `/api/plants/${plantCode}/presence`,
        {
          method: 'POST',
          plantContext: plantCode,
          suppressAuthEvents: true,
        }
      );
      return res.users || [];
    } catch {
      return [];
    }
  },

  leavePresence: async (plantCode: PlantCode): Promise<void> => {
    try {
      await apiFetch(`/api/plants/${plantCode}/presence`, {
        method: 'DELETE',
        plantContext: plantCode,
        suppressAuthEvents: true,
      });
    } catch {
      // ignore
    }
  },
};

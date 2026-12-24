import type { Response } from 'express';
import type { RealtimeChannel } from '@supabase/supabase-js';
import type { PlantCode } from './config.ts';
import { getPlantClient, isPlantConfigured } from './supabaseClients.ts';

interface PresenceEntry {
  userId: string;
  username: string;
  role: string;
  lastSeen: number;
}

interface PlantSubscriber {
  id: string;
  userId: string;
  res: Response;
}

const PRESENCE_TTL_MS = 90_000;

const presenceByPlant: Record<PlantCode, Map<string, PresenceEntry>> = {
  PWK: new Map(),
  BDG: new Map(),
};

const subscribersByPlant: Record<PlantCode, Set<PlantSubscriber>> = {
  PWK: new Set(),
  BDG: new Set(),
};

const channelsByPlant: Partial<Record<PlantCode, RealtimeChannel>> = {};

function broadcastEvent(plantCode: PlantCode, eventName: string, data: Record<string, unknown>) {
  const subs = subscribersByPlant[plantCode];
  if (subs.size === 0) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const sub of subs) {
    try {
      sub.res.write(payload);
    } catch {
      subs.delete(sub);
    }
  }
}

function ensurePlantRealtimeChannel(plantCode: PlantCode) {
  if (channelsByPlant[plantCode]) return;
  if (!isPlantConfigured(plantCode)) return;

  try {
    const client = getPlantClient(plantCode);
    const channel = client
      .channel(`dwh-relay-${plantCode}`)
      .on('postgres_changes', { event: '*', schema: 'public' }, (payload) => {
        const mod = (payload.new as any)?.module || (payload.old as any)?.module || null;
        broadcastEvent(plantCode, 'db_change', {
          plantCode,
          table: payload.table,
          eventType: payload.eventType,
          module: mod,
          timestamp: Date.now(),
        });
      })
      .subscribe();

    channelsByPlant[plantCode] = channel;
  } catch (err) {
    console.warn(`[RealtimeHub] Could not open channel for ${plantCode}:`, err);
  }
}

function maybeTeardownChannel(plantCode: PlantCode) {
  if (subscribersByPlant[plantCode].size > 0) return;
  const channel = channelsByPlant[plantCode];
  if (!channel) return;
  delete channelsByPlant[plantCode];
  try {
    getPlantClient(plantCode).removeChannel(channel);
  } catch {
    // ignore cleanup error
  }
}

export function subscribeToPlantEvents(plantCode: PlantCode, userId: string, res: Response): () => void {
  const sub: PlantSubscriber = {
    id: `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    userId,
    res,
  };

  subscribersByPlant[plantCode].add(sub);
  ensurePlantRealtimeChannel(plantCode);

  // Heartbeat keep-alive comment every 25s
  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
      subscribersByPlant[plantCode].delete(sub);
      maybeTeardownChannel(plantCode);
    }
  }, 25_000);

  return () => {
    clearInterval(heartbeat);
    subscribersByPlant[plantCode].delete(sub);
    maybeTeardownChannel(plantCode);
  };
}

export function updatePlantPresence(
  plantCode: PlantCode,
  user: { userId: string; username: string; role: string }
): { username: string; role: string }[] {
  const map = presenceByPlant[plantCode];
  const now = Date.now();
  map.set(user.userId, {
    userId: user.userId,
    username: user.username,
    role: user.role,
    lastSeen: now,
  });
  return getPlantOnlineUsers(plantCode);
}

export function removePlantPresence(plantCode: PlantCode, userId: string): void {
  presenceByPlant[plantCode].delete(userId);
}

export function getPlantOnlineUsers(plantCode: PlantCode): { username: string; role: string }[] {
  const map = presenceByPlant[plantCode];
  const now = Date.now();
  const active: { username: string; role: string }[] = [];
  const seenUsernames = new Set<string>();

  for (const [uid, entry] of map.entries()) {
    if (now - entry.lastSeen > PRESENCE_TTL_MS) {
      map.delete(uid);
      continue;
    }
    if (!seenUsernames.has(entry.username)) {
      seenUsernames.add(entry.username);
      active.push({ username: entry.username, role: entry.role });
    }
  }
  return active;
}

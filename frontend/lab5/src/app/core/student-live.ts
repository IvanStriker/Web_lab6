import { HttpClient } from '@angular/common/http';
import { effect, inject, Injectable, signal } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { ApiCache } from './api-cache';
import { AuthStore } from './auth.store';
import { NoticeStore } from './notice.store';
import { injectIsBrowser } from './server-context';

export interface AuditEvent {
  sequence: number;
  eventId: string;
  action: 'created' | 'updated' | 'deleted' | 'imported';
  entity: 'student' | 'user';
  subjectId?: number;
  userLogin?: string;
  batchCount?: number;
  actor: string;
  at: string;
}

export const auditActions = { created: 'Создание', updated: 'Изменение', deleted: 'Удаление', imported: 'Импорт CSV' };

export const auditEntities = { student: 'Студент', user: 'Пользователь' };

export type CsvEntity = 'students' | 'users';

export interface TransferJob {
  id: string;
  kind: 'imports';
  entity: CsvEntity;
  allowEditing: boolean;
  state: 'uploading' | 'running' | 'completed' | 'failed';
  progress: number;
  processed: number;
  succeeded: number;
  unchanged: number;
  failed: number;
  errors?: { record: number | null; message: string }[];
}

@Injectable({ providedIn: 'root' })
export class StudentLive {
  private readonly auth = inject(AuthStore);
  private readonly http = inject(HttpClient);
  private readonly cache = inject(ApiCache);
  private readonly notices = inject(NoticeStore);
  private readonly seen = new Set<string>();
  readonly connected = signal(false);
  readonly changes = signal(0);
  readonly transfer = signal<TransferJob | null>(null);

  constructor() {
    if (!injectIsBrowser()) return;
    let owner: number | undefined;
    effect(() => {
      const current = this.auth.user()?.id;
      if (current !== owner) {
        owner = current;
        this.transfer.set(null);
      }
    });
    effect(onCleanup => {
      const token = this.auth.isAdmin() && this.auth.accessToken();
      if (!token) {
        this.seen.clear();
        return;
      }

      let peer: RTCPeerConnection | undefined;
      let stopped = false;
      let timer: ReturnType<typeof setTimeout>;
      let delay = 1000;
      let heartbeat: ReturnType<typeof setTimeout>;

      const retry = (current?: RTCPeerConnection) => {
        if (stopped || current !== peer) return;
        peer = undefined;
        current?.close();
        this.connected.set(false);
        clearTimeout(timer);
        clearTimeout(heartbeat);
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15000);
      };

      const connect = async () => {
        let current: RTCPeerConnection | undefined;
        try {
          const iceServers = await firstValueFrom(this.http.get<RTCIceServer[]>('/live/ice').pipe(timeout(8000)));
          if (stopped) return;
          current = new RTCPeerConnection({ iceServers });
          peer = current;
          const channel = current.createDataChannel('students', { ordered: true });
          timer = setTimeout(() => retry(current), 30000);
          const expectHeartbeat = () => {
            clearTimeout(heartbeat);
            heartbeat = setTimeout(() => retry(current), 16000);
          };
          channel.onopen = () => {
            if (stopped || current !== peer) return;
            clearTimeout(timer);
            delay = 1000;
            this.connected.set(true);
            expectHeartbeat();
            this.invalidate();
          };
          channel.onclose = () => retry(current);
          current.onconnectionstatechange = () => {
            if (current && ['failed', 'disconnected', 'closed'].includes(current.connectionState)) retry(current);
          };
          channel.onmessage = ({ data }) => {
            if (stopped || current !== peer || typeof data !== 'string') return;
            const message = JSON.parse(data);
            expectHeartbeat();
            if (message.type === 'transfer') this.transfer.set(message.job);
            if (message.type !== 'audit') return;
            const event: AuditEvent = message.event;
            if (this.seen.has(event.eventId)) return;
            this.seen.add(event.eventId);
            if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value!);
            this.invalidate();
            const subject = event.entity === 'user' ? 'пользователя' : 'студента';
            const group = event.entity === 'user' ? 'пользователей' : 'студентов';
            const target = event.entity === 'user'
              ? event.userLogin ?? '(логин не записан)'
              : `№${event.subjectId}`;
            this.notices.liveEvent(event.action === 'imported'
              ? `Импорт CSV завершён. Сохранено ${group}: ${event.batchCount}`
              : `${auditActions[event.action]} ${subject} ${target}`);
          };

          await current.setLocalDescription(await current.createOffer());
          if (current.iceGatheringState !== 'complete') {
            await new Promise<void>((resolve, reject) => {
              const gathering = current!;
              const limit = setTimeout(() => reject(new Error('ICE timeout')), 9000);
              gathering.onicegatheringstatechange = () => {
                if (gathering.iceGatheringState === 'complete') {
                  clearTimeout(limit);
                  resolve();
                }
              };
            });
          }
          if (stopped || current !== peer) return;
          const answer = await firstValueFrom(this.http.post<RTCSessionDescriptionInit>(
            '/live/connections', current.localDescription!.toJSON(),
          ).pipe(timeout(26000)));
          if (!stopped && current === peer) await current.setRemoteDescription(answer);
        } catch {
          retry(current);
        }
      };
      void connect();
      onCleanup(() => {
        stopped = true;
        clearTimeout(timer);
        clearTimeout(heartbeat);
        peer?.close();
        this.connected.set(false);
      });
    });
  }

  private invalidate(): void {
    this.cache.invalidate('/api/requests');
    this.changes.update(value => value + 1);
  }
}

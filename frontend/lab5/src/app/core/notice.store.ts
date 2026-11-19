import { inject, Injectable, signal } from '@angular/core';
import { injectIsBrowser, ServerContext } from './server-context';
import { FlashMessage, flashCookie } from './session';

export interface Notice {
  id: number;
  text: string;
  error: boolean;
}

@Injectable({ providedIn: 'root' })
export class NoticeStore {
  readonly notices = signal<Notice[]>([]);
  private nextId = 1;
  private readonly isBrowser = injectIsBrowser();
  private readonly server = inject(ServerContext);
  private readonly pending: FlashMessage[] = [];

  success(text: string): void {
    this.add(text, false);
  }

  error(text: string): void {
    this.add(text, true);
  }

  remove(id: number): void {
    this.notices.update((list) => list.filter((notice) => notice.id !== id));
  }

  showAll(messages: FlashMessage[]): void {
    messages.forEach((message) => this.add(message.text, message.error));
  }

  private add(text: string, error: boolean): void {
    if (!this.isBrowser) {
      this.pending.push({ text, error });
      this.server.appendSetCookie([flashCookie(this.pending)]);
      return;
    }
    const id = this.nextId++;
    this.notices.update((list) => [...list, { id, text, error }]);
    setTimeout(() => this.remove(id), error ? 8000 : 4000);
  }
}

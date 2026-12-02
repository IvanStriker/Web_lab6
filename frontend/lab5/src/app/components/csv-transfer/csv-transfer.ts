import { HttpClient, HttpErrorResponse, HttpEventType, HttpParams } from '@angular/common/http';
import { Component, computed, DestroyRef, effect, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, finalize, firstValueFrom, tap } from 'rxjs';
import { ApiCache } from '../../core/api-cache';
import { injectIsBrowser } from '../../core/server-context';
import { CsvEntity, StudentLive, TransferJob } from '../../core/student-live';

@Component({
  selector: 'app-csv-transfer',
  templateUrl: './csv-transfer.html',
  styleUrl: './csv-transfer.scss',
})
export class CsvTransfer {
  private readonly destroy = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly cache = inject(ApiCache);
  private readonly live = inject(StudentLive);
  readonly entity = input.required<CsvEntity>();
  protected readonly allowEditing = signal(false);
  protected readonly selected = signal<File | null>(null);
  readonly imported = output<void>();
  protected readonly busy = signal(false);
  protected readonly downloading = signal(false);
  protected readonly downloadPercent = signal(0);
  protected readonly downloadError = signal('');
  private readonly uploadPercent = signal(0);
  private readonly currentTransfer = computed(() => {
    const job = this.live.transfer();
    return job?.entity === this.entity() ? job : null;
  });
  private readonly currentId = computed(() => this.currentTransfer()?.id);
  protected readonly importPercent = computed(() => {
    if (this.busy()) return this.uploadPercent();
    const update = this.currentTransfer();
    const job = this.job();
    if (!update || (job?.id === update.id && this.finished(job))) return null;
    return Math.max(update.progress, job?.id === update.id ? job.progress : 0);
  });
  protected readonly transferError = signal('');
  protected readonly job = signal<TransferJob | null>(null);
  protected readonly states = {
    uploading: 'Загрузка', running: 'Выполняется',
    completed: 'Завершено', failed: 'Прервано',
  };
  constructor() {
    if (!injectIsBrowser()) return;
    effect(onCleanup => {
      const id = this.currentId();
      if (!id) return;
      void this.updateJob(id);
      const timer = setInterval(() => void this.updateJob(id), 750);
      onCleanup(() => clearInterval(timer));
    });
  }

  protected choose(event: Event): void {
    this.selected.set((event.target as HTMLInputElement).files?.item(0) ?? null);
  }

  protected async start(file: File): Promise<void> {
    this.busy.set(true);
    this.uploadPercent.set(0);
    this.transferError.set('');
    this.job.set(null);
    this.live.transfer.set(null);
    try {
      const response = await firstValueFrom(this.http.post<TransferJob>('/transfers/imports', file, {
        observe: 'events',
        reportUploadProgress: true,
        params: new HttpParams().set('entity', this.entity()).set('allowEditing', this.allowEditing()),
      }).pipe(
        tap(event => {
          if (event.type === HttpEventType.UploadProgress && file.size > 0) {
            this.uploadPercent.set(Math.min(50, Math.floor(50 * event.loaded / file.size)));
          }
        }),
        filter(event => event.type === HttpEventType.Response),
        takeUntilDestroyed(this.destroy),
      ));
      if (response.body) this.live.transfer.set(response.body);
    } catch (error) {
      this.transferError.set(this.message(error));
    } finally {
      this.busy.set(false);
    }
  }

  protected download(): void {
    this.downloading.set(true);
    this.downloadPercent.set(0);
    this.downloadError.set('');
    let totalRows = 0;
    let offset = 0;
    let records = 0;
    let quoted = false;
    this.http.get('/transfers/exports', {
      observe: 'events',
      reportProgress: true,
      responseType: 'text',
      params: { entity: this.entity() },
    })
      .pipe(takeUntilDestroyed(this.destroy), finalize(() => this.downloading.set(false)))
      .subscribe({
        next: event => {
          if (event.type === HttpEventType.ResponseHeader) {
            totalRows = Number(event.headers.get('X-CSV-Total-Rows')) || 0;
          } else if (event.type === HttpEventType.DownloadProgress && event.partialText) {
            const text = event.partialText;
            // Each escaped quote toggles twice, even if the pair spans two chunks.
            for (; offset < text.length; offset++) {
              if (text[offset] === '"') quoted = !quoted;
              else if (text[offset] === '\n' && !quoted) records++;
            }
            if (totalRows > 0) {
              const rows = Math.max(0, records - 1); // Exclude the header.
              this.downloadPercent.set(Math.min(99, Math.floor(rows * 100 / totalRows)));
            }
          } else if (event.type === HttpEventType.Response && event.body !== null) {
            this.downloadPercent.set(100);
            const blob = new Blob([event.body], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = this.entity() + '.csv';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        },
        error: (error: HttpErrorResponse) => {
          this.downloadError.set(error.status === 429
            ? 'Слишком много одновременных выгрузок. Попробуйте чуть позже.'
            : 'Не удалось скачать CSV. Запустите скачивание заново.');
        },
      });
  }

  private async updateJob(id: string): Promise<void> {
    const currentJob = this.job();
    if (currentJob?.id === id && this.finished(currentJob)) return;
    try {
      const current = await firstValueFrom(this.http.get<TransferJob>('/transfers/imports/' + id, { params: { entity: this.entity() } }));
      if (this.currentId() !== id) return;
      const previous = this.job();
      if (previous?.id === id && (this.finished(previous) || previous.progress > current.progress)) return;
      this.job.set(current);
      if (current.state === 'completed') {
        if (this.entity() === 'users') this.cache.invalidateAfterChange('/api/users');
        else this.cache.invalidateAfterChange('/api/requests');
        this.imported.emit();
      }
    } catch (error) {
      if (this.currentId() === id) this.transferError.set(this.message(error));
    }
  }

  private finished(job: TransferJob): boolean {
    return job.state === 'completed' || job.state === 'failed';
  }

  private message(error: unknown): string {
    return error instanceof HttpErrorResponse
      ? error.error?.message ?? 'Ошибка HTTP ' + error.status
      : 'Не удалось выполнить запрос';
  }
}

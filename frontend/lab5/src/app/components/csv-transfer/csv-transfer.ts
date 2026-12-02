import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Component, DestroyRef, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize, firstValueFrom } from 'rxjs';
import { ApiCache } from '../../core/api-cache';
import { type CsvEntity, StudentLive } from '../../core/student-live';

interface ImportResult { saved: number; unchanged: number }

@Component({
  selector: 'app-csv-transfer',
  templateUrl: './csv-transfer.html',
  styleUrl: './csv-transfer.scss',
})
export class CsvTransfer {
  private readonly destroy = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly cache = inject(ApiCache);
  readonly entity = input.required<CsvEntity>();
  protected readonly allowEditing = signal(false);
  protected readonly selected = signal<File | null>(null);
  readonly imported = output<void>();
  protected readonly busy = signal(false);
  protected readonly downloading = signal(false);
  protected readonly downloadPercent = signal(0);
  protected readonly downloadError = signal('');
  protected readonly uploadPercent = signal(0);
  protected readonly transferError = signal('');
  protected readonly result = signal<ImportResult | null>(null);

  private uploadId?: string;
  private downloadId?: string;

  constructor() {
    inject(StudentLive).csvProgress.pipe(takeUntilDestroyed()).subscribe(({ id, percent }) => {
      if (id === this.uploadId) this.uploadPercent.set(percent);
      if (id === this.downloadId) this.downloadPercent.set(percent);
    });
  }

  protected choose(event: Event): void {
    this.selected.set((event.target as HTMLInputElement).files?.item(0) ?? null);
  }

  protected async start(file: File): Promise<void> {
    this.busy.set(true);
    this.uploadPercent.set(0);
    this.transferError.set('');
    this.result.set(null);
    try {
      this.uploadId = crypto.randomUUID();
      const response = await firstValueFrom(this.http.post<ImportResult>('/transfers/imports', file, {
        headers: { 'X-Transfer-Id': this.uploadId },
        params: new HttpParams().set('entity', this.entity()).set('allowEditing', this.allowEditing()),
      }).pipe(takeUntilDestroyed(this.destroy)));
      this.result.set(response);
      this.cache.invalidateAfterChange(this.entity() === 'users' ? '/api/users' : '/api/requests');
      this.imported.emit();
    } catch (error) {
      this.transferError.set(this.message(error));
    } finally {
      this.uploadId = undefined;
      this.busy.set(false);
    }
  }

  protected download(): void {
    this.downloading.set(true);
    this.downloadPercent.set(0);
    this.downloadError.set('');
    this.downloadId = crypto.randomUUID();
    this.http.get('/transfers/exports', {
      headers: { 'X-Transfer-Id': this.downloadId },
      responseType: 'blob',
      params: { entity: this.entity() },
    })
      .pipe(takeUntilDestroyed(this.destroy), finalize(() => {
        this.downloadId = undefined;
        this.downloading.set(false);
      }))
      .subscribe({
        next: blob => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = this.entity() + '.csv';
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        },
        error: (error: HttpErrorResponse) => {
          this.downloadError.set(error.status === 429
            ? 'Слишком много одновременных выгрузок. Попробуйте чуть позже.'
            : 'Не удалось скачать CSV. Запустите скачивание заново.');
        },
      });
  }

  private message(error: unknown): string {
    return error instanceof HttpErrorResponse
      ? error.error?.message ?? 'Ошибка HTTP ' + error.status
      : 'Не удалось выполнить запрос';
  }
}
